import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cause, Effect, Latch, Option, Schema } from 'effect';
import type { Context, Scope } from 'effect';
import { Position, Range, Uri, env, window, workspace } from 'vscode';
import type { ExtensionContext, WebviewView, WebviewViewProvider } from 'vscode';
import type { AgentSetup, AgentSetupHost } from './agent-setup.ts';
import { ChatPage } from './chat-page.ts';
import { makeChats } from './chats.ts';
import type { Chats } from './chats.ts';
import { Connections } from './connections.ts';
import { editor, execute, showError } from './editor.ts';
import type { Run } from './editor.ts';
import { file } from './files.ts';
import { decodeChatMessage } from './messages.ts';
import type { ChatMessage, Selection, ToChatPage } from './messages.ts';
import { fieldsOf } from './protocol.ts';
import { makeFileSearch } from './search.ts';
import type { FileSearch } from './search.ts';
import type { SignInState } from './signin.ts';
import { Thread } from './thread.ts';
import type { Changed, ThreadHost } from './thread.ts';

/** Streaming changes a chat many times a second, so the panel hears about them together. */
const flushDelay = 33;

const decodeOriginal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ thread: Schema.String, file: Schema.String })));
const firstFolder = () => workspace.workspaceFolders?.[0]?.uri.fsPath;

interface Services {
	readonly connections: Context.Service.Shape<typeof Connections>;
	readonly scope: Scope.Scope;
	readonly chats: Chats;
	readonly search: FileSearch;
	readonly setup: AgentSetup;
	readonly page: ChatPage;
	/** Open while the panel has changes to hear about. */
	readonly stale: Latch.Latch;
	readonly run: Run;
}

/** The chat panel and its threads. */
export class ChatView implements WebviewViewProvider, ThreadHost, AgentSetupHost {
	cwd = firstFolder();
	current: Thread;

	private readonly threads = new Map<string, Thread>();
	private readonly dirty = new Set<number | Changed>();

	private readonly context: ExtensionContext;
	private readonly services: Services;

	private constructor(context: ExtensionContext, services: Services) {
		this.context = context;
		this.services = services;
		this.current = this.create(services.setup.settings.preferredAgent);
	}

	/** Registers the panel. What it starts lives as long as the scope. */
	static readonly make = Effect.fnUntraced(function* (context: ExtensionContext, setup: AgentSetup, run: Run) {
		// Chats belong to their folder, like the agents' own sessions.
		const folder = path.join(context.globalStorageUri.fsPath, 'chats', crypto.createHash('sha256').update(firstFolder() ?? '').digest('hex').slice(0, 16));
		const view = new ChatView(context, {
			setup, run, page: new ChatPage(), connections: yield* Connections, scope: yield* Effect.scope, chats: yield* makeChats(folder, context.workspaceState), search: yield* makeFileSearch, stale: yield* Latch.make(),
		});
		setup.serve(view);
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
	agent(id: string | undefined) {
		return this.services.setup.agent(id);
	}
	preferences(agentId: string) {
		return this.services.setup.settings.preferences(agentId);
	}
	savePreference(agentId: string, id: string, value: string | undefined, everywhere: boolean) {
		return this.services.setup.settings.savePreference(agentId, id, value, everywhere).pipe(Effect.catch(error => Effect.logWarning('Saving a choice failed:', Cause.fail(error))));
	}

	changed(thread: Thread, what: Changed, index?: number) {
		if (what === 'options' && thread.agentId) {
			// Without the mode: a new chat waits for its own.
			this.services.run(this.services.setup.settings.saveOptions(thread.agentId, thread.options.filter(option => option !== thread.mode)));
		}
		if (thread === this.current && this.services.page.isOpen) {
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
		const items = [...dirty].filter(key => typeof key === 'number').toSorted((a, b) => a - b).flatMap(index => {
			const item = current.items[index];
			return item ? [[index, item] as const] : [];
		});
		if (items.length) {
			this.post({ type: 'items', thread: current.id, items });
		}
		if (dirty.has('commands')) {
			this.post({ type: 'commands', commands: current.commands });
		}
		if (dirty.has('changes')) {
			this.post({ type: 'changes', changes: current.changes.list(this.cwd ?? '') });
		}
		if (dirty.has('state') || dirty.has('options')) {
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
			this.services.page.focus();
			return Effect.void;
		}
		return this.show(this.create(this.services.setup.settings.preferredAgent));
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
				yield* this.show(this.create(this.services.setup.settings.preferredAgent));
			}
			yield* thread.close;
		}
		yield* this.services.chats.remove(id);
		this.sendState();
	});

	/** Starts the agent before the first message, so its models are listed and the reply comes sooner. */
	warm() {
		const { current } = this;
		if (this.services.page.visible && current.empty && current.agentId && this.cwd && this.trusted()) {
			this.services.run(current.ensure.pipe(Effect.catch(({ message }) => Effect.logWarning(`${current.agentId}: ${message}`))));
		}
	}

	// What the setup of the agents asks of the chats

	agentsChanged() {
		this.sendState();
	}
	signInChanged(signIn: SignInState) {
		this.post({ type: 'signIn', signIn });
	}
	readonly chosen = Effect.fnUntraced({ self: this }, function* (id: string) {
		if (this.current.agentId !== id) {
			yield* this.show(this.create(id));
		}
	});
	/** A process that started signed out would go on saying so. */
	readonly signedIn = Effect.fnUntraced({ self: this }, function* (id: string) {
		if (![...this.threads.values()].some(thread => thread.agentId === id && thread.running)) {
			yield* this.services.connections.stop(id);
			this.warm();
		}
	});

	// The panel

