import { Context, Data, Deferred, Effect, Fiber, Layer, Option, Scope } from 'effect';
import { makeAcpClient } from './acp.ts';
import type { AcpClient } from './acp.ts';
import { Agents } from './agents.ts';
import type { Agent, LaunchFailure, Progress } from './agents.ts';
import { AgentClosed, AgentRefused } from './errors.ts';
import { Processes } from './processes.ts';
import { capabilitiesOf, decodePermission, decodeUpdate, fieldsOf } from './protocol.ts';
import type { Capabilities, Fields, Permission, PermissionOutcome, SessionUpdate } from './protocol.ts';

const protocolVersion = 1;
/** How many updates to keep of a session that no chat has yet. */
const maxEarly = 50;
/** Codes of JSON-RPC. */
const invalidParams = -32602, methodNotFound = -32601;

/** A chat, as its agent sees it. */
export interface Session {
	readonly onUpdate: (update: SessionUpdate) => Effect.Effect<void>;
	readonly onPermission: (permission: Permission) => Effect.Effect<PermissionOutcome>;
	readonly onDisconnect: () => void;
}

export interface Connection {
	readonly client: AcpClient;
	readonly capabilities: Capabilities;
	/** Gives the session its updates and questions. Fails if the agent has ended. */
	readonly attach: (id: string, session: Session) => Effect.Effect<void, AgentClosed>;
	readonly detach: (id: string) => void;
}
export type ConnectionFailure = LaunchFailure | AgentClosed | AgentRefused;

/** The process of an agent, from the moment it is wanted. */
interface Process {
	/** Fails once the process is over, or is not wanted any more: nothing of it goes on after that. */
	readonly ended: Deferred.Deferred<never, AgentClosed>;
	/** Undefined while its command is looked up, or its adapter installed. */
	client: AcpClient | undefined;
}
interface Running {
	readonly process: Process;
	/** Ends when the agent said hello. */
	readonly starting: Fiber.Fiber<Connection, ConnectionFailure>;
}

/** A session, by what the agent sends about it. */
type Listener = Data.TaggedEnum<{
	/** An update can arrive before the reply that names its session. */
	Early: { readonly updates: ReadonlyArray<SessionUpdate> };
	Open: { readonly session: Session };
	/** Its chat is gone, or could not reopen it. */
	Left: object;
}>;
const { Early, Open, Left, $is: isListener } = Data.taggedEnum<Listener>();

const restarted = () => new AgentClosed({ message: 'The agent was restarted, so this ended early.', reason: 'restarted' });
const disposed = () => new AgentClosed({ message: 'The agent was closed.', reason: 'disposed' });

/** The sessions of one process, and what the agent sends to them. */
function makeSessions(name: string) {
	const listeners = new Map<string, Listener>();

	const onNotification = Effect.fnUntraced(function* (method: string, params: Fields) {
		if (method !== 'session/update') {
			return; // Agents also report sign-in and quota state, which the chat does not show.
		}
		const decoded = decodeUpdate(params);
		if (Option.isNone(decoded)) {
			yield* Effect.logWarning(`${name}: skipped an update that is not valid`);
			return;
		}
		const { sessionId, update } = decoded.value;
		if (!update) {
			return;
		}
		const listener = listeners.get(sessionId) ?? Early({ updates: [] });
		if (isListener('Open')(listener)) {
			yield* listener.session.onUpdate(update);
		} else if (isListener('Early')(listener)) {
			listeners.set(sessionId, Early({ updates: [...listener.updates, update].slice(-maxEarly) }));
		}
	});

	const onRequest = Effect.fnUntraced(function* (method: string, params: Fields) {
		const { sessionId } = params;
		const listener = typeof sessionId === 'string' ? listeners.get(sessionId) : undefined;
		if (method !== 'session/request_permission' || listener?._tag !== 'Open') {
			return yield* new AgentRefused({ message: `Wanda does not support ${method}`, code: methodNotFound });
		}
		const permission = decodePermission(params);
		if (Option.isNone(permission)) {
			return yield* new AgentRefused({ message: 'Invalid permission request', code: invalidParams });
		}
		return { outcome: yield* listener.session.onPermission(permission.value) };
	});

	const attach = Effect.fnUntraced(function* (id: string, session: Session) {
		const before = listeners.get(id);
		listeners.set(id, Open({ session }));
		yield* before?._tag === 'Early' ? Effect.forEach(before.updates, update => session.onUpdate(update), { discard: true }) : Effect.void;
	});
	const detach = (id: string) => { listeners.set(id, Left()); };
	const disconnect = () => {
		for (const listener of listeners.values()) {
			if (isListener('Open')(listener)) {
				listener.session.onDisconnect();
			}
		}
	};
	return { onNotification, onRequest, attach, detach, disconnect };
}

