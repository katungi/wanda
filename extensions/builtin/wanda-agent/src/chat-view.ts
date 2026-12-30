import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Latch, Option, Schema } from 'effect';
import type { Context, Scope } from 'effect';
import { Position, Range, Uri, commands, env, window, workspace } from 'vscode';
import type { ExtensionContext, Memento, WebviewView, WebviewViewProvider } from 'vscode';
import { Agents, listAgents } from './agents.ts';
import { makeChats } from './chats.ts';
import type { Chats } from './chats.ts';
import { Connections } from './connections.ts';
import { editor, execute, showError, stored } from './editor.ts';
import type { Run } from './editor.ts';
import { AgentMissing } from './errors.ts';
import { file } from './files.ts';
import { decodeChatMessage } from './messages.ts';
import type { AgentChoice, ChatMessage, DetectedAgent, Selection, ToChatPage } from './messages.ts';
import { page } from './page.ts';
import type { Preferences } from './preferences.ts';
import { fieldsOf } from './protocol.ts';
import { makeFileSearch } from './search.ts';
import type { FileSearch } from './search.ts';
import { makeSignIn } from './signin.ts';
import type { SignIn, SignInState } from './signin.ts';
import { Thread } from './thread.ts';
import type { Changed, ThreadHost } from './thread.ts';

/** Streaming changes a chat many times a second, so the panel hears about them together. */
const flushDelay = 33;

const decodeText = Schema.decodeUnknownOption(Schema.String);
const decodeTexts = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const decodeChoices = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String)));
const decodeOriginal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ thread: Schema.String, file: Schema.String })));
const decodeDetected = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({
	id: Schema.String, name: Schema.String, plan: Schema.String, install: Schema.optional(Schema.String), login: Schema.optional(Schema.String), signIn: Schema.Boolean, installed: Schema.Boolean,
	signedIn: Schema.optional(Schema.Boolean), account: Schema.optional(Schema.String), outdated: Schema.optional(Schema.Boolean),
})));

const remember = (state: Memento, key: string, value: unknown) => editor(() => state.update(key, value));
const firstFolder = () => workspace.workspaceFolders?.[0]?.uri.fsPath;

const runInTerminal = (command: string | undefined) => Effect.sync(() => {
	if (command) {
		const terminal = window.createTerminal({ name: 'Set Up Agent', cwd: os.homedir() });
		terminal.show();
		terminal.sendText(command);
	}
});

interface Services {
	readonly agents: Context.Service.Shape<typeof Agents>;
	readonly connections: Context.Service.Shape<typeof Connections>;
	readonly scope: Scope.Scope;
	readonly chats: Chats;
	readonly search: FileSearch;
	/** The sign-in of the only agent that has one here. */
	readonly signIn: SignIn;
	/** Open while the panel has changes to hear about. */
	readonly stale: Latch.Latch;
	readonly run: Run;
}

/** The chat panel and its threads. */
export class ChatView implements WebviewViewProvider, ThreadHost {
	cwd = firstFolder();
	current: Thread;
	detected: ReadonlyArray<DetectedAgent>;

	private readonly threads = new Map<string, Thread>();
	private readonly dirty = new Set<number | Changed>();
	private view: WebviewView | undefined;
	private pageReady = false;
	/** The selection to add once the page listens. */
	private pending: Selection | undefined;

	private readonly context: ExtensionContext;
	private readonly services: Services;

	private constructor(context: ExtensionContext, services: Services) {
		this.context = context;
		this.services = services;
		this.detected = stored(context.globalState, 'detected', decodeDetected) ?? [];
		this.current = this.create(this.preferredAgent);
	}

