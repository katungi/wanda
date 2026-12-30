import { Context, Deferred, Effect, Layer, Option, Scope } from 'effect';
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
	readonly attach: (id: string, session: Session) => Effect.Effect<void>;
	readonly detach: (id: string) => void;
}
export type ConnectionFailure = LaunchFailure | AgentClosed | AgentRefused;

const disposeAll = (ending: ReadonlyArray<AcpClient>) => Effect.forEach(ending, client => client.dispose(), { concurrency: 'unbounded', discard: true });

/** One running process per agent, shared by its chats. */
export class Connections extends Context.Service<Connections, {
	/** Starts the agent, or joins the one that runs or starts. A caller that is interrupted does not end it for the others. */
	readonly get: (agent: Agent, cwd: string, onProgress: Progress) => Effect.Effect<Connection, ConnectionFailure>;
	/** Ends one agent, so its chats start it again when they need it. */
	readonly stop: (agentId: string) => Effect.Effect<void>;
	/** Ends all of them. */
	readonly dispose: Effect.Effect<void>;
	/** Every started process with its agent's id, those that still say hello included. */
	readonly clients: ReadonlyMap<AcpClient, string>;
}>()('wanda/Connections') {
	static readonly layer = ({ version }: { readonly version: string }) => Layer.effect(Connections, Effect.gen(function* () {
		const agents = yield* Agents;
		const processes = yield* Processes;
		const scope = yield* Effect.scope;
		type Running = Deferred.Deferred<Connection, ConnectionFailure>;
		const running = new Map<string, Running>();
		const clients = new Map<AcpClient, string>();
		let disposals = 0;

		const forget = (id: string, own: Running) => Effect.sync(() => {
			if (running.get(id) === own) {
				running.delete(id);
			}
		});

		const start = Effect.fnUntraced(function* (agent: Agent, cwd: string, onProgress: Progress, own: Running) {
			const before = disposals;
			const launch = yield* agents.launch(agent, cwd, onProgress);
			if (before !== disposals) {
				return yield* new AgentClosed({ message: 'The agent was closed.', reason: 'disposed' });
			}
			yield* onProgress(`Starting ${agent.name}`);
			const sessions = new Map<string, Session>(), early = new Map<string, ReadonlyArray<SessionUpdate>>();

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
				const session = sessions.get(sessionId);
				if (session) {
					yield* session.onUpdate(update);
				} else {
					// An update can arrive before the reply that names its session.
					early.set(sessionId, [...early.get(sessionId) ?? [], update].slice(-maxEarly));
				}
			});

			const onRequest = Effect.fnUntraced(function* (method: string, params: Fields) {
				const { sessionId } = params;
				const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
				if (method !== 'session/request_permission' || !session) {
					return yield* new AgentRefused({ message: `Wanda does not support ${method}`, code: methodNotFound });
				}
				const permission = decodePermission(params);
				if (Option.isNone(permission)) {
					return yield* new AgentRefused({ message: 'Invalid permission request', code: invalidParams });
				}
				return { outcome: yield* session.onPermission(permission.value) };
			});

			const client: AcpClient = yield* makeAcpClient(launch, {
				onNotification, onRequest,
				onExit: Effect.fnUntraced(function* (error) {
					clients.delete(client);
					yield* forget(agent.id, own);
					for (const session of sessions.values()) {
						session.onDisconnect();
					}
					yield* Effect.logInfo(`${agent.name}: ${error.message}`);
				}),
			}).pipe(Effect.provideService(Scope.Scope, scope), Effect.provideService(Processes, processes));
			clients.set(client, agent.id);

			const info = yield* client.request('initialize', {
				protocolVersion, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wanda', title: 'Wanda', version },
			}).pipe(
				Effect.timeoutOrElse({ duration: '1 minute', orElse: () => Effect.fail(new AgentClosed({ message: `${agent.name} did not answer, so Wanda closed it.`, reason: 'unresponsive' })) }),
				Effect.map(fieldsOf),
				Effect.filterOrFail(
					({ protocolVersion: theirs }) => theirs === protocolVersion,
					() => new AgentClosed({ message: `${agent.name} speaks another version of the Agent Client Protocol than Wanda. Update ${agent.name} or Wanda.`, reason: 'version' })),
				Effect.tapError(error => client.close(error._tag === 'AgentClosed' ? error : new AgentClosed({ message: error.message, reason: 'invalid' }))),
				Effect.onInterrupt(() => client.close(new AgentClosed({ message: 'The agent was closed.', reason: 'disposed' }))));

			const connection: Connection = {
				client, capabilities: capabilitiesOf(info['agentCapabilities']),
				attach: Effect.fnUntraced(function* (id, session) {
					sessions.set(id, session);
					const updates = early.get(id) ?? [];
					early.delete(id);
					yield* Effect.forEach(updates, update => session.onUpdate(update), { discard: true });
				}),
				detach: id => { sessions.delete(id); },
			};
			return connection;
		});

		const get = Effect.fn('Connections.get')(function* (agent: Agent, cwd: string, onProgress: Progress) {
			const existing = running.get(agent.id);
			if (existing) {
				return yield* Deferred.await(existing);
			}
			const own: Running = yield* Deferred.make<Connection, ConnectionFailure>();
			running.set(agent.id, own);
			yield* start(agent, cwd, onProgress, own).pipe(Effect.onError(() => forget(agent.id, own)), Deferred.into(own), Effect.forkIn(scope));
			return yield* Deferred.await(own);
		});

		const stop = Effect.fn('Connections.stop')((agentId: string) => disposeAll([...clients].flatMap(([client, id]) => (id === agentId ? [client] : []))));
		const dispose = Effect.suspend(() => {
			disposals++;
			running.clear();
			return disposeAll([...clients.keys()]);
		});
		yield* Effect.addFinalizer(() => dispose);

		return Connections.of({ get, stop, dispose, clients });
	}));
}
