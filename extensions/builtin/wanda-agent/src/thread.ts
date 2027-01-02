import { Cause, Data, Deferred, Effect, Exit, Fiber, Latch } from 'effect';
import type { Context, Scope } from 'effect';
import { ask } from './acp.ts';
import type { Agent } from './agents.ts';
import { Changes } from './changes.ts';
import type { Connection, Connections, Session } from './connections.ts';
import { absolute, lostSession, stepOf } from './dialects.ts';
import { AgentClosed, AgentMissing, ChatError, messageOf } from './errors.ts';
import type { ChatFailure } from './errors.ts';
import { cancelled, unfinished } from './items.ts';
import type { Message, SavedThread } from './items.ts';
import { modeOf, pickersOf, sessionModes, withValue } from './pickers.ts';
import type { Picker } from './pickers.ts';
import { carried, followsUser, unrestricted } from './preferences.ts';
import type { Preferences } from './preferences.ts';
import { offersOf, requests } from './protocol.ts';
import type { Ask, Fields, Offers, Permission, SessionUpdate, ToolCall } from './protocol.ts';
import { commandOf, mayCall, translated } from './skills.ts';
import type { Command } from './skills.ts';
import { Transcript } from './transcript.ts';

/** How long an agent may take to end its turn once asked. */
const defaultStopTimeout = 15_000;
/** How long it may take to open a session, or to take over a choice. */
const defaultStartTimeout = 60_000;
/** How long an agent may take to list its commands once its session is open. Most do so right after it, some never. */
const commandsTimeout = 2000;
/** The code of the protocol for an agent that is signed out. */
const authRequired = -32000;

const stopNotes = new Map([['max_tokens', 'The agent reached its output limit.'], ['max_turn_requests', 'The agent reached its step limit.'], ['refusal', 'The agent declined to continue.']]);

/** What of a chat changed: the item at an index, or `state` for all that has no name of its own. */
export type Changed = number | 'state' | 'commands' | 'changes';

/** How much of its context window the agent uses. */
export interface Usage {
	readonly used: number | null | undefined;
	readonly size: number;
}

export interface ThreadHost {
	readonly cwd: string | undefined;
	readonly stopTimeout?: number;
	readonly startTimeout?: number;
	readonly trusted: () => boolean;
	readonly agent: (id: string | undefined) => Agent | undefined;
	readonly preferences: (agentId: string) => Preferences;
	/** Undefined forgets the choice. */
	readonly savePreference: (agentId: string, id: string, value: string | undefined, everywhere: boolean) => Effect.Effect<void>;
	/** What the agent offers to choose, its mode left out: the next chat shows it until its agent runs. */
	readonly saveOptions: (agentId: string, options: ReadonlyArray<Picker>) => Effect.Effect<void>;
	readonly changed: (thread: Thread, what: Changed) => void;
	/** Does not wait until it is saved. */
	readonly save: (thread: Thread) => Effect.Effect<void>;
}

export interface ThreadServices {
	readonly connections: Context.Service.Shape<typeof Connections>;
	readonly scope: Scope.Scope;
}

/** A session the agent has. */
interface Opened {
	readonly connection: Connection;
	readonly id: string;
}
/** An `Opened` with what the agent offers in it. */
interface Offered {
	readonly id: string;
	readonly offers: Offers;
}

/** The session of a chat. */
type SessionState = Data.TaggedEnum<{
	/** The next message opens it. */
	Closed: object;
	/** Also while the saved choices are taken over. */
	Opening: { readonly fiber: Fiber.Fiber<Opened, ChatFailure> };
	Open: { readonly session: Opened };
}>;
const { Closed, Opening, Open, $is: isSession, $match: matchSession } = Data.taggedEnum<SessionState>();