	/** Registers the panel. What it starts lives as long as the scope. */
	static readonly make = Effect.fnUntraced(function* (context: ExtensionContext, run: Run) {
		const agents = yield* Agents;
		// Chats belong to their folder, like the agents' own sessions.
		const folder = path.join(context.globalStorageUri.fsPath, 'chats', crypto.createHash('sha256').update(firstFolder() ?? '').digest('hex').slice(0, 16));
		const signIn = yield* makeSignIn({
			launch: Effect.suspend(() => {
				const agent = view.agent('claude');
				return agent ? agents.locate(agent) : Effect.fail(new AgentMissing({ message: 'Claude Code is not set up.' }));
			}).pipe(Effect.map(found => ({ ...found, cwd: os.homedir() }))),
			check: Effect.suspend(() => view.refreshAgents).pipe(Effect.map(found => found.find(({ id }) => id === 'claude') ?? {})),
			changed: () => { view.sendSignIn(); },
		});
		const view: ChatView = new ChatView(context, {
			agents, signIn, run, connections: yield* Connections, scope: yield* Effect.scope, chats: yield* makeChats(folder, context.workspaceState), search: yield* makeFileSearch, stale: yield* Latch.make(),
		});
		context.subscriptions.push(
			window.registerWebviewViewProvider('wanda.chat', view, { webviewOptions: { retainContextWhenHidden: true } }),
			workspace.registerTextDocumentContentProvider('wanda-original', { provideTextDocumentContent: uri => view.original(uri) }),
			window.onDidChangeActiveTextEditor(() => { view.sendActiveFile(); }),
			workspace.onDidChangeWorkspaceFolders(() => {
				view.cwd ??= firstFolder();
				view.sendState();
			}),
			workspace.onDidGrantWorkspaceTrust(() => { view.warm(); }));
		yield* Effect.forkScoped(view.flushing);
		return view;
	});

	// The threads' host

	trusted() {
		return workspace.isTrusted;
	}
	private agents() {
		return listAgents(workspace.getConfiguration('wanda').get('customAgents'));
	}
	agent(id: string | undefined) {
		return this.agents().find(agent => agent.id === id);
	}
	/** The one that new chats start with. */
	get preferredAgent() {
		return stored(this.context.globalState, 'agent', decodeText);
	}
	preferences(agentId: string): Preferences {
		const saved = (state: Memento) => stored(state, `preferences.${agentId}`, decodeChoices) ?? {};
		return { user: saved(this.context.globalState), folder: saved(this.context.workspaceState) };
	}
	savePreference(agentId: string, id: string, value: string | undefined, everywhere: boolean) {
		return Effect.suspend(() => {
			const { user, folder } = this.preferences(agentId);
			return remember(everywhere ? this.context.globalState : this.context.workspaceState, `preferences.${agentId}`, { ...(everywhere ? user : folder), [id]: value });
		}).pipe(Effect.catch(({ message }) => Effect.logWarning(`Saving a choice failed: ${message}`)));
	}

	changed(thread: Thread, what: Changed, index?: number) {
		if (thread === this.current && this.view) {
			this.dirty.add(index ?? what);
			this.services.stale.openUnsafe();
		}
	}

	private readonly flushing = Effect.gen({ self: this }, function* () {
		const { stale } = this.services;
		yield* stale.await;
		yield* Effect.sleep(flushDelay);
		stale.closeUnsafe();
		this.flush();
	}).pipe(Effect.forever);

	private flush() {
		const { current, dirty } = this;
		const items = [...dirty].filter(key => typeof key === 'number').toSorted((a, b) => a - b).map(index => [index, current.items[index]] as const);
		if (items.length) {
			this.post({ type: 'items', thread: current.id, items });
		}
		if (dirty.has('commands')) {
			this.post({ type: 'commands', commands: current.commands });
		}
		if (dirty.has('changes')) {
			this.post({ type: 'changes', changes: current.changeList() });
		}
		if (dirty.has('state')) {
			this.sendState();
		}
		dirty.clear();
	}

	save(thread: Thread) {
		// A deleted chat still ends its turn.
		return this.services.chats.save(thread, () => !thread.empty && this.threads.get(thread.id) === thread, () => { this.sendState(); });
	}

	// Threads

	private create(agentId: string | undefined) {
		const thread = new Thread(this, { id: crypto.randomUUID(), agentId }, this.services);
		this.threads.set(thread.id, thread);
		return thread;
	}

	private readonly show = Effect.fnUntraced({ self: this }, function* (thread: Thread) {
		const previous = this.current;
		this.dirty.clear();
		this.current = thread;
		this.sendThread();
		if (thread.empty) {
			this.warm();
		}
		if (previous !== thread && previous.empty) {
			this.threads.delete(previous.id);
			yield* previous.close;
		}
	});

	readonly newChat = Effect.suspend(() => {
		if (this.current.empty) {
			this.post({ type: 'focus' });
			return Effect.void;
		}
		return this.show(this.create(this.preferredAgent));
	});

