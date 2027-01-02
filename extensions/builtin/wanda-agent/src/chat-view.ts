import { Cause, Effect, Latch, Option, PubSub } from 'effect';
import { env, window, workspace } from 'vscode';
import type { ExtensionContext, Uri, WebviewView, WebviewViewProvider } from 'vscode';
import { matchAgentEvent } from './agent-setup.ts';
import type { AgentEvent, AgentSetup } from './agent-setup.ts';
import { ChatPage } from './chat-page.ts';
import { editor, execute } from './editor.ts';
import type { Run } from './editor.ts';
import { activeFile, activeSelection, openLink, originalScheme, originalText, review, undo } from './file-actions.ts';
import { decodeChatMessage } from './messages.ts';
import type { ChatMessage } from './messages.ts';
import { OpenChats } from './open-chats.ts';
import type { OpenChatsHost } from './open-chats.ts';
import { fieldsOf } from './protocol.ts';
import { makeFileSearch } from './search.ts';
import type { FileSearch } from './search.ts';
import { installedSkills } from './skill-folders.ts';
import type { Changed } from './thread.ts';

/** Streaming changes a chat many times a second, so the panel hears about them together. */
const flushDelay = 33;

interface Services {
	readonly search: FileSearch;
	readonly setup: AgentSetup;
	readonly run: Run;
}

/** The chat panel: shows the current chat, and does what the user asks there. */
export class ChatView implements WebviewViewProvider, OpenChatsHost {
	private readonly page = new ChatPage();
	/** What the page has yet to hear of the current chat. */
	private readonly dirty = new Set<Changed>();
	/** Open while there is something. */
	private readonly stale = Latch.makeUnsafe();
	private installed: ReadonlyArray<string> = [];

	private readonly extensionUri: Uri;
	private readonly chats: OpenChats;
	private readonly services: Services;

	private constructor(extensionUri: Uri, chats: OpenChats, services: Services) {
		this.extensionUri = extensionUri;
		this.chats = chats;
		this.services = services;
	}

	/** Registers the panel. What it starts lives as long as the scope. */
	static readonly make = Effect.fnUntraced(function* (context: ExtensionContext, setup: AgentSetup, run: Run) {
		const events = yield* setup.events;
		const chats: OpenChats = yield* OpenChats.make(context, setup, { changed: what => { view.changed(what); }, switched: () => { view.switched(); } });
		const view = new ChatView(context.extensionUri, chats, { setup, run, search: yield* makeFileSearch });
		context.subscriptions.push(
			window.registerWebviewViewProvider('wanda.chat', view, { webviewOptions: { retainContextWhenHidden: true } }),
			workspace.registerTextDocumentContentProvider(originalScheme, { provideTextDocumentContent: uri => originalText(uri, chats.threads) }),
			window.onDidChangeActiveTextEditor(() => { view.sendActiveFile(); }),
			workspace.onDidChangeWorkspaceFolders(() => { chats.foldersChanged(); }),
			workspace.onDidGrantWorkspaceTrust(() => { view.warm(); }));
		yield* Effect.forkScoped(view.flushing);
		yield* PubSub.take(events).pipe(Effect.flatMap(event => view.onAgentEvent(event)), Effect.catchCause(cause => Effect.logError('An event of the agents was missed:', cause)), Effect.forever, Effect.forkScoped);
		return view;
	});

	changed(what: Changed) {
		if (this.page.isOpen) {
			this.dirty.add(what);
			this.stale.openUnsafe();
		}
	}
	switched() {
		this.dirty.clear();
		this.sendThread();
		this.warm();
	}

	private readonly flushing = Effect.gen({ self: this }, function* () {
		yield* this.stale.await;
		yield* Effect.sleep(flushDelay);
		this.stale.closeUnsafe();
		this.flush();
	}).pipe(Effect.forever);