/** One message and what the agent does with it. */
interface Turn {
	readonly message: Message;
	/** Done once the turn has to end. */
	readonly stop: Deferred.Deferred<void>;
	/** Why it has to: `next` sends the message that waits, `end` keeps it back. */
	stopped?: 'end' | 'next';
	/** The session that got the message. */
	asked?: Opened;
}
const turnOf = (message: Message): Turn => ({ message, stop: Deferred.makeUnsafe() });
/** Whether a turn ended early because the user, or Wanda's own end, asked for that. */
const intended = ({ stopped }: Turn, error: ChatFailure) => stopped !== undefined || (error._tag === 'AgentClosed' && (error.reason === 'disposed' || error.reason === 'restarted'));

/** One chat: its session with the agent, and the turns of its messages. */
export class Thread implements Session {
	readonly id: string;
	readonly agentId: string | undefined;
	sessionId: string | undefined;
	title: string;
	updated: number;
	readonly transcript: Transcript;
	readonly changes: Changes;
	readonly queue: Array<Message> = [];
	options: ReadonlyArray<Picker> = [];
	commands: ReadonlyArray<Command> = [];
	usage: Usage | undefined;
	progress = '';

	/** The turn that runs, or that is about to. */
	private turn: Turn | undefined;
	/** Open while no turn runs. */
	private readonly rest = Latch.makeUnsafe(true);
	private session: SessionState = Closed();
	/** Open once the agent listed its commands. */
	private readonly listed = Latch.makeUnsafe();

	private readonly host: ThreadHost;
	private readonly connections: Context.Service.Shape<typeof Connections>;
	private readonly scope: Scope.Scope;

	/** What it starts lives as long as the scope. */
	constructor(host: ThreadHost, saved: SavedThread, { connections, scope }: ThreadServices) {
		this.host = host;
		this.connections = connections;
		this.scope = scope;
		this.id = saved.id;
		this.agentId = saved.agentId ?? undefined;
		this.sessionId = saved.sessionId ?? undefined;
		this.title = saved.title ?? '';
		this.updated = saved.updated ?? Date.now();
		this.transcript = new Transcript(saved, what => { host.changed(this, what); });
		this.changes = new Changes(saved.changes ?? [], scope, () => { host.changed(this, 'changes'); });
	}

	toJSON(): SavedThread {
		return { id: this.id, agentId: this.agentId, sessionId: this.sessionId, title: this.title, updated: this.updated, items: this.items, changes: this.changes.toJSON() };
	}

	get items() {
		return this.transcript.items;
	}
	get empty() {
		return !this.items.length;
	}
	/** Also between a turn and the one of the message that waited for it. */
	get running() {
		return this.turn !== undefined;
	}

	/** Whether what the agent does belongs to the chat: it works on a turn. */
	private get listening() {
		return isSession('Open')(this.session) && this.running;
	}

	// Sessions

	/** Gives the session, which it starts or reopens first. A caller that is interrupted does not end that for the others. */
	readonly ensure = Effect.suspend(() => matchSession(this.session, {
		Closed: () => this.startOpening,
		Opening: ({ fiber }) => Fiber.join(fiber),
		Open: ({ session }) => Effect.succeed(session),
	}));

	/** Waits until the agent runs and its commands are known, or are not to be expected. */
	readonly ready = Effect.suspend(() => this.ensure).pipe(Effect.tap(() => this.listed.await.pipe(Effect.timeoutOption(commandsTimeout))));

	private readonly startOpening = Effect.gen({ self: this }, function* () {
		const fiber: Fiber.Fiber<Opened, ChatFailure> = yield* this.open.pipe(
			Effect.onExit(exit => {
				if (isSession('Opening')(this.session) && this.session.fiber === fiber) {
					this.session = Exit.isSuccess(exit) ? Open({ session: exit.value }) : Closed();
					return Effect.void;
				}
				return Exit.isSuccess(exit) ? this.leave(exit.value) : Effect.void; // The chat was closed, or the agent ended.
			}),
			Effect.forkIn(this.scope));
		this.session = Opening({ fiber });
		return yield* Fiber.join(fiber);
	});