	private readonly openThread = Effect.fnUntraced({ self: this }, function* (id: string) {
		if (!this.threads.has(id)) {
			const saved = yield* this.services.chats.read(id);
			if (Option.isNone(saved)) {
				return yield* showError('This chat could not be opened.');
			}
			// It can have been opened in the meantime.
			if (!this.threads.has(id)) {
				this.threads.set(id, new Thread(this, saved.value, this.services));
			}
		}
		const thread = this.threads.get(id);
		return yield* thread ? this.show(thread) : Effect.void;
	});

	private readonly deleteThread = Effect.fnUntraced({ self: this }, function* (id: string) {
		const thread = this.threads.get(id);
		this.threads.delete(id);
		if (thread) {
			if (thread === this.current) {
				this.dirty.clear();
				this.current = this.create(this.preferredAgent);
				this.sendThread();
			}
			yield* thread.close;
		}
		yield* this.services.chats.remove(id);
		this.sendState();
	});

	/** Starts the agent before the first message, so its models are listed and the reply comes sooner. */
	warm() {
		const { current } = this;
		if (this.view?.visible && current.empty && current.agentId && this.cwd && this.trusted()) {
			this.services.run(current.ensure.pipe(Effect.catch(({ message }) => Effect.logWarning(`${current.agentId}: ${message}`))));
		}
	}

	readonly setAgent = Effect.fn('ChatView.setAgent')({ self: this }, function* (id: string) {
		yield* remember(this.context.globalState, 'agent', id);
		if (this.current.agentId !== id) {
			yield* this.show(this.create(id));
		}
	});

	/** The agents to offer in chats, and the one that new chats start with. No selection offers all of them. */
	readonly choose = Effect.fn('ChatView.choose')({ self: this }, function* ({ selected, default: id }: AgentChoice) {
		const unwanted = selected?.length ? this.agents().filter(agent => !selected.includes(agent.id)).map(agent => agent.id) : [];
		yield* remember(this.context.globalState, 'hiddenAgents', unwanted);
		yield* remember(this.context.globalState, 'onboarded', true);
		if (id && this.agent(id)) {
			yield* this.setAgent(id);
		}
		this.sendState();
	});

	/** An agent the current chat has stays listed. */
	private offered() {
		const hidden = stored(this.context.globalState, 'hiddenAgents', decodeTexts) ?? [];
		return this.agents().filter(({ id }) => id === this.current.agentId || !hidden.includes(id));
	}

	readonly refreshAgents = Effect.gen({ self: this }, function* () {
		const detected = yield* this.services.agents.detect(this.agents());
		this.detected = detected;
		yield* remember(this.context.globalState, 'detected', detected);
		this.sendState();
		return detected;
	});

	readonly restartAgents = Effect.suspend(() => this.services.connections.dispose);

	// The panel

	resolveWebviewView(view: WebviewView) {
		this.view = view;
		view.webview.options = { enableScripts: true, localResourceRoots: [Uri.joinPath(this.context.extensionUri, 'media')] };
		view.webview.onDidReceiveMessage((given: unknown) => {
			const message = decodeChatMessage(given);
			this.services.run(Option.isSome(message) ? this.receive(message.value) : Effect.logWarning(`Skipped a message of the chat page: ${String(fieldsOf(given)['type'])}`));
		});
		view.onDidChangeVisibility(() => { this.warm(); });
		view.onDidDispose(() => { this.view = undefined; });
		view.webview.html = page(view.webview, this.context.extensionUri, 'chat', ['vendor.js', 'chat.js']);
	}

	post(message: ToChatPage) {
		void this.view?.webview.postMessage(message);
	}

	private sendThread() {
		const { current } = this;
		this.post({ type: 'thread', id: current.id, items: current.items, changes: current.changeList(), commands: current.commands });
		this.sendState();
		this.sendActiveFile();
	}

	/** What the pickers show. Until the agent runs, that is what it offered last time. */
	private shownOptions() {
		const { current } = this, key = `options.${current.agentId}`;
		const cached: unknown = this.context.globalState.get(key);
		if (!current.options.length && !current.mode) {
			// The mode is another chat's, so it waits for this one's.
			return { options: fieldsOf(cached)['options'] ?? [] };
		}
		const options = current.options.filter(option => option.category !== 'mode');
		if (JSON.stringify({ options }) !== JSON.stringify(cached)) {
			this.services.run(remember(this.context.globalState, key, { options }));
		}
		return { mode: current.mode, options };
	}

