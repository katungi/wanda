import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deferred, Effect, Fiber, Option, Schema } from 'effect';
import type { Context, Scope } from 'effect';
import type { Agent } from './agents.ts';
import type { Connection, Connections, Session } from './connections.ts';
import { summarize } from './diff.ts';
import { AgentClosed, AgentMissing, ChatError, messageOf } from './errors.ts';
import type { ChatFailure } from './errors.ts';
import { file } from './files.ts';
import { cancelled, savedItems, settle } from './items.ts';
import type { Change, Item, Message, SavedThread, ToolItem } from './items.ts';
import { carried, followsUser, unrestricted } from './preferences.ts';
import type { Option as Picker, Preferences } from './preferences.ts';
import { decodeConfigOption, decodeModes, fieldsOf, isContent, isDiff, isFields, textOf } from './protocol.ts';
import type { ChunkUpdate, Permission, PermissionOutcome, SessionUpdate, ToolUpdate } from './protocol.ts';

const maxOutput = 40_000;
const maxTrackedFile = 2 << 20;
/** How long an agent may take to end its turn once asked. */
const defaultStopTimeout = 15_000;
/** The code of the protocol for an agent that is signed out. */
const authRequired = -32000;

/** The text of a file, null if there is none, undefined if it cannot be known. */
const readText = (name: string) => file(async () => {
	const stat = await fs.promises.stat(name);
	return stat.isFile() && stat.size <= maxTrackedFile ? await fs.promises.readFile(name, 'utf8') : undefined;
}).pipe(Effect.catch(({ code }) => Effect.succeed(code === 'ENOENT' ? null : undefined)));

const decodeReported = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })));

const stopNotes = new Map<unknown, string>([['max_tokens', 'The agent reached its output limit.'], ['max_turn_requests', 'The agent reached its step limit.'], ['refusal', 'The agent declined to continue.']]);

/** What of a chat changed: one of its items, or `state` for all that surrounds them. */
export type Changed = 'item' | 'state' | 'commands' | 'changes';

export interface ThreadHost {
	readonly cwd: string | undefined;
	readonly stopTimeout?: number;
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

interface RawDiff {
	readonly path: string;
	readonly old: string | null;
	readonly new: string;
}

/** One chat: turns what an agent sends into the items the panel draws, and remembers what its edits replaced. */
export class Thread implements Session {
	readonly id: string;
	readonly agentId: string | undefined;
	sessionId: string | undefined;
	title: string;
	updated: number;
	readonly items: Array<Item>;
	readonly changes: Map<string, Change>;
	readonly queue: Array<Message> = [];
	readonly permissions = new Map<string, Deferred.Deferred<PermissionOutcome>>();
	running = false;
	/** The agent has the message. */
	prompting = false;
	sendNext = false;
	options: ReadonlyArray<Picker> = [];
	commands: ReadonlyArray<{ readonly name: string; readonly description: string }> = [];
	usage: { readonly used: number | null | undefined; readonly size: number } | undefined;
	progress = '';
	/** Lets a turn go on without the agent it waits for. */
	abandon: Deferred.Deferred<void> | undefined;

	private modes: Pick<Picker, 'value' | 'values'> | undefined;
	private ready: Fiber.Fiber<void, ChatFailure> | undefined;
	private connection: Connection | undefined;
	private replaying = false;
	private stopping = false;
	private stopTimer: Fiber.Fiber<void> | undefined;
	/** The files as they were when the agent said it would change them. */
	private readonly early = new Map<string, Fiber.Fiber<string | null | undefined>>();
	private readonly originals = new Map<string, string | null>();
	/** The edits of each step that is not done. */
	private readonly raw = new Map<string, ReadonlyArray<RawDiff>>();
	private settling: Fiber.Fiber<void> | undefined;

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
		this.items = savedItems(saved);
		this.changes = new Map((saved.changes ?? []).map(([name, change]) => [name, { ...change }]));
		this.items.forEach(settle);
	}

