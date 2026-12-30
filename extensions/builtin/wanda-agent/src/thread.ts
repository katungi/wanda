import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cause, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import type { Context, Scope } from 'effect';
import type { Agent } from './agents.ts';
import { Changes } from './changes.ts';
import type { Connection, Connections, Session } from './connections.ts';
import { summarize } from './diff.ts';
import { AgentClosed, AgentMissing, ChatError, messageOf } from './errors.ts';
import type { ChatFailure } from './errors.ts';
import { cancelled, savedItems, settle, unfinished } from './items.ts';
import type { Item, Message, SavedThread, ToolItem } from './items.ts';
import { carried, followsUser, unrestricted } from './preferences.ts';
import type { Option as Picker, Preferences } from './preferences.ts';
import { decodeConfigOption, decodeModes, fieldsOf, isContent, isDiff, isFields, textOf } from './protocol.ts';
import type { ChunkUpdate, Permission, PermissionOutcome, SessionUpdate, ToolUpdate } from './protocol.ts';
import { makeShared } from './shared.ts';
import type { Shared } from './shared.ts';
import { plain } from './text.ts';

const maxOutput = 40_000;
/** How long an agent may take to end its turn once asked. */
const defaultStopTimeout = 15_000;
/** How long it may take to open a session, or to take over a choice. */
const defaultStartTimeout = 60_000;
/** The code of the protocol for an agent that is signed out. */
const authRequired = -32000;

/** Names the picker made from the protocol's older session modes. Saved choices have it too. */
const sessionModes = '$mode';

const decodeReported = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })));

const stopNotes = new Map<unknown, string>([['max_tokens', 'The agent reached its output limit.'], ['max_turn_requests', 'The agent reached its step limit.'], ['refusal', 'The agent declined to continue.']]);

/** What of a chat changed: one of its items, `options` for its pickers, or `state` for all else that surrounds them. */
export type Changed = 'item' | 'state' | 'options' | 'commands' | 'changes';

export interface ThreadHost {
	readonly cwd: string | undefined;
	readonly stopTimeout?: number;
	readonly startTimeout?: number;
	readonly trusted: () => boolean;
	readonly agent: (id: string | undefined) => Agent | undefined;
	readonly preferences: (agentId: string) => Preferences;
	/** Undefined forgets the choice. */
	readonly savePreference: (agentId: string, id: string, value: string | undefined, everywhere: boolean) => Effect.Effect<void>;
	readonly changed: (thread: Thread, what: Changed, index?: number) => void;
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

/** One chat: turns what an agent sends into the items the panel draws, and remembers what its edits replaced. */
export class Thread implements Session {
	readonly id: string;
	readonly agentId: string | undefined;
	sessionId: string | undefined;
	title: string;
	updated: number;
	readonly items: Array<Item>;
	readonly changes: Changes;
	readonly queue: Array<Message> = [];
	readonly permissions = new Map<string, Deferred.Deferred<PermissionOutcome>>();
	options: ReadonlyArray<Picker> = [];
	commands: ReadonlyArray<{ readonly name: string; readonly description: string }> = [];
	usage: { readonly used: number | null | undefined; readonly size: number } | undefined;
	progress = '';

	/** The turn that runs, or that is about to. */
	private turn: Turn | undefined;
	/** Set once the agent has the session, and until it ends. */
	private session: Opened | undefined;
	private readonly opening: Shared<Opened, ChatFailure>;

	private readonly host: ThreadHost;
	private readonly connections: Context.Service.Shape<typeof Connections>;
	private readonly scope: Scope.Scope;

	/** What it starts lives as long as the scope. */
	constructor(host: ThreadHost, saved: SavedThread, { connections, scope }: ThreadServices) {
		this.host = host;
		this.connections = connections;
		this.scope = scope;
		this.opening = makeShared(scope, { keep: true });
		this.id = saved.id;
		this.agentId = saved.agentId ?? undefined;
		this.sessionId = saved.sessionId ?? undefined;
		this.title = saved.title ?? '';
		this.updated = saved.updated ?? Date.now();
		this.items = savedItems(saved);
		this.changes = new Changes(saved.changes ?? [], scope, () => { host.changed(this, 'changes'); });
		this.items.forEach(settle);
	}