	private readonly open = Effect.gen({ self: this }, function* () {
		const { cwd } = this.host;
		if (!cwd) {
			return yield* new ChatError({ message: 'Open a folder to start a chat.' });
		}
		if (!this.host.trusted()) {
			return yield* new ChatError({ message: 'Trust this folder to let an agent work in it.' });
		}
		const agent = this.host.agent(this.agentId);
		if (!agent) {
			return yield* new AgentMissing({ message: 'This agent is no longer set up. Choose another one.' });
		}
		this.setProgress(`Starting ${agent.name}`);
		const connection = yield* this.connections.get(agent, cwd, text => Effect.sync(() => { this.setProgress(text); }));
		const reopened = this.sessionId ? yield* this.reopen(connection, this.sessionId, cwd) : undefined;
		if (this.sessionId && !reopened && !this.empty) {
			this.transcript.push({ k: 'note', text: `${agent.name} could not reopen this chat, so it continues without the earlier messages.` });
		}
		const { id, offers } = reopened ?? (yield* this.begin(connection, cwd));
		const session: Opened = { connection, id };
		this.sessionId = id;
		yield* this.setOptions(pickersOf(offers, this.options));
		yield* Effect.forEach(carried(this.host.preferences(agent.id), this.options), ([option, value]) => this.choose(session, option, value).pipe(
			// The agent can have dropped this choice.
			Effect.catch(error => Effect.logWarning(`${agent.name}: the saved choice of ${option} was not taken over:`, Cause.fail(error)))), { discard: true }).pipe(
			Effect.onInterrupt(() => this.leave(session)));
		this.setProgress('');
		return session;
	}).pipe(Effect.onError(() => Effect.sync(() => { this.setProgress(''); })));

	/** Asks the agent for a new session. One that arrives after the chat was closed, or too late, is closed too. */
	private readonly begin = Effect.fnUntraced({ self: this }, function* (connection: Connection, cwd: string) {
		const asked = yield* ask(connection.client, requests.newSession, { cwd, mcpServers: [] }).pipe(Effect.forkIn(this.scope, { startImmediately: true }));
		const { sessionId: id, offers } = yield* this.inTime(Fiber.join(asked)).pipe(Effect.onError(() => Fiber.join(asked).pipe(
			Effect.flatMap(({ sessionId }) => sessionId === undefined ? Effect.void : this.leave({ connection, id: sessionId })),
			Effect.ignore,
			Effect.forkIn(this.scope))));
		if (id === undefined) {
			return yield* new ChatError({ message: `${this.name} did not start a chat.` });
		}
		yield* connection.attach(id, this).pipe(Effect.onError(() => this.leave({ connection, id })));
		const offered: Offered = { id, offers };
		return offered;
	});

	/** Asks the agent for a session it had before. Undefined if it does not have it. */
	private readonly reopen = Effect.fnUntraced({ self: this }, function* (connection: Connection, sessionId: string, cwd: string) {
		const { capabilities } = connection;
		if (!capabilities.resume && !capabilities.loadSession) {
			return undefined;
		}
		yield* connection.attach(sessionId, this);
		return yield* this.request(connection, capabilities.resume ? requests.resumeSession : requests.loadSession, { sessionId, cwd, mcpServers: [] }).pipe(
			Effect.map((offers): Offered => ({ id: sessionId, offers })),
			Effect.onInterrupt(() => this.leave({ connection, id: sessionId })),
			Effect.onError(() => Effect.sync(() => { connection.detach(sessionId); })),
			// Any other failure can be over the next time, so the chat keeps its session.
			Effect.catchTag('AgentRefused', error => lostSession(error) ? Effect.logWarning('Reopening a chat failed:', Cause.fail(error)).pipe(Effect.as(undefined)) : Effect.fail(error)));
	});

	/** Ends a session. The agent goes on for its other chats. */
	private leave({ connection: { client, capabilities, detach }, id }: Opened) {
		detach(id);
		return capabilities.close ? this.request({ client }, requests.closeSession, { sessionId: id }).pipe(Effect.ignore, Effect.forkIn(this.scope, { startImmediately: true }), Effect.asVoid) : Effect.void;
	}