	private sendState() {
		const { current } = this, waiting = current.permissions.size;
		const agent = this.agent(current.agentId);
		if (this.view) {
			this.view.badge = waiting ? { value: waiting, tooltip: 'Waiting for your answer' } : undefined;
		}
		this.post({
			type: 'state', thread: current.id, title: current.title, running: current.running, waiting: waiting > 0, progress: current.progress, usage: current.usage,
			queue: current.queue.map(({ text, images }) => text || `${images.length} image`), ...this.shownOptions(),
			agent: agent && { id: agent.id, name: agent.name, login: !!agent.login },
			agents: this.offered().map(({ id, name }) => ({ id, name, installed: this.detected.find(info => info.id === id)?.installed ?? true })),
			history: this.services.chats.entries, open: !!this.cwd, trusted: this.trusted(),
		});
	}

	/** The page hears that there is a link, not the link. */
	private sendSignIn() {
		this.post({ type: 'signIn', signIn: this.services.signIn.state });
	}

	private sendActiveFile() {
		const uri = window.activeTextEditor?.document.uri;
		this.post({ type: 'activeFile', file: uri?.scheme === 'file' ? { uri: uri.toString(), name: path.basename(uri.fsPath) } : undefined });
	}

	readonly addSelection = Effect.gen({ self: this }, function* () {
		const active = window.activeTextEditor;
		if (active && !active.selection.isEmpty && active.document.uri.scheme === 'file') {
			const { document, selection } = active, { start, end } = selection;
			const last = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
			const lines = new Range(start.line, 0, last - 1, document.lineAt(last - 1).text.length);
			this.pending = { uri: document.uri.toString(), name: path.basename(document.uri.fsPath), range: `${start.line + 1}-${last}`, text: document.getText(lines) };
		}
		yield* execute('wanda.chat.focus');
		this.sendPending();
	});

	private sendPending() {
		if (this.pageReady) {
			this.post({ type: 'focus', file: this.pending });
			this.pending = undefined;
		}
	}

	private readonly receive = Effect.fnUntraced({ self: this }, function* (message: ChatMessage) {
		const { current } = this, { signIn } = this.services;
		switch (message.type) {
			case 'ready':
				this.pageReady = true;
				this.sendThread();
				this.sendSignIn();
				this.sendPending();
				this.warm();
				return yield* this.refreshAgents;
			case 'send': return yield* current.agentId ? current.send(message.message) : Effect.void;
			case 'stop': return yield* current.stop;
			case 'unqueue':
				current.queue.splice(message.index, 1);
				return this.sendState();
			case 'sendQueued': return yield* current.sendQueued(message.index);
			// Without messages there is no place in the chat to say why.
			case 'configure': return yield* current.configure(message.id, message.value).pipe(Effect.catch(error => current.empty ? Effect.fail(error) : Effect.sync(() => { current.fail(error); })));
			case 'agent': return yield* this.setAgent(message.id);
			case 'answer': return yield* current.answer(message.id, message.option ?? undefined);
			case 'newChat': return yield* this.newChat;
			case 'openThread': return yield* this.openThread(message.id);
			case 'deleteThread': return yield* this.deleteThread(message.id);
			case 'keep': return yield* current.keep(this.changedFiles(message.path));
			case 'undo': return yield* this.undo(this.changedFiles(message.path));
			case 'review': return yield* this.review(this.changedFiles(message.path));
			case 'open': return yield* this.open(message.href);
			case 'copy': return yield* editor(() => env.clipboard.writeText(message.text));
			case 'search': return this.post({ type: 'files', query: message.query, files: yield* this.services.search(message.query) });
			case 'login': return yield* current.agentId ? this.setUp(current.agentId, true) : Effect.void;
			case 'signIn':
				if (message.instead) {
					yield* signIn.cancel;
				}
				return yield* this.signInTo('claude', message.method ?? undefined);
			case 'signInCode': return yield* signIn.submit(message.code) ? Effect.void : showError('That is not a sign-in code. Copy the whole code from the browser.');
			case 'signInOpen': {
				const { link } = signIn;
				return yield* link ? editor(() => env.openExternal(Uri.parse(link))) : Effect.void;
			}
			case 'signInCopy': {
				const { link } = signIn;
				return yield* link ? editor(() => env.clipboard.writeText(link)) : Effect.void;
			}
			case 'signInCancel': return yield* signIn.cancel;
			case 'signInTerminal':
				yield* signIn.cancel;
				return yield* runInTerminal(this.agent('claude')?.login);
			case 'setup': return yield* execute('wanda.onboarding');
			case 'openFolder': return yield* execute('workbench.action.files.openFolder');
			case 'trust': return yield* execute('workbench.trust.manage');
		}
	});