	private flush() {
		const { chats: { current, cwd = '' }, dirty } = this;
		const items = [...dirty].filter(key => typeof key === 'number').toSorted((a, b) => a - b).flatMap(index => {
			const item = current.items[index];
			return item ? [[index, item] as const] : [];
		});
		if (items.length) {
			this.page.post({ type: 'items', thread: current.id, items });
		}
		if (dirty.has('commands')) {
			this.page.post({ type: 'commands', ...this.commands() });
		}
		if (dirty.has('changes')) {
			this.page.post({ type: 'changes', changes: current.changes.list(cwd) });
		}
		if (dirty.has('state')) {
			this.sendState();
		}
		dirty.clear();
	}

	private onAgentEvent(event: AgentEvent) {
		return matchAgentEvent(event, {
			AgentsChanged: () => Effect.sync(() => { this.sendState(); }),
			SignInChanged: ({ signIn }) => Effect.sync(() => { this.page.post({ type: 'signIn', signIn }); }),
			Chosen: ({ id }) => this.chats.useAgent(id),
			// Ending a process takes a moment, and the next events do not wait for it.
			SignedIn: ({ id }) => Effect.sync(() => { this.services.run(this.chats.stopIdle(id).pipe(Effect.andThen(Effect.sync(() => { this.warm(); })))); }),
			Updated: ({ id }) => Effect.sync(() => { this.services.run(this.chats.settledOf(id).pipe(Effect.andThen(this.chats.stopIdle(id)), Effect.andThen(Effect.sync(() => { this.warm(id); })))); }),
		});
	}

	/** Starts the agent before the first message, so its models are listed and the reply comes sooner. A chat with messages waits for the next one, unless its agent is the `updated` one. */
	warm(updated?: string) {
		const { current, cwd } = this.chats;
		if (this.page.visible && current.agentId && (current.empty || current.agentId === updated) && cwd && this.chats.trusted()) {
			this.services.run(current.ensure.pipe(Effect.catch(({ message }) => Effect.logWarning(`${current.agentId}: ${message}`))));
		}
	}

	/** Waits for the turns that run in any chat. */
	readonly settled = Effect.suspend(() => Effect.forEach(this.chats.threads.values(), thread => thread.settled, { discard: true }));

	// The commands

	readonly newChat = Effect.suspend(() => {
		if (this.chats.current.empty) {
			this.page.focus();
			return Effect.void;
		}
		return this.chats.startNew;
	});

	/** Shows the list of chats. */
	showHistory() {
		this.page.post({ type: 'history' });
	}

	readonly addSelection = Effect.gen({ self: this }, function* () {
		const selected = activeSelection();
		yield* execute('wanda.chat.focus');
		this.page.focus(selected);
	});

	// The page

	resolveWebviewView(view: WebviewView) {
		this.page.open(view, this.extensionUri, given => {
			const message = decodeChatMessage(given);
			this.services.run(Option.isSome(message) ? this.receive(message.value) : Effect.logWarning(`Skipped a message of the chat page: ${String(fieldsOf(given)['type'])}`));
		});
		view.onDidChangeVisibility(() => { this.warm(); });
	}

	private commands(listed = false) {
		const { commands } = this.chats.current;
		return { commands, installed: this.installed, listed: listed || commands.length > 0 };
	}
	private readonly findSkills = Effect.suspend(() => installedSkills(this.chats.cwd)).pipe(Effect.flatMap(found => Effect.sync(() => {
		if (found.join('\n') !== this.installed.join('\n')) {
			this.installed = found;
			this.changed('commands');
		}
	})));
	/** Starts the agent for its commands, also in a chat that was opened only to read it. */
	private readonly listCommands = Effect.suspend(() => {
		const { current, cwd } = this.chats;
		const ready = current.agentId && cwd && this.chats.trusted() ? current.ready.pipe(Effect.asVoid, Effect.catch(({ message }) => Effect.logWarning(`${current.agentId}: ${message}`))) : Effect.void;
		return ready.pipe(Effect.andThen(Effect.sync(() => {
			if (this.chats.current === current) {
				this.page.post({ type: 'commands', ...this.commands(true) });
			}
		})));
	});