	/** For all but a prompt, which takes as long as it takes. */
	private request<Reply>({ client }: Pick<Connection, 'client'>, what: Ask<Reply>, params: Fields) {
		return this.inTime(ask(client, what, params));
	}
	private inTime<A, E>(reply: Effect.Effect<A, E>) {
		return reply.pipe(Effect.timeoutOrElse({
			duration: this.host.startTimeout ?? defaultStartTimeout,
			orElse: () => Effect.fail(new ChatError({ message: `${this.name} did not answer in time. Send the message again, or restart it with Restart Agents.` })),
		}));
	}

	private get name() {
		return this.host.agent(this.agentId)?.name ?? 'The agent';
	}

	private setProgress(text: string) {
		if (this.progress !== text) {
			this.progress = text;
			this.host.changed(this, 'state');
		}
	}

	private setOptions(options: ReadonlyArray<Picker>) {
		return Effect.suspend(() => {
			this.options = options;
			this.host.changed(this, 'state');
			return this.agentId ? this.host.saveOptions(this.agentId, options.filter(option => option !== this.mode)) : Effect.void;
		});
	}

	get mode() {
		return modeOf(this.options);
	}

	/** Gives the choice to the agent. Undefined if there was nothing to change. */
	private readonly choose = Effect.fnUntraced({ self: this }, function* ({ connection, id: sessionId }: Opened, id: string, value: string) {
		const option = this.options.find(each => each.id === id), choice = option?.values.find(candidate => candidate.value === value);
		if (!option || !choice || option.value === value) {
			return undefined;
		}
		const offers = yield* id === sessionModes
			? this.request(connection, requests.setMode, { sessionId, modeId: value })
			: this.request(connection, requests.setOption, { sessionId, configId: id, value });
		yield* this.setOptions(pickersOf(offers, withValue(this.options, id, value)));
		return { option, choice };
	});

	/** A choice of the user, which later chats take over. */
	readonly configure = Effect.fn('Thread.configure')({ self: this }, function* (id: string, value: string) {
		// Until the agent runs, the page shows what it offered last time, so only then can the choice be looked up.
		const session = yield* this.ensure;
		const chosen = yield* this.choose(session, id, value);
		if (chosen && this.agentId) {
			// Undefined forgets the one before: the next chat starts as the agent does by itself.
			yield* this.host.savePreference(this.agentId, id, unrestricted(chosen.choice) ? undefined : value, followsUser(chosen.option));
		}
	}, Effect.tapError(() => Effect.sync(() => { this.host.changed(this, 'state'); }))); // The page already shows the choice.

	// Turns

	/** Answers when the turn is over, or at once if the message has to wait for one. */
	send(message: Message) {
		return Effect.suspend(() => {
			if (!this.running) {
				return this.run(message);
			}
			this.queue.push(message);
			this.host.changed(this, 'state');
			return Effect.void;
		});
	}

	/** Runs the turn of a message, then those of the messages that wait. */
	readonly run = Effect.fn('Thread.run')({ self: this }, function* (message: Message) {
		this.rest.closeUnsafe();
		for (let turn: Turn | undefined = turnOf(message); turn;) {
			this.turn = turn;
			turn = yield* this.take(turn);
		}
	}, Effect.ensuring(this.rest.open));

	/** Waits for the turns that run, until their last save has begun. */
	readonly settled = this.rest.await;

	/** Gives the turn that comes next. */
	private readonly take = Effect.fnUntraced({ self: this }, function* (turn: Turn) {
		const { message } = turn;
		this.updated = Date.now();
		this.title ||= (message.text.trim().split('\n')[0] || 'Image').slice(0, 80);
		this.transcript.push({ k: 'user', text: message.text, files: message.files.map(({ uri, name, range }) => ({ uri, name, range })), images: message.images });
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		const held = yield* this.ask(turn).pipe(
			Effect.tapError(error => intended(turn, error) ? Effect.void : Effect.logWarning(`${this.name}: a turn failed:`, Cause.fail(error))),
			Effect.catchDefect(defect => Effect.logError('A turn failed:', Cause.die(defect)).pipe(Effect.andThen(new ChatError({ message: messageOf(defect) })))),
			Effect.match({ onSuccess: () => false, onFailure: error => this.failed(turn, error) }));
		yield* this.changes.settled;
		yield* this.transcript.settle;
		this.updated = Date.now();
		const waiting = held || turn.stopped === 'end' ? undefined : this.queue.shift(), next = waiting && turnOf(waiting);
		this.turn = next; // Right away, so that stopping now stops that one.
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		return next;
	});