/** Gives what the agent says it can do. */
const greet = (client: AcpClient, { name }: Agent, version: string) => client.request('initialize', {
	protocolVersion, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wanda', title: 'Wanda', version },
}).pipe(
	Effect.timeoutOrElse({ duration: '1 minute', orElse: () => Effect.fail(new AgentClosed({ message: `${name} did not answer, so Wanda closed it.`, reason: 'unresponsive' })) }),
	Effect.map(fieldsOf),
	Effect.filterOrFail(
		({ protocolVersion: theirs }) => theirs === protocolVersion,
		() => new AgentClosed({ message: `${name} speaks another version of the Agent Client Protocol than Wanda. Update ${name} or Wanda.`, reason: 'version' })),
	Effect.map(info => capabilitiesOf(info['agentCapabilities'])));

/** One running process per agent, shared by its chats. */
export class Connections extends Context.Service<Connections, {
	/** Starts the agent, or joins the one that runs or starts. A caller that is interrupted does not end it for the others. */
	readonly get: (agent: Agent, cwd: string, onProgress: Progress) => Effect.Effect<Connection, ConnectionFailure>;
	/** Ends one agent, also while it starts, so its chats start it again when they need it. */
	readonly stop: (agentId: string) => Effect.Effect<void>;
	/** The same for all of them. */
	readonly restart: Effect.Effect<void>;
	/** Ends all of them for good. */
	readonly dispose: Effect.Effect<void>;
	/** The processes that run, those that still say hello included. */
	readonly clients: () => ReadonlyArray<AcpClient>;
}>()('wanda/Connections') {
	static readonly layer = ({ version }: { readonly version: string }) => Layer.effect(Connections, Effect.gen(function* () {
		const agents = yield* Agents;
		const processes = yield* Processes;
		const scope = yield* Effect.scope;
		const agentsRunning = new Map<string, Running>();

		/** The next chat that needs the agent starts it again. A process that another one replaced changes nothing. */
		const forget = (id: string, process: Process) => {
			if (agentsRunning.get(id)?.process === process) {
				agentsRunning.delete(id);
			}
		};
		/** Waits until the process is gone. */
		const end = Effect.fnUntraced(function* (id: string, error: AgentClosed) {
			const running = agentsRunning.get(id);
			if (!running) {
				return;
			}
			const { process, starting } = running;
			forget(id, process);
			yield* process.client?.close(error) ?? Effect.void;
			yield* Deferred.fail(process.ended, error);
			yield* Fiber.await(starting);
			yield* process.client?.dispose(error) ?? Effect.void;
		});
		const endAll = (error: AgentClosed) => Effect.suspend(() => Effect.forEach([...agentsRunning.keys()], id => end(id, error), { concurrency: 'unbounded', discard: true }));

		const start = Effect.fnUntraced(function* (agent: Agent, cwd: string, onProgress: Progress, process: Process) {
			const launch = yield* agents.launch(agent, cwd, onProgress);
			yield* onProgress(`Starting ${agent.name}`);
			const { onNotification, onRequest, attach, detach, disconnect } = makeSessions(agent.name);
			// Only the hello can be interrupted, so that no process starts without someone to close it.
			return yield* Effect.uninterruptibleMask(restore => Effect.gen(function* () {
				const client: AcpClient = yield* makeAcpClient(launch, {
					onNotification, onRequest,
					onExit: Effect.fnUntraced(function* (error) {
						yield* Deferred.fail(process.ended, error);
						forget(agent.id, process);
						disconnect();
						yield* Effect.logInfo(`${agent.name}: ${error.message}`);
					}),
				}).pipe(Effect.provideService(Scope.Scope, scope), Effect.provideService(Processes, processes));
				process.client = client;
				const capabilities = yield* restore(greet(client, agent, version)).pipe(
					Effect.tapError(error => client.close(error._tag === 'AgentClosed' ? error : new AgentClosed({ message: error.message, reason: 'invalid' }))),
					Effect.onInterrupt(() => client.close(disposed())));
				const connection: Connection = {
					client, capabilities, detach,
					attach: (id, session) => Deferred.isDone(process.ended).pipe(Effect.flatMap(ended => ended ? Deferred.await(process.ended) : attach(id, session))),
				};
				return connection;
			}));
		});

		const get = Effect.fn('Connections.get')(function* (agent: Agent, cwd: string, onProgress: Progress) {
			let running = agentsRunning.get(agent.id);
			if (!running) {
				const process: Process = { ended: Deferred.makeUnsafe(), client: undefined };
				const starting = yield* Effect.raceFirst(start(agent, cwd, onProgress, process), Deferred.await(process.ended)).pipe(
					Effect.onError(() => Effect.sync(() => { forget(agent.id, process); })),
					Effect.forkIn(scope));
				running = { process, starting };
				agentsRunning.set(agent.id, running);
			}
			return yield* Fiber.join(running.starting);
		});
		const stop = Effect.fn('Connections.stop')((agentId: string) => end(agentId, restarted()));
		const dispose = endAll(disposed());
		yield* Effect.addFinalizer(() => dispose);

		return Connections.of({ get, stop, restart: endAll(restarted()), dispose, clients: () => [...agentsRunning.values()].flatMap(({ process }) => process.client ?? []) });
	}));
}
