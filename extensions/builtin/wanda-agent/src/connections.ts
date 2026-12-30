import { Context, Data, Deferred, Effect, Layer, Option, Scope } from 'effect';
import { makeAcpClient } from './acp.ts';
import type { AcpClient } from './acp.ts';
import { Agents } from './agents.ts';
import type { Agent, LaunchFailure, Progress } from './agents.ts';
import { AgentClosed, AgentRefused } from './errors.ts';
import { Processes } from './processes.ts';
import { capabilitiesOf, decodePermission, decodeUpdate, fieldsOf } from './protocol.ts';
import type { Capabilities, Fields, Permission, PermissionOutcome, SessionUpdate } from './protocol.ts';
import { makeShared } from './shared.ts';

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

/** Where an agent is. One that ended has no stage. */
type Stage = Data.TaggedEnum<{
	/** Its command is looked up, or its adapter installed. */
	Launching: { readonly stopped: Deferred.Deferred<never, AgentClosed> };
	/** It says hello, or serves its chats. */
	Started: { readonly client: AcpClient };
}>;
const { Launching, Started, $match } = Data.taggedEnum<Stage>();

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
		const running = makeShared<Connection, ConnectionFailure>(scope, { keep: true });
		const stages = new Map<string, Stage>();

		/** The next chat that needs the agent starts it again. A stage that is over already changes nothing. */
		const leave = (id: string, stage: Stage | undefined) => {
			if (stage && stages.get(id) === stage) {
				stages.delete(id);
				running.forget(id);
			}
		};
		const end = (id: string, error: AgentClosed) => Effect.suspend(() => {
			const stage = stages.get(id);
			leave(id, stage);
			return stage ? $match(stage, { Launching: ({ stopped }) => Effect.asVoid(Deferred.fail(stopped, error)), Started: ({ client }) => client.dispose(error) }) : Effect.void;
		});
		const endAll = (error: AgentClosed) => Effect.suspend(() => Effect.forEach([...stages.keys()], id => end(id, error), { concurrency: 'unbounded', discard: true }));

		const start = Effect.fnUntraced(function* (agent: Agent, cwd: string, onProgress: Progress) {
			const stopped = yield* Deferred.make<never, AgentClosed>(), launching = Launching({ stopped });
			stages.set(agent.id, launching);
			const launch = yield* Effect.raceFirst(agents.launch(agent, cwd, onProgress), Deferred.await(stopped)).pipe(Effect.onError(() => Effect.sync(() => { leave(agent.id, launching); })));
			yield* onProgress(`Starting ${agent.name}`);
			const listeners = new Map<string, Listener>();
			let ended: AgentClosed | undefined, stage: Stage = launching;

			const onNotification = Effect.fnUntraced(function* (method: string, params: Fields) {
				if (method !== 'session/update') {
					return; // Agents also report sign-in and quota state, which the chat does not show.
				}
				const decoded = decodeUpdate(params);
				if (Option.isNone(decoded)) {
					yield* Effect.logWarning(`${agent.name}: skipped an update that is not valid`);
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

			const client: AcpClient = yield* makeAcpClient(launch, {
				onNotification, onRequest,
				onExit: Effect.fnUntraced(function* (error) {
					ended = error;
					leave(agent.id, stage);
					for (const listener of listeners.values()) {
						if (isListener('Open')(listener)) {
							listener.session.onDisconnect();
						}
					}
					yield* Effect.logInfo(`${agent.name}: ${error.message}`);
				}),
			}).pipe(Effect.provideService(Scope.Scope, scope), Effect.provideService(Processes, processes));
			if (ended) {
				return yield* ended;
			}
			if (stages.get(agent.id) !== launching) {
				yield* client.close(disposed());
				return yield* Deferred.await(stopped);
			}
			stage = Started({ client });
			stages.set(agent.id, stage);

			const info = yield* client.request('initialize', {
				protocolVersion, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wanda', title: 'Wanda', version },
			}).pipe(
				Effect.timeoutOrElse({ duration: '1 minute', orElse: () => Effect.fail(new AgentClosed({ message: `${agent.name} did not answer, so Wanda closed it.`, reason: 'unresponsive' })) }),
				Effect.map(fieldsOf),
				Effect.filterOrFail(
					({ protocolVersion: theirs }) => theirs === protocolVersion,
					() => new AgentClosed({ message: `${agent.name} speaks another version of the Agent Client Protocol than Wanda. Update ${agent.name} or Wanda.`, reason: 'version' })),
				Effect.tapError(error => client.close(error._tag === 'AgentClosed' ? error : new AgentClosed({ message: error.message, reason: 'invalid' }))),
				Effect.onInterrupt(() => client.close(disposed())));

			const connection: Connection = {
				client, capabilities: capabilitiesOf(info['agentCapabilities']),
				attach: Effect.fnUntraced(function* (id, session) {
					if (ended) {
						return yield* ended;
					}
					const before = listeners.get(id);
					listeners.set(id, Open({ session }));
					yield* before?._tag === 'Early' ? Effect.forEach(before.updates, update => session.onUpdate(update), { discard: true }) : Effect.void;
					return undefined;
				}),
				detach: id => { listeners.set(id, Left()); },
			};
			return connection;
		});

		const get = Effect.fn('Connections.get')((agent: Agent, cwd: string, onProgress: Progress) => running.run(agent.id, start(agent, cwd, onProgress)));
		const stop = Effect.fn('Connections.stop')((agentId: string) => end(agentId, restarted()));
		const dispose = endAll(disposed());
		yield* Effect.addFinalizer(() => dispose);

		return Connections.of({ get, stop, restart: endAll(restarted()), dispose, clients: () => [...stages.values()].flatMap(stage => (stage._tag === 'Started' ? [stage.client] : [])) });
	}));
}