	toJSON(): SavedThread {
		return { id: this.id, agentId: this.agentId, sessionId: this.sessionId, title: this.title, updated: this.updated, items: this.items, changes: this.changes.toJSON() };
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
		return this.session !== undefined && this.running;
	}

	// Sessions

	/** Starts or reopens the agent's session once. A caller that is interrupted does not end it for the others. */
	readonly ensure = Effect.suspend(() => this.opening.run('session', this.open));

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
			this.push({ k: 'note', text: `${agent.name} could not reopen this chat, so it continues without the earlier messages.` });
		}
		const config = reopened ?? (yield* this.begin(connection, cwd));
		const id = reopened ? this.sessionId : config['sessionId'];
		if (typeof id !== 'string') {
			return yield* new ChatError({ message: `${agent.name} did not start a chat.` });
		}
		yield* connection.attach(id, this).pipe(Effect.onError(() => this.leave({ connection, id })));
		const session: Opened = { connection, id };
		this.session = session;
		this.sessionId = id;
		this.setConfig(config);
		for (const [option, value] of carried(this.host.preferences(agent.id), this.options)) {
			// The agent can have dropped this choice.
			yield* this.choose(option, value).pipe(Effect.catch(error => Effect.logWarning(`${agent.name}: the saved choice of ${option} was not taken over:`, Cause.fail(error))));
		}
		this.setProgress('');
		return session;
	}).pipe(Effect.onError(() => Effect.sync(() => { this.setProgress(''); })));

	/** Asks the agent for a new session. One that arrives after the chat was closed is closed too. */
	private readonly begin = Effect.fnUntraced({ self: this }, function* (connection: Connection, cwd: string) {
		const asked = yield* this.request(connection, 'session/new', { cwd, mcpServers: [] }).pipe(Effect.forkIn(this.scope, { startImmediately: true }));
		return yield* Fiber.join(asked).pipe(Effect.onInterrupt(() => Fiber.join(asked).pipe(
			Effect.flatMap(({ sessionId: id }) => typeof id === 'string' ? this.leave({ connection, id }) : Effect.void),
			Effect.ignore,
			Effect.forkIn(this.scope))));
	});

	/** Asks the agent for a session it had before. Undefined if it does not have it. */
	private readonly reopen = Effect.fnUntraced({ self: this }, function* (connection: Connection, sessionId: string, cwd: string) {
		const { capabilities } = connection;
		if (!capabilities.resume && !capabilities.loadSession) {
			return undefined;
		}
		yield* connection.attach(sessionId, this);
		return yield* this.request(connection, capabilities.resume ? 'session/resume' : 'session/load', { sessionId, cwd, mcpServers: [] }).pipe(
			Effect.onInterrupt(() => this.leave({ connection, id: sessionId })),
			Effect.onError(() => Effect.sync(() => { connection.detach(sessionId); })),
			// Any other failure can be over the next time, so the chat keeps its session.
			Effect.catchTag('AgentRefused', error => error.code === authRequired ? Effect.fail(error) : Effect.logWarning('Reopening a chat failed:', Cause.fail(error)).pipe(Effect.as(undefined))));
	});

	/** Ends a session. The agent goes on for its other chats. */
	private leave({ connection: { client, capabilities, detach }, id }: Opened) {
		detach(id);
		return capabilities.close ? this.request({ client }, 'session/close', { sessionId: id }).pipe(Effect.ignore, Effect.forkIn(this.scope, { startImmediately: true }), Effect.asVoid) : Effect.void;
	}

	/** For all but a prompt, which takes as long as it takes. */
	private request({ client }: Pick<Connection, 'client'>, method: string, params: object) {
		return client.request(method, params).pipe(
			Effect.timeoutOrElse({
				duration: this.host.startTimeout ?? defaultStartTimeout,
				orElse: () => Effect.fail(new ChatError({ message: `${this.name} did not answer in time. Send the message again, or restart it with Restart Agents.` })),
			}),
			Effect.map(fieldsOf));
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

	private setConfig({ configOptions, modes }: { readonly configOptions?: unknown; readonly modes?: unknown }) {
		const older = Option.match(decodeModes(modes), {
			onNone: () => this.options.find(option => option.id === sessionModes),
			onSome: ({ currentModeId, availableModes }): Picker => ({
				id: sessionModes, name: 'Mode', category: 'mode', value: currentModeId, values: availableModes.map(({ id, name, description }) => ({ value: id, name: name ?? undefined, description: description ?? undefined })),
			}),
		});
		const options = Array.isArray(configOptions) ? configOptions.flatMap((given: unknown) => Option.toArray(decodeConfigOption(given))).map((option): Picker => ({
			id: option.id, name: option.name ?? undefined, category: option.category ?? undefined, value: typeof option.currentValue === 'string' ? option.currentValue : undefined,
			values: (option.options ?? []).flatMap(each => ('options' in each ? each.options.map(inner => ({ ...inner, group: each.name ?? undefined })) : [{ ...each, group: undefined }]))
				.map(({ value, name, description, group }) => ({ value, name: name ?? undefined, description: description ?? undefined, group })),
		})) : this.options.filter(option => option.id !== sessionModes);
		// An agent can offer its modes both ways, for older clients.
		this.options = older && !options.some(option => option.category === 'mode') ? [...options, older] : options;
		this.host.changed(this, 'options');
	}

	get mode(): Picker | undefined {
		return this.options.find(option => option.category === 'mode');
	}

	/** Gives the choice to the agent. Undefined if there was nothing to change. */
	private readonly choose = Effect.fnUntraced({ self: this }, function* (id: string, value: string) {
		const option = this.options.find(each => each.id === id), choice = option?.values.find(candidate => candidate.value === value);
		if (!option || !choice || option.value === value) {
			return undefined;
		}
		const { session } = this;
		if (!session) {
			return yield* new ChatError({ message: 'The agent stopped.' });
		}
		const { connection, id: sessionId } = session;
		const result = yield* id === sessionModes
			? this.request(connection, 'session/set_mode', { sessionId, modeId: value })
			: this.request(connection, 'session/set_config_option', { sessionId, configId: id, value });
		option.value = value;
		this.setConfig(result);
		return { option, choice };
	});

	/** A choice of the user, which later chats take over. */
	readonly configure = Effect.fn('Thread.configure')({ self: this }, function* (id: string, value: string) {
		// Until the agent runs, the page shows what it offered last time, so only then can the choice be looked up.
		yield* this.ensure;
		const chosen = yield* this.choose(id, value);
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
		for (let turn: Turn | undefined = turnOf(message); turn;) {
			this.turn = turn;
			turn = yield* this.take(turn);
		}
	});

	/** Gives the turn that comes next. */
	private readonly take = Effect.fnUntraced({ self: this }, function* (turn: Turn) {
		const { message } = turn;
		this.updated = Date.now();
		this.title ||= (message.text.trim().split('\n')[0] || 'Image').slice(0, 80);
		this.push({ k: 'user', text: message.text, files: message.files.map(({ uri, name, range }) => ({ uri, name, range })), images: message.images });
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		const held = yield* this.ask(turn).pipe(
			Effect.catchDefect(defect => Effect.logError('A turn failed:', Cause.die(defect)).pipe(Effect.andThen(new ChatError({ message: messageOf(defect) })))),
			Effect.match({ onSuccess: () => false, onFailure: error => this.failed(turn, error) }));
		yield* this.changes.settled;
		yield* this.cancelQuestions;
		this.items.forEach((item, i) => {
			if (settle(item)) {
				this.host.changed(this, 'item', i);
			}
		});
		this.updated = Date.now();
		const waiting = held || turn.stopped === 'end' ? undefined : this.queue.shift(), next = waiting && turnOf(waiting);
		this.turn = next; // Right away, so that stopping now stops that one.
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		return next;
	});

	private readonly ask = Effect.fnUntraced({ self: this }, function* (turn: Turn) {
		// Nothing was asked of the agent yet, so stopping need not wait until it runs.
		const session = yield* Effect.raceFirst(this.ensure, Deferred.await(turn.stop));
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
		const { stopReason } = fieldsOf(yield* client.request('session/prompt', { sessionId: id, prompt: promptOf(turn.message, connection) }).pipe(Effect.ensuring(Fiber.interrupt(closing))));
		const note = stopNotes.get(stopReason);
		if (note) {
			this.push({ k: 'note', text: note });
		}
	});

	/** Says why a turn ended early. Returns whether that keeps the next message back. */
	private failed({ stopped }: Turn, error: ChatFailure) {
		const reason = error._tag === 'AgentClosed' ? error.reason : undefined;
		if (reason === 'disposed') {
			return true;
		}
		if (stopped || reason === 'restarted') {
			// The user asked for the end, so a message to send next still goes out.
			this.push({ k: 'note', text: error.message });
			return !stopped;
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
		yield* this.cancelQuestions;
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
		const text = this.reported() ?? error.message;
		// Only the agent's own words: Wanda's can name a sign-in and be about something else.
		const said = error._tag === 'AgentRefused' || (error._tag === 'AgentClosed' && error.reason === 'exit');
		const auth = (error._tag === 'AgentRefused' && error.code === authRequired) || said && /\b(log ?in|sign ?in|unauthori[sz]ed|authenticat|api key)/i.test(text);
		this.push({ k: 'error', text, reason: error._tag === 'AgentMissing' ? 'missing' : auth ? 'auth' : 'other' });
	}

	/** Codex streams the provider's error as JSON text, then fails with a message that says less. Takes it out of the reply. */
	private reported() {
		const index = this.items.length - 1, item = this.items[index];
		if (item?.k !== 'text') {
			return undefined;
		}
		const json = /^\{"type":"error".*\}$/m.exec(item.text)?.[0];
		const decoded = decodeReported(json);
		if (!json || Option.isNone(decoded)) {
			return undefined;
		}
		item.text = item.text.replace(json, '').trim();
		this.host.changed(this, 'item', index);
		return decoded.value.error.message;
	}

	onDisconnect() {
		this.session = undefined;
		this.opening.forget('session');
		this.host.changed(this, 'state');
	}

	// What the agent sends

	private push(item: Item) {
		const last = this.items.at(-1);
		if (last?.k === 'thought' && !last.end) {
			last.end = Date.now();
			this.host.changed(this, 'item', this.items.length - 1);
		}
		this.items.push(item);
		this.host.changed(this, 'item', this.items.length - 1);
	}

	private append(k: 'text' | 'thought', update: ChunkUpdate) {
		const text = textOf(update.content);
		const last = this.items.at(-1);
		if (last?.k === k && last.mid === update.messageId && !('end' in last && last.end)) {
			last.text += text;
			this.host.changed(this, 'item', this.items.length - 1);
		} else if (text) {
			this.push(k === 'thought' ? { k, text, mid: update.messageId, start: Date.now() } : { k, text, mid: update.messageId });
		}
	}

	readonly onUpdate = Effect.fnUntraced({ self: this }, function* (update: SessionUpdate) {
		switch (update.sessionUpdate) {
			case 'available_commands_update':
				this.commands = (update.availableCommands ?? []).map(({ name, description }) => ({ name, description: (description ?? '').slice(0, 200) }));
				this.host.changed(this, 'commands');
				return;
			case 'config_option_update':
				this.setConfig(update);
				return;
			case 'current_mode_update':
				if (this.mode) {
					this.mode.value = update.currentModeId;
					this.host.changed(this, 'options');
				}
				return;
			case 'usage_update':
				if (update.size) {
					this.usage = { used: update.used, size: update.size };
					this.host.changed(this, 'state');
				}
				return;
			case 'session_info_update':
				if (update.title && !this.empty) {
					this.title = update.title.slice(0, 120);
					this.host.changed(this, 'state');
				}
				return;
			default:
		}
		// `session/load` sends the old messages again before the session is open; they are already here.
		if (!this.listening) {
			return;
		}
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				this.append('text', update);
				return;
			case 'agent_thought_chunk':
				this.append('thought', update);
				return;
			case 'tool_call':
			case 'tool_call_update':
				yield* this.onTool(update);
				return;
			case 'plan':
				this.onPlan((update.entries ?? []).map(({ content, status }) => ({ content, status })));
				return;
			default:
		}
	});

	private onPlan(entries: ReadonlyArray<{ readonly content: string; readonly status: string | null | undefined }>) {
		// A new list replaces the one in this turn.
		const turn = this.items.findLastIndex(item => item.k === 'user');
		const index = this.items.findIndex((item, i) => i > turn && item.k === 'plan'), item = this.items[index];
		if (item?.k === 'plan') {
			item.entries = entries;
			this.host.changed(this, 'item', index);
		} else if (entries.length) {
			this.push({ k: 'plan', entries });
		}
	}

	/** The latest step of that name, and where it is. */
	private step(id: string): readonly [ToolItem, number] | undefined {
		const index = this.items.findLastIndex(item => item.k === 'tool' && item.id === id), item = this.items[index];
		return item?.k === 'tool' ? [item, index] : undefined;
	}

	private readonly onTool = Effect.fnUntraced({ self: this }, function* (update: Omit<ToolUpdate, 'sessionUpdate'> & { readonly sessionUpdate: ToolUpdate['sessionUpdate'] }) {
		const claude = fieldsOf(fieldsOf(update._meta)['claudeCode']), parent = claude['parentToolUseId'];
		const nested = typeof parent === 'string' && parent !== '' && parent !== update.toolCallId;
		const above = nested ? this.step(parent) : undefined;
		if (above) {
			// A subagent's steps show as its latest one, not as steps of the chat.
			const [item, index] = above;
			item.steps = (item.steps ?? 0) + (update.sessionUpdate === 'tool_call' ? 1 : 0);
			item.step = update.title ?? item.step;
			this.host.changed(this, 'item', index);
		}
		if (!this.step(update.toolCallId)) {
			if (nested && !update.content?.some(isDiff)) {
				return;
			}
			this.push({ k: 'tool', id: update.toolCallId, kind: 'other', title: '', status: 'pending', diffs: [] });
		}
		const found = this.step(update.toolCallId);
		if (!found) {
			return;
		}
		const [item, index] = found;
		item.kind = update.kind ?? item.kind;
		item.title = update.title ?? item.title;
		item.status = update.status ?? item.status;
		if (update.locations?.length) {
			item.locations = update.locations.map(({ path: name, line }) => ({ path: name, line }));
		}
		if (isFields(update.rawInput)) {
			const { command, cmd, description } = update.rawInput;
			item.command = commandOf(command ?? cmd) ?? item.command;
			item.about = typeof description === 'string' ? description : item.about;
		}
		if (update.content) {
			const diffs = update.content.filter(isDiff).filter(part => part.path);
			if (diffs.length) {
				const raw = diffs.map(part => ({ path: this.absolute(part.path), old: part.oldText ?? null, new: part.newText ?? '' }));
				item.diffs = raw.map(diff => ({ path: diff.path, ...summarize(diff.old, diff.new) }));
				item.kind = 'edit';
				this.changes.edits(item.id, raw);
			}
			const text = update.content.filter(isContent).filter(part => part.content?.type === 'text').map(part => textOf(part.content)).join('\n');
			if (text) {
				item.output = clip(unfence(text));
			}
		} else if (typeof update.rawOutput === 'string' && !item.output) {
			item.output = clip(update.rawOutput);
		}
		const { filePath, originalFile } = fieldsOf(claude['toolResponse']);
		if (typeof filePath === 'string' && filePath && (typeof originalFile === 'string' || originalFile === null)) {
			this.changes.original(item.id, this.absolute(filePath), originalFile);
		}
		if (unfinished(item)) {
			if (['edit', 'delete', 'move'].includes(item.kind)) {
				yield* this.changes.expect(item.id, (item.locations ?? []).map(location => this.absolute(location.path)));
			}
		} else if (item.status !== 'completed') {
			this.changes.dropped(item.id);
		} else if (update.status) {
			yield* this.changes.completed(item.id);
		}
		this.host.changed(this, 'item', index);
	});

	private absolute(name: string) {
		return name.startsWith('file:') ? fileURLToPath(name) : path.resolve(this.host.cwd ?? '', name);
	}

	readonly keep = Effect.fn('Thread.keep')({ self: this }, function* (files: ReadonlyArray<string>) {
		this.changes.keep(files);
		yield* this.host.save(this);
	});

	readonly undo = Effect.fn('Thread.undo')({ self: this }, (files: ReadonlyArray<string>) => this.changes.undo(files).pipe(Effect.ensuring(this.host.save(this))));

	readonly onPermission = Effect.fnUntraced({ self: this }, function* ({ toolCall, options }: Permission) {
		if (!this.listening) {
			return cancelled; // No turn would end the question.
		}
		yield* this.onTool({ sessionUpdate: 'tool_call_update', ...toolCall });
		const id = toolCall.toolCallId, found = this.step(id);
		if (!found || this.turn?.stopped) {
			return cancelled;
		}
		yield* this.answer(id, undefined); // An agent that asks twice about one step waits for the last question only.
		const [item, index] = found, question = yield* Deferred.make<PermissionOutcome>();
		item.ask = options.map(({ optionId, name, kind }) => ({ id: optionId, name, kind }));
		this.permissions.set(id, question);
		this.host.changed(this, 'item', index);
		this.host.changed(this, 'state');
		return yield* Deferred.await(question);
	});

	/** Answers what the agent asked about a step. No option means no answer. */
	readonly answer = Effect.fn('Thread.answer')({ self: this }, function* (id: string, optionId: string | undefined) {
		const question = this.permissions.get(id);
		if (!question) {
			return;
		}
		this.permissions.delete(id);
		const found = this.step(id), option = found?.[0].ask?.find(each => each.id === optionId);
		const outcome: PermissionOutcome = option ? { outcome: 'selected', optionId: option.id } : cancelled;
		if (found) {
			const [item, index] = found;
			delete item.ask;
			if (option?.kind.startsWith('reject')) {
				item.rejected = true;
			}
			this.host.changed(this, 'item', index);
		}
		yield* Deferred.succeed(question, outcome);
	});

	private readonly cancelQuestions = Effect.suspend(() => Effect.forEach([...this.permissions.keys()], id => this.answer(id, undefined), { discard: true }));

	/** Ends what the chat does, its session included, also one that is still being opened. */
	readonly close = Effect.gen({ self: this }, function* () {
		yield* this.stop;
		yield* this.opening.cancel('session');
		const { session } = this;
		this.session = undefined;
		yield* session ? this.leave(session) : Effect.void;
	});
}