	toJSON(): SavedThread {
		return { id: this.id, agentId: this.agentId, sessionId: this.sessionId, title: this.title, updated: this.updated, items: this.items, changes: [...this.changes] };
	}

	get empty() {
		return !this.items.length;
	}

	// Sessions

	/** Starts or reopens the agent's session once. A caller that is interrupted does not end it for the others. */
	readonly ensure = Effect.gen({ self: this }, function* () {
		if (this.ready) {
			return yield* Fiber.join(this.ready);
		}
		const own: Fiber.Fiber<void, ChatFailure> = yield* this.open.pipe(
			Effect.onError(() => Effect.sync(() => {
				if (this.ready === own) {
					this.ready = undefined;
				}
				if (!this.ready) {
					this.setProgress('');
				}
			})),
			Effect.forkIn(this.scope));
		this.ready = own;
		return yield* Fiber.join(own);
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
			this.push({ k: 'note', text: `${agent.name} could not reopen this chat, so it continues without the earlier messages.` });
		}
		const session = reopened ?? fieldsOf(yield* connection.client.request('session/new', { cwd, mcpServers: [] }));
		const sessionId = reopened ? this.sessionId : session['sessionId'];
		if (typeof sessionId !== 'string') {
			return yield* new ChatError({ message: `${agent.name} did not start a chat.` });
		}
		this.connection = connection;
		this.sessionId = sessionId;
		this.setConfig(session);
		yield* connection.attach(sessionId, this);
		const { mode } = this;
		for (const [id, value] of carried(this.host.preferences(agent.id), mode?.id === '$mode' ? [...this.options, mode] : this.options)) {
			yield* Effect.ignore(this.choose(id, value)); // The agent can have dropped this choice.
		}
		this.setProgress('');
		return undefined;
	});

	/** Asks the agent for a session it had before. Undefined if it does not have it. */
	private readonly reopen = Effect.fnUntraced({ self: this }, function* (connection: Connection, sessionId: string, cwd: string) {
		const { client, capabilities } = connection;
		if (!capabilities.resume && !capabilities.loadSession) {
			return undefined;
		}
		this.replaying = true; // `session/load` sends the old messages again; they are already here.
		yield* connection.attach(sessionId, this);
		return yield* client.request(capabilities.resume ? 'session/resume' : 'session/load', { sessionId, cwd, mcpServers: [] }).pipe(
			Effect.map(fieldsOf),
			Effect.catch(() => Effect.sync(() => {
				connection.detach(sessionId);
				return undefined;
			})),
			Effect.ensuring(Effect.sync(() => { this.replaying = false; })));
	});

	private setProgress(text: string) {
		if (this.progress !== text) {
			this.progress = text;
			this.host.changed(this, 'state');
		}
	}

	private setConfig({ configOptions, modes }: { readonly configOptions?: unknown; readonly modes?: unknown }) {
		if (Array.isArray(configOptions)) {
			this.options = configOptions.flatMap((given: unknown) => Option.toArray(decodeConfigOption(given))).map((option): Picker => ({
				id: option.id, name: option.name ?? undefined, category: option.category ?? undefined, value: typeof option.currentValue === 'string' ? option.currentValue : undefined,
				values: (option.options ?? []).flatMap(each => ('options' in each ? each.options.map(inner => ({ ...inner, group: each.name ?? undefined })) : [{ ...each, group: undefined }]))
					.map(({ value, name, description, group }) => ({ value, name: name ?? undefined, description: description ?? undefined, group })),
			}));
		}
		const decoded = decodeModes(modes);
		if (Option.isSome(decoded)) {
			const { currentModeId, availableModes } = decoded.value;
			this.modes = { value: currentModeId, values: availableModes.map(({ id, name, description }) => ({ value: id, name: name ?? undefined, description: description ?? undefined })) };
		}
		this.host.changed(this, 'state');
	}

	/** The mode picker: a `mode` option where the agent has one, otherwise the protocol's older session modes. */
	get mode(): Picker | undefined {
		return this.options.find(option => option.category === 'mode') ?? (this.modes && { id: '$mode', name: 'Mode', category: 'mode', ...this.modes });
	}

	private picker(id: string) {
		return id === '$mode' ? this.mode : this.options.find(option => option.id === id);
	}

	/** The connection of a session that is open. */
	private readonly connected = Effect.suspend(() => (this.connection ? Effect.succeed(this.connection) : Effect.fail(new ChatError({ message: 'The agent stopped.' }))));

	/** Gives the choice to the agent. Undefined if there was nothing to change. */
	private readonly choose = Effect.fnUntraced({ self: this }, function* (id: string, value: string) {
		const option = this.picker(id), choice = option?.values.find(candidate => candidate.value === value);
		if (!option || !choice || option.value === value) {
			return undefined;
		}
		const { client } = yield* this.connected;
		if (id === '$mode') {
			yield* client.request('session/set_mode', { sessionId: this.sessionId, modeId: value });
			this.setMode(value);
		} else {
			const result = yield* client.request('session/set_config_option', { sessionId: this.sessionId, configId: id, value });
			option.value = value;
			this.setConfig(fieldsOf(result));
		}
		return { option, choice };
	});

	private setMode(value: string) {
		const { mode } = this;
		if (mode) {
			mode.value = value;
			if (this.modes) {
				this.modes.value = value;
			}
			this.host.changed(this, 'state');
		}
	}

	/** A choice of the user, which later chats take over. */
	readonly configure = Effect.fn('Thread.configure')({ self: this }, function* (id: string, value: string) {
		const option = this.picker(id);
		if (!option || option.value === value || !option.values.some(candidate => candidate.value === value)) {
			return;
		}
		yield* this.ensure;
		const chosen = yield* this.choose(id, value);
		if (chosen && this.agentId) {
			// Undefined forgets the one before: the next chat starts as the agent does by itself.
			yield* this.host.savePreference(this.agentId, id, unrestricted(chosen.choice) ? undefined : value, followsUser(chosen.option));
		}
	});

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
		for (let next: Message | undefined = message; next;) {
			next = yield* this.turn(next);
		}
	});

	/** Gives the message to send next. */
	private readonly turn = Effect.fnUntraced({ self: this }, function* (message: Message) {
		this.running = true;
		this.stopping = false;
		this.updated = Date.now();
		this.title ||= (message.text.trim().split('\n')[0] || 'Image').slice(0, 80);
		this.push({ k: 'user', text: message.text, files: message.files.map(({ uri, name, range }) => ({ uri, name, range })), images: message.images });
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		const failed = yield* this.ask(message).pipe(
			Effect.catchDefect(defect => Effect.fail(new ChatError({ message: messageOf(defect) }))),
			Effect.match({ onSuccess: () => false, onFailure: error => this.failed(error) }));
		this.abandon = undefined;
		this.prompting = false;
		if (this.stopTimer) {
			yield* Fiber.interrupt(this.stopTimer);
			this.stopTimer = undefined;
		}
		if (this.settling) {
			yield* Fiber.await(this.settling);
		}
		yield* this.cancelQuestions;
		this.items.forEach((item, i) => {
			if (settle(item)) {
				this.host.changed(this, 'item', i);
			}
		});
		this.updated = Date.now();
		const next = failed || (this.stopping && !this.sendNext) ? undefined : this.queue.shift();
		this.sendNext = false;
		this.running = next !== undefined;
		this.host.changed(this, 'state');
		yield* this.host.save(this);
		return next;
	});

	private readonly ask = Effect.fnUntraced({ self: this }, function* (message: Message) {
		// Nothing was asked of the agent yet, so stopping need not wait until it runs.
		const abandon = yield* Deferred.make<void>();
		this.abandon = abandon;
		yield* Effect.raceFirst(this.ensure, Deferred.await(abandon));
		this.abandon = undefined;
		if (this.stopping) {
			return;
		}
		const connection = yield* this.connected;
		this.prompting = true;
		const { stopReason } = fieldsOf(yield* connection.client.request('session/prompt', { sessionId: this.sessionId, prompt: promptOf(message, connection) }));
		const note = stopNotes.get(stopReason);
		if (note) {
			this.push({ k: 'note', text: note });
		}
	});

	/** Says why a turn ended early. Returns whether that keeps the next message back. */
	private failed(error: ChatFailure) {
		if (error._tag === 'AgentClosed' && error.reason === 'disposed') {
			return true;
		}
		if (this.stopping) {
			// The user asked for the end, so a message to send next still goes out.
			this.push({ k: 'note', text: error.message });
			return false;
		}
		this.fail(error);
		return true;
	}

	/** Ends the turn. */
	readonly stop = Effect.gen({ self: this }, function* () {
		if (!this.running) {
			return;
		}
		this.stopping = true;
		yield* this.cancelQuestions;
		if (this.abandon) {
			yield* Deferred.succeed(this.abandon, undefined);
		}
		if (this.prompting && this.connection) {
			const { client } = this.connection;
			yield* client.notify('session/cancel', { sessionId: this.sessionId });
			// Its process is all that is left to stop, which its other chats share: they hear why.
			const name = this.host.agent(this.agentId)?.name ?? 'The agent';
			this.stopTimer ??= yield* client.close(new AgentClosed({ message: `${name} did not stop when asked, so Wanda closed it. It starts again with your next message.`, reason: 'unresponsive' })).pipe(
				Effect.delay(this.host.stopTimeout ?? defaultStopTimeout), Effect.forkIn(this.scope));
		}
	});

	/** Sends a waiting message now, in place of what the agent is doing. */
	readonly sendQueued = Effect.fn('Thread.sendQueued')({ self: this }, function* (index: number) {
		const [message] = this.queue.splice(index, 1);
		if (!message) {
			return;
		}
		if (this.running) {
			this.queue.unshift(message);
			this.sendNext = true;
			yield* this.stop;
		} else {
			yield* this.run(message);
		}
	});

	fail(error: ChatFailure) {
		const text = this.reported() ?? error.message;
		const auth = (error._tag === 'AgentRefused' && error.code === authRequired) || /\b(log ?in|sign ?in|unauthori[sz]ed|authenticat|api key)/i.test(text);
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
		this.ready = undefined;
		this.connection = undefined;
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
				this.setMode(update.currentModeId);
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
		if (this.replaying || !this.running) {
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
				this.raw.set(item.id, raw);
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
			this.originals.set(this.absolute(filePath), originalFile);
		}
		if (item.status !== 'completed' && ['edit', 'delete', 'move'].includes(item.kind)) {
			for (const { path: name } of item.locations ?? []) {
				const key = this.absolute(name);
				if (!this.early.has(key)) {
					// Right away: the agent can write it at any moment.
					this.early.set(key, yield* readText(key).pipe(Effect.forkIn(this.scope, { startImmediately: true })));
				}
			}
		}
		const edits = this.raw.get(item.id);
		if (update.status === 'completed' && edits) {
			this.raw.delete(item.id);
			// One after the other, because each builds on what the one before found.
			const before = this.settling;
			this.settling = yield* (before ? Fiber.await(before) : Effect.void).pipe(Effect.andThen(this.track(edits)), Effect.forkIn(this.scope));
		}
		this.host.changed(this, 'item', index);
	});

	private absolute(name: string) {
		return name.startsWith('file:') ? fileURLToPath(name) : path.resolve(this.host.cwd ?? '', name);
	}

	/** Remembers the text an edit replaced. An edit whose old text cannot be known for sure stays out of the list. */
	private readonly track = Effect.fnUntraced({ self: this }, function* (diffs: ReadonlyArray<RawDiff>) {
		for (const name of new Set(diffs.map(diff => diff.path))) {
			const after = yield* readText(name);
			const reading = this.early.get(name);
			const early = reading ? yield* Fiber.join(reading) : undefined;
			const original = this.originals.get(name);
			this.early.delete(name);
			this.originals.delete(name);
			if (after === undefined) {
				continue;
			}
			const before = replaced(diffs.filter(diff => diff.path === name), after, early, original);
			const change = this.changes.get(name);
			if (change) {
				change.mixed ||= before !== undefined && before !== change.after;
				change.after = after;
				if (change.before === after) {
					this.changes.delete(name);
				}
			} else if (before !== undefined && before !== after) {
				this.changes.set(name, { before, after });
			}
		}
		this.host.changed(this, 'changes');
	});

	changeList() {
		return [...this.changes].map(([name, { before, after }]) => {
			const { add, del } = summarize(before, after);
			return { path: name, name: path.basename(name), folder: path.dirname(path.relative(this.host.cwd ?? '', name)).replace(/^\.$/, ''), add, del, created: before === null, deleted: after === null };
		});
	}

	readonly keep = Effect.fn('Thread.keep')({ self: this }, function* (files: ReadonlyArray<string>) {
		for (const name of files) {
			this.changes.delete(name);
		}
		this.host.changed(this, 'changes');
		yield* this.host.save(this);
	});

	/** The files that also changed outside this chat, so undoing would lose that work. */
	readonly conflicts = Effect.fn('Thread.conflicts')({ self: this }, function* (files: ReadonlyArray<string>) {
		return yield* Effect.filter(files, name => {
			const change = this.changes.get(name);
			return change ? (change.mixed ? Effect.succeed(true) : readText(name).pipe(Effect.map(text => text !== change.after))) : Effect.succeed(false);
		});
	});

	readonly undo = Effect.fn('Thread.undo')({ self: this }, function* (files: ReadonlyArray<string>) {
		for (const name of files) {
			const before = this.changes.get(name)?.before;
			if (before === undefined) {
				continue;
			}
			yield* file(async () => {
				if (before === null) {
					await fs.promises.rm(name, { force: true });
				} else {
					await fs.promises.mkdir(path.dirname(name), { recursive: true });
					await fs.promises.writeFile(name, before);
				}
			});
			this.changes.delete(name);
		}
		this.host.changed(this, 'changes');
		yield* this.host.save(this);
	});

	readonly onPermission = Effect.fnUntraced({ self: this }, function* ({ toolCall, options }: Permission) {
		yield* this.onTool({ sessionUpdate: 'tool_call_update', ...toolCall });
		const id = toolCall.toolCallId, found = this.step(id);
		if (!found || this.stopping) {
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

	/** Leaves the session. The agent goes on for its other chats. */
	readonly close = Effect.gen({ self: this }, function* () {
		yield* this.stop;
		if (this.connection && this.sessionId) {
			const { client, capabilities, detach } = this.connection;
			detach(this.sessionId);
			if (capabilities.close) {
				yield* client.request('session/close', { sessionId: this.sessionId }).pipe(Effect.ignore, Effect.forkIn(this.scope));
			}
		}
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

/** The text of a file before these edits left it as `after`, by the first of the ways that knows. */
function replaced(diffs: ReadonlyArray<RawDiff>, after: string | null, early: string | null | undefined, original: string | null | undefined) {
	if (original !== undefined) {
		return original;
	}
	const [only] = diffs;
	if (only && diffs.length === 1 && only.new === after) {
		return only.old;
	}
	if (early !== undefined && early !== after) {
		return early;
	}
	return after === null ? undefined : diffs.reduceRight<string | undefined>((text, diff) => {
		const parts = diff.new ? text?.split(diff.new) : undefined;
		return parts?.length === 2 && diff.old !== null ? parts.join(diff.old) : undefined;
	}, after);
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
function clip(text: string) {
	// eslint-disable-next-line no-control-regex
	const plain = text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
	return plain.length > maxOutput ? `…${plain.slice(-maxOutput)}` : plain;
}