	private sendThread() {
		const { current, cwd = '' } = this.chats;
		this.page.post({ type: 'thread', id: current.id, items: current.items, changes: current.changes.list(cwd), commands: this.commands() });
		this.sendState();
		this.sendActiveFile();
	}

	/** What the pickers show. Until the agent runs, that is what it offered last time. */
	private shownOptions() {
		const { agentId, mode, options } = this.chats.current;
		return options.length ? { mode, options: options.filter(option => option !== mode) } : { options: agentId ? this.services.setup.settings.options(agentId) : [] };
	}

	private sendState() {
		const { chats: { current, cwd, history }, services: { setup } } = this, waiting = current.transcript.questions;
		const agent = setup.agent(current.agentId);
		this.page.badge(waiting);
		this.page.post({
			type: 'state', thread: current.id, title: current.title, running: current.running, waiting: waiting > 0, progress: current.progress, usage: current.usage,
			queue: current.queue.map(({ text, images }) => text || `${images.length} image`), ...this.shownOptions(),
			agent: agent && { id: agent.id, name: agent.name, login: !!agent.login, update: setup.updateOf(agent.id) },
			agents: setup.offered(current.agentId),
			history, open: !!cwd, trusted: this.chats.trusted(),
		});
	}

	private sendActiveFile() {
		this.page.post({ type: 'activeFile', file: activeFile() });
	}

	private readonly receive = Effect.fnUntraced({ self: this }, function* (message: ChatMessage) {
		const { chats, services: { setup, search } } = this, { current, cwd } = chats;
		/** Without a path it is about every changed file. */
		const changedFiles = (only: string | null | undefined) => only ? [only] : current.changes.paths;
		switch (message.type) {
			case 'ready':
				this.sendThread();
				this.page.post({ type: 'signIn', signIn: setup.signInState });
				this.page.listens();
				this.warm();
				this.services.run(this.findSkills);
				return yield* setup.refresh;
			case 'send': return yield* current.agentId ? current.send(message.message) : Effect.void;
			case 'stop': return yield* current.stop;
			case 'unqueue': return current.unqueue(message.index);
			case 'sendQueued': return yield* current.sendQueued(message.index);
			// Without messages there is no place in the chat to say why.
			case 'configure': return yield* current.configure(message.id, message.value).pipe(Effect.catch(error => current.empty ? Effect.fail(error) : Effect.logWarning(`${current.agentId}: a choice was not made:`, Cause.fail(error)).pipe(Effect.andThen(Effect.sync(() => { current.fail(error); })))));
			case 'agent': return yield* setup.prefer(message.id);
			case 'answer': return yield* current.transcript.answer(message.id, message.option ?? undefined);
			case 'newChat': return yield* this.newChat;
			case 'openThread': return yield* chats.open(message.id);
			case 'deleteThread': return yield* chats.remove(message.id);
			case 'keep': return yield* current.keep(changedFiles(message.path));
			case 'undo': return yield* undo(current, changedFiles(message.path));
			case 'review': return yield* review(current, changedFiles(message.path), cwd);
			case 'open': return yield* openLink(message.href, cwd);
			case 'copy': return yield* editor(() => env.clipboard.writeText(message.text));
			case 'search': return this.page.post({ type: 'files', query: message.query, files: yield* search(message.query) });
			case 'commands': return yield* Effect.all([this.findSkills, this.listCommands], { concurrency: 'unbounded', discard: true });
			case 'login':
			case 'signIn':
			case 'signInCode':
			case 'signInOpen':
			case 'signInCopy':
			case 'signInCancel':
			case 'signInTerminal': return yield* setup.receive(message, current.agentId);
			case 'update': return yield* current.agentId ? setup.update(current.agentId) : Effect.void;
			case 'setup': return yield* execute('wanda.onboarding');
			case 'openFolder': return yield* execute('workbench.action.files.openFolder');
			case 'trust': return yield* execute('workbench.trust.manage');
		}
	});
}