	/** Makes an agent ready: the sign-in in the chat where there is one, otherwise its own command in a terminal. */
	readonly setUp = Effect.fn('ChatView.setUp')({ self: this }, function* (id: string, login: boolean) {
		const agent = this.agent(id);
		if (login && agent?.signIn) {
			void commands.executeCommand('wanda.chat.focus');
			yield* this.signInTo(id);
		} else {
			yield* runInTerminal(login ? agent?.login : agent?.install);
		}
	});

	/** Gives how it ended. */
	readonly signInTo = Effect.fn('ChatView.signInTo')({ self: this }, function* (id: string, method?: string) {
		const args = this.agent(id)?.signIn?.get(method ?? 'subscription');
		if (!args) {
			const failed: SignInState = { phase: 'failed' };
			return failed;
		}
		const state = yield* this.services.signIn.start(args);
		// A process that started signed out would go on saying so.
		if (state.phase === 'done' && ![...this.threads.values()].some(thread => thread.agentId === id && thread.running)) {
			yield* this.services.connections.stop(id);
			this.warm();
		}
		return state;
	});

	readonly cancelSignIn = Effect.suspend(() => this.services.signIn.cancel);

	private changedFiles(only: string | null | undefined) {
		return only ? [only] : [...this.current.changes.keys()];
	}

	private readonly undo = Effect.fnUntraced({ self: this }, function* (files: ReadonlyArray<string>) {
		const thread = this.current;
		const conflicts = yield* thread.conflicts(files);
		if (conflicts.length) {
			const names = conflicts.map(conflict => path.basename(conflict)).join(', ');
			const answer = yield* editor(() => window.showWarningMessage(`${names} also changed outside this chat.`, { modal: true, detail: 'Undoing restores the text from before the agent’s first edit, so those other changes are lost.' }, 'Undo Anyway'));
			if (answer !== 'Undo Anyway') {
				return;
			}
		}
		yield* thread.undo(files);
	});

	private readonly review = Effect.fnUntraced({ self: this }, function* (files: ReadonlyArray<string>) {
		const { id, changes } = this.current;
		for (const each of files) {
			if (changes.has(each)) {
				const original = Uri.from({ scheme: 'wanda-original', path: each, query: JSON.stringify({ thread: id, file: each, n: Date.now() }) });
				yield* execute('vscode.diff', original, Uri.file(each), `${path.basename(each)} (Chat Changes)`, { preview: files.length === 1 });
			} else {
				yield* this.open(each);
			}
		}
	});

	/** The text of a file before the chat's first edit, for the diff. */
	private original(uri: Uri) {
		return Option.getOrUndefined(Option.map(decodeOriginal(uri.query), ({ thread, file: name }) => this.threads.get(thread)?.changes.get(name)?.before)) ?? '';
	}

	private readonly open = Effect.fnUntraced({ self: this }, function* (href: string) {
		if (/^(https?|mailto):/i.test(href)) {
			yield* editor(() => env.openExternal(Uri.parse(href)));
			return;
		}
		const [, name = '', line] = /^(.*?)(?:[:#]L?(\d+)(?:[-:].*)?)?$/s.exec(href.startsWith('file:') ? Uri.parse(href).fsPath + (/#.*/.exec(href)?.[0] ?? '') : href) ?? [];
		const target = path.resolve(this.cwd ?? '/', name.replace(/^~(?=\/)/, os.homedir()));
		const stat = yield* file(() => fs.promises.stat(target)).pipe(Effect.option);
		if (Option.isNone(stat)) {
			return;
		}
		if (stat.value.isFile()) {
			const position = new Position(Math.max(0, (Number(line) || 1) - 1), 0);
			yield* editor(() => window.showTextDocument(Uri.file(target), { preview: true, ...(line && { selection: new Range(position, position) }) }));
		} else if (this.cwd && !path.relative(this.cwd, target).startsWith('..')) {
			yield* execute('revealInExplorer', Uri.file(target));
		}
	});
}