	private readonly ask = Effect.fnUntraced({ self: this }, function* (turn: Turn) {
		// Nothing was asked of the agent yet, so stopping need not wait until it runs.
		const session = yield* Effect.raceFirst(mayCall(turn.message.text) ? this.ready : this.ensure, Deferred.await(turn.stop));
		if (!session || turn.stopped) {
			return;
		}
		const { connection, id } = session, { client } = connection;
		turn.asked = session;
		// Its process is all that is left to stop, which its other chats share: they hear why.
		const closing = yield* Deferred.await(turn.stop).pipe(
			Effect.andThen(Effect.sleep(this.host.stopTimeout ?? defaultStopTimeout)),
			Effect.andThen(Effect.suspend(() => client.close(new AgentClosed({ message: `${this.name} did not stop when asked, so Wanda closed it. It starts again with your next message.`, reason: 'unresponsive' })).pipe(Effect.forkIn(this.scope)))),
			Effect.forkChild);
		const { stopReason } = yield* ask(client, requests.prompt, { sessionId: id, prompt: promptOf(turn.message, connection, this.commands) }).pipe(Effect.ensuring(Fiber.interrupt(closing)));
		const note = stopNotes.get(stopReason ?? '');
		if (note) {
			this.transcript.push({ k: 'note', text: note });
		}
	});

	/** Says why a turn ended early. Returns whether that keeps the next message back. */
	private failed(turn: Turn, error: ChatFailure) {
		if (error._tag === 'AgentClosed' && error.reason === 'disposed') {
			return true;
		}
		if (intended(turn, error)) {
			// The user asked for the end, so a message to send next still goes out.
			this.transcript.push({ k: 'note', text: error.message });
			return !turn.stopped;
		}
		this.fail(error);
		return true;
	}

	private readonly halt = Effect.fnUntraced({ self: this }, function* (why: 'end' | 'next') {
		const { turn } = this;
		if (!turn) {
			return;
		}
		turn.stopped = why;
		yield* this.transcript.cancelQuestions;
		yield* Deferred.succeed(turn.stop, undefined);
		if (turn.asked) {
			yield* turn.asked.connection.client.notify('session/cancel', { sessionId: turn.asked.id });
		}
	});

	/** Ends the turn. */
	readonly stop = this.halt('end');

	/** Sends a waiting message now, in place of what the agent is doing. */
	readonly sendQueued = Effect.fn('Thread.sendQueued')({ self: this }, function* (index: number) {
		const [message] = this.queue.splice(index, 1);
		if (!message) {
			return;
		}
		if (this.running) {
			this.queue.unshift(message);
			yield* this.halt('next');
		} else {
			yield* this.run(message);
		}
	});

	/** Takes a waiting message back. */
	unqueue(index: number) {
		this.queue.splice(index, 1);
		this.host.changed(this, 'state');
	}

	fail(error: ChatFailure) {
		const text = this.transcript.takeProviderError() ?? error.message;
		// Only the agent's own words: Wanda's can name a sign-in and be about something else.
		const said = error._tag === 'AgentRefused' || (error._tag === 'AgentClosed' && error.reason === 'exit');
		const auth = (error._tag === 'AgentRefused' && error.code === authRequired) || said && /\b(log ?in|sign ?in|unauthori[sz]ed|authenticat|api key)/i.test(text);
		this.transcript.push({ k: 'error', text, reason: error._tag === 'AgentMissing' ? 'missing' : auth ? 'auth' : 'other' });
	}

	onDisconnect() {
		this.session = Closed();
		this.host.changed(this, 'state');
	}

	// What the agent sends