function promptOf({ text, files, images }: Message, { capabilities }: Connection) {
	const attached = files.map(({ uri, name, range, text: part }) => {
		if (part === undefined) {
			return { type: 'resource_link', uri, name };
		}
		return capabilities.embeddedContext
			? { type: 'resource', resource: { uri: `${uri}#L${range}`, mimeType: 'text/plain', text: part } }
			: { type: 'text', text: `${name}, lines ${range}:\n\`\`\`\n${part}\n\`\`\`` };
	});
	return [{ type: 'text', text }, ...attached, ...capabilities.image ? images.map(image => ({ type: 'image', ...image })) : []];
}

/** The command line of a step, as the reader would type it. */
function commandOf(command: unknown) {
	if (Array.isArray(command)) {
		const words = command.map(String);
		return /^-l?c$/.test(words[1] ?? '') ? words[2] : words.join(' ');
	}
	return typeof command === 'string' ? unwrap(command) : undefined;
}

const unfence = (text: string) => /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;
/** `/bin/zsh -lc 'npm test'`, as Codex runs everything, is `npm test` to the reader. */
function unwrap(command: string) {
	const [, quote, inner = ''] = /^(?:\/\S*\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command) ?? [];
	if (!quote) {
		return command;
	}
	return quote === '"' ? inner.replaceAll(/\\(["\\$`])/g, '$1') : inner.replaceAll(`'\\''`, `'`);
}

function clip(output: string) {
	const text = plain(output);
	return text.length > maxOutput ? `…${text.slice(-maxOutput)}` : text;
}