	resolveWebviewView(view: WebviewView) {
		this.services.page.open(view, this.context.extensionUri, given => {
			const message = decodeChatMessage(given);
			this.services.run(Option.isSome(message) ? this.receive(message.value) : Effect.logWarning(`Skipped a message of the chat page: ${String(fieldsOf(given)['type'])}`));
		});
		view.onDidChangeVisibility(() => { this.warm(); });
	}

	private post(message: ToChatPage) {
		this.services.page.post(message);
	}
	/** Shows the list of chats. */
	showHistory() {
		this.post({ type: 'history' });
	}

	private sendThread() {
		const { current } = this;
		this.post({ type: 'thread', id: current.id, items: current.items, changes: current.changes.list(this.cwd ?? ''), commands: current.commands });
		this.sendState();
		this.sendActiveFile();
	}

	/** What the pickers show. Until the agent runs, that is what it offered last time. */
	private shownOptions() {
		const { agentId, mode, options } = this.current;
		return options.length ? { mode, options: options.filter(option => option !== mode) } : { options: agentId ? this.services.setup.settings.options(agentId) : [] };
	}

	private sendState() {
		const { current } = this, waiting = current.transcript.questions, { setup } = this.services;
		const agent = setup.agent(current.agentId);
		this.services.page.badge(waiting);
		this.post({
			type: 'state', thread: current.id, title: current.title, running: current.running, waiting: waiting > 0, progress: current.progress, usage: current.usage,
			queue: current.queue.map(({ text, images }) => text || `${images.length} image`), ...this.shownOptions(),
			agent: agent && { id: agent.id, name: agent.name, login: !!agent.login },
			agents: setup.offered(current.agentId),
			history: this.services.chats.entries, open: !!this.cwd, trusted: this.trusted(),
		});
	}

	private sendActiveFile() {
		const uri = window.activeTextEditor?.document.uri;
		this.post({ type: 'activeFile', file: uri?.scheme === 'file' ? { uri: uri.toString(), name: path.basename(uri.fsPath) } : undefined });
	}

	readonly addSelection = Effect.gen({ self: this }, function* () {
		const active = window.activeTextEditor;
		let selected: Selection | undefined;
		if (active && !active.selection.isEmpty && active.document.uri.scheme === 'file') {
			const { document, selection } = active, { start, end } = selection;
			const last = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
			const lines = new Range(start.line, 0, last - 1, document.lineAt(last - 1).text.length);
			selected = { uri: document.uri.toString(), name: path.basename(document.uri.fsPath), range: `${start.line + 1}-${last}`, text: document.getText(lines) };
		}
		yield* execute('wanda.chat.focus');
		this.services.page.focus(selected);
	});

	private readonly receive = Effect.fnUntraced({ self: this }, function* (message: ChatMessage) {
		const { current } = this, { setup } = this.services;
		switch (message.type) {
			case 'ready':
				this.sendThread();
				this.post({ type: 'signIn', signIn: setup.signInState });
				this.services.page.listens();
				this.warm();
				return yield* setup.refresh;
			case 'send': return yield* current.agentId ? current.send(message.message) : Effect.void;
			case 'stop': return yield* current.stop;
			case 'unqueue': return current.unqueue(message.index);
			case 'sendQueued': return yield* current.sendQueued(message.index);
			// Without messages there is no place in the chat to say why.
			case 'configure': return yield* current.configure(message.id, message.value).pipe(Effect.catch(error => current.empty ? Effect.fail(error) : Effect.sync(() => { current.fail(error); })));
			case 'agent': return yield* setup.prefer(message.id);
			case 'answer': return yield* current.transcript.answer(message.id, message.option ?? undefined);
			case 'newChat': return yield* this.newChat;
			case 'openThread': return yield* this.openThread(message.id);
			case 'deleteThread': return yield* this.deleteThread(message.id);
			case 'keep': return yield* current.keep(this.changedFiles(message.path));
			case 'undo': return yield* this.undo(this.changedFiles(message.path));
			case 'review': return yield* this.review(this.changedFiles(message.path));
			case 'open': return yield* this.open(message.href);
			case 'copy': return yield* editor(() => env.clipboard.writeText(message.text));
			case 'search': return this.post({ type: 'files', query: message.query, files: yield* this.services.search(message.query) });
			case 'login':
			case 'signIn':
			case 'signInCode':
			case 'signInOpen':
			case 'signInCopy':
			case 'signInCancel':
			case 'signInTerminal': return yield* setup.receive(message, current.agentId);
			case 'setup': return yield* execute('wanda.onboarding');
			case 'openFolder': return yield* execute('workbench.action.files.openFolder');
			case 'trust': return yield* execute('workbench.trust.manage');
		}
	});

	private changedFiles(only: string | null | undefined) {
		return only ? [only] : this.current.changes.paths;
	}

	private readonly undo = Effect.fnUntraced({ self: this }, function* (files: ReadonlyArray<string>) {
		const thread = this.current;
		const conflicts = yield* thread.changes.conflicts(files);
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
			if (changes.before(each) !== undefined) {
				const original = Uri.from({ scheme: 'wanda-original', path: each, query: JSON.stringify({ thread: id, file: each, n: Date.now() }) });
				yield* execute('vscode.diff', original, Uri.file(each), `${path.basename(each)} (Chat Changes)`, { preview: files.length === 1 });
			} else {
				yield* this.open(each);
			}
		}
	});

	/** The text of a file before the chat's first edit, for the diff. */
	private original(uri: Uri) {
		return Option.getOrUndefined(Option.map(decodeOriginal(uri.query), ({ thread, file: name }) => this.threads.get(thread)?.changes.before(name))) ?? '';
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