	readonly onUpdate = Effect.fnUntraced({ self: this }, function* (update: SessionUpdate) {
		// `session/load` sends the old messages again before the session is open; they are already here.
		const { transcript, listening } = this;
		switch (update.sessionUpdate) {
			case 'agent_message_chunk': return listening ? transcript.append('text', update) : undefined;
			case 'agent_thought_chunk': return listening ? transcript.append('thought', update) : undefined;
			case 'plan': return listening ? transcript.plan((update.entries ?? []).map(({ content, status }) => ({ content, status }))) : undefined;
			case 'tool_call':
			case 'tool_call_update':
				yield* listening ? this.onStep(update, update.sessionUpdate === 'tool_call') : Effect.void;
				return undefined;
			case 'available_commands_update':
				this.commands = (update.availableCommands ?? []).map(commandOf);
				this.listed.openUnsafe();
				return this.host.changed(this, 'commands');
			case 'config_option_update': return yield* this.setOptions(pickersOf(offersOf(update), this.options));
			case 'current_mode_update': return this.mode && (yield* this.setOptions(withValue(this.options, this.mode.id, update.currentModeId)));
			case 'usage_update':
				if (update.size) {
					this.usage = { used: update.used, size: update.size };
					this.host.changed(this, 'state');
				}
				return undefined;
			case 'session_info_update':
				if (update.title && !this.empty) {
					this.title = update.title.slice(0, 120);
					this.host.changed(this, 'state');
				}
				return undefined;
			default: return update satisfies never;
		}
	});

	/** Shows what the agent says of a step, and follows the files it edits. Undefined if the step does not show by itself. */
	private readonly onStep = Effect.fnUntraced({ self: this }, function* (call: ToolCall, started: boolean) {
		const { changes } = this, cwd = this.host.cwd ?? '';
		const step = stepOf(call, cwd), item = this.transcript.step(step, started);
		if (!item) {
			return undefined;
		}
		if (step.edits.length) {
			changes.edits(step.id, step.edits);
		}
		if (step.original) {
			changes.original(step.id, step.original.path, step.original.text);
		}
		if (unfinished(item)) {
			if (['edit', 'delete', 'move'].includes(item.kind)) {
				yield* changes.expect(step.id, (item.locations ?? []).map(location => absolute(cwd, location.path)));
			}
		} else if (item.status !== 'completed') {
			changes.dropped(step.id);
		} else if (step.status) {
			yield* changes.completed(step.id);
		}
		return item;
	});

	readonly keep = Effect.fn('Thread.keep')({ self: this }, function* (files: ReadonlyArray<string>) {
		this.changes.keep(files);
		yield* this.host.save(this);
	});

	readonly undo = Effect.fn('Thread.undo')({ self: this }, (files: ReadonlyArray<string>) => this.changes.undo(files).pipe(Effect.ensuring(this.host.save(this))));

	readonly onPermission = Effect.fnUntraced({ self: this }, function* ({ toolCall, options }: Permission) {
		if (!this.listening) {
			return cancelled; // No turn would end the question.
		}
		const item = yield* this.onStep(toolCall, false);
		return item && !this.turn?.stopped ? yield* this.transcript.ask(item.id, options) : cancelled;
	});

	/** Ends what the chat does, its session included, also one that is still being opened. */
	readonly close = Effect.gen({ self: this }, function* () {
		yield* this.stop;
		const { session } = this;
		this.session = Closed();
		yield* matchSession(session, { Closed: () => Effect.void, Opening: ({ fiber }) => Fiber.interrupt(fiber), Open: ({ session: open }) => this.leave(open) });
	});
}

function promptOf({ text, files, images }: Message, { capabilities }: Connection, commands: ReadonlyArray<Command>) {
	const attached = files.map(({ uri, name, range, text: part }) => {
		if (part === undefined) {
			return { type: 'resource_link', uri, name };
		}
		return capabilities.embeddedContext
			? { type: 'resource', resource: { uri: `${uri}#L${range}`, mimeType: 'text/plain', text: part } }
			: { type: 'text', text: `${name}, lines ${range}:\n\`\`\`\n${part}\n\`\`\`` };
	});
	return [{ type: 'text', text: translated(text, commands) }, ...attached, ...capabilities.image ? images.map(image => ({ type: 'image', ...image })) : []];
}
