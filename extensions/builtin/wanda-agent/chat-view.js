'use strict';
const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detect, listAgents, locate } = require('./agents.js');
const { Connections } = require('./connections.js');
const { stopsDone } = require('./processes.js');
const { SignIn } = require('./signin.js');
const { Thread } = require('./thread.js');
const { page } = require('./page.js');

const savedThreads = 100;

/** The chat panel and its threads. */
class ChatView {
	constructor(context) {
		this.context = context;
		this.log = vscode.window.createOutputChannel('Wanda Agents');
		this.cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const storage = context.globalStorageUri.fsPath;
		// Chats belong to their folder, like the agents' own sessions.
		this.folder = path.join(storage, 'chats', crypto.createHash('sha256').update(this.cwd ?? '').digest('hex').slice(0, 16));
		this.connections = new Connections({ storage, extensionDir: context.extensionPath, version: context.extension.packageJSON.version, log: text => this.log.appendLine(text) });
		this.threads = new Map();
		/** The sign-in of the only agent that has one here. */
		this.signIn = new SignIn({
			launch: async () => ({ ...await locate(this.agent('claude')), cwd: os.homedir() }),
			check: async () => (await this.refreshAgents()).find(info => info.id === 'claude') ?? {},
			changed: () => this.sendSignIn(),
		});
		this.index = context.workspaceState.get('threads', []);
		this.detected = context.globalState.get('detected', []);
		this.dirty = new Map();
		this.saving = Promise.resolve();
		this.current = this.create();
		context.subscriptions.push(
			this.log,
			vscode.window.registerWebviewViewProvider('wanda.chat', this, { webviewOptions: { retainContextWhenHidden: true } }),
			vscode.workspace.registerTextDocumentContentProvider('wanda-original', { provideTextDocumentContent: uri => { const { thread, file } = JSON.parse(uri.query); return this.threads.get(thread)?.changes.get(file)?.before ?? ''; } }),
			vscode.window.onDidChangeActiveTextEditor(() => this.sendActiveFile()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => { this.cwd ??= vscode.workspace.workspaceFolders?.[0]?.uri.fsPath; this.sendState(); }),
			vscode.workspace.onDidGrantWorkspaceTrust(() => this.warm()),
			{ dispose: () => clearTimeout(this.timer) });
	}

	/** Ends every process Wanda started. The extension host waits for it before it exits. */
	async close() {
		await Promise.all([this.signIn.cancel(), this.connections.dispose()]);
		await stopsDone();
	}

	// The threads' host

	trusted() { return vscode.workspace.isTrusted; }
	agents() { return listAgents(vscode.workspace.getConfiguration('wanda').get('customAgents')); }
	agent(id) { return this.agents().find(agent => agent.id === id); }
	preferences(agentId) {
		const saved = state => state.get(`preferences.${agentId}`, {});
		return { user: saved(this.context.globalState), folder: saved(this.context.workspaceState) };
	}
	savePreference(agentId, id, value, everywhere) {
		const { user, folder } = this.preferences(agentId);
		return (everywhere ? this.context.globalState : this.context.workspaceState).update(`preferences.${agentId}`, { ...(everywhere ? user : folder), [id]: value });
	}

	/** Streaming changes a chat many times a second, so the panel hears about them together. */
	changed(thread, what, index) {
		if (thread !== this.current || !this.view) {
			return;
		}
		if (what === 'item') {
			this.dirty.set(index, true);
		} else {
			this.dirty.set(what, true);
		}
		this.timer ??= setTimeout(() => this.flush(), 33);
	}

	flush() {
		clearTimeout(this.timer);
		this.timer = undefined;
		const items = [...this.dirty.keys()].filter(key => typeof key === 'number').sort((a, b) => a - b).map(index => [index, this.current.items[index]]);
		if (items.length) { this.post({ type: 'items', thread: this.current.id, items }); }
		if (this.dirty.has('commands')) { this.post({ type: 'commands', commands: this.current.commands }); }
		if (this.dirty.has('changes')) { this.post({ type: 'changes', changes: this.current.changeList() }); }
		if (this.dirty.has('state')) { this.sendState(); }
		this.dirty.clear();
	}

	save(thread) {
		this.saving = this.saving.then(async () => {
			if (thread.empty || this.threads.get(thread.id) !== thread) { return; } // A deleted chat still ends its turn.
			await fs.promises.mkdir(this.folder, { recursive: true });
			const file = path.join(this.folder, `${thread.id}.json`);
			await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(thread), { mode: 0o600 });
			await fs.promises.rename(`${file}.tmp`, file);
			const entry = { id: thread.id, title: thread.title, agentId: thread.agentId, updated: thread.updated };
			this.index = [entry, ...this.index.filter(other => other.id !== thread.id)].sort((a, b) => b.updated - a.updated);
			for (const old of this.index.splice(savedThreads)) {
				await fs.promises.rm(path.join(this.folder, `${old.id}.json`), { force: true });
			}
			await this.context.workspaceState.update('threads', this.index);
			this.sendState();
		}).catch(error => this.log.appendLine(`Saving a chat failed: ${error.message}`));
		return this.saving;
	}

	// Threads

	create(agentId = this.context.globalState.get('agent')) {
		const thread = new Thread(this, { id: crypto.randomUUID(), agentId });
		this.threads.set(thread.id, thread);
		return thread;
	}

	show(thread) {
		const previous = this.current;
		this.dirty.clear();
		this.current = thread;
		if (previous !== thread && previous.empty) {
			previous.close();
			this.threads.delete(previous.id);
		}
		this.sendThread();
		if (thread.empty) { this.warm(); }
	}

	newChat(agentId) {
		if (this.current.empty && (!agentId || agentId === this.current.agentId)) {
			this.post({ type: 'focus' });
			return;
		}
		this.show(this.create(agentId));
	}

	async openThread(id) {
		let thread = this.threads.get(id);
		if (!thread) {
			try {
				thread = new Thread(this, JSON.parse(await fs.promises.readFile(path.join(this.folder, `${path.basename(id)}.json`), 'utf8')));
			} catch {
				vscode.window.showErrorMessage('This chat could not be opened.');
				return;
			}
			this.threads.set(id, thread);
		}
		this.show(thread);
	}

	async deleteThread(id) {
		this.index = this.index.filter(entry => entry.id !== id);
		const thread = this.threads.get(id);
		this.threads.delete(id);
		if (thread) {
			thread.close();
			if (thread === this.current) { this.current = this.create(); this.sendThread(); }
		}
		await this.saving; // One that had begun would write the file, and the list, again.
		this.index = this.index.filter(entry => entry.id !== id);
		await this.context.workspaceState.update('threads', this.index);
		await fs.promises.rm(path.join(this.folder, `${path.basename(id)}.json`), { force: true });
		this.sendState();
	}

	/** Starts the agent before the first message, so its models are listed and the reply comes sooner. */
	warm() {
		if (this.view?.visible && this.current.empty && this.current.agentId && this.cwd && this.trusted()) {
			this.current.ensure().catch(error => this.log.appendLine(`${this.current.agentId}: ${error.message}`));
		}
	}

	async setAgent(id) {
		await this.context.globalState.update('agent', id);
		if (this.current.agentId !== id) {
			this.show(this.create(id));
		}
	}

	/** The agents to offer in chats, and the one that new chats start with. No selection offers all of them. */
	async choose({ selected = [], default: id }) {
		const unwanted = selected.length ? this.agents().filter(agent => !selected.includes(agent.id)).map(agent => agent.id) : [];
		await this.context.globalState.update('hiddenAgents', unwanted);
		await this.context.globalState.update('onboarded', true);
		if (id && this.agent(id)) { await this.setAgent(id); }
		this.sendState();
	}

	/** An agent the current chat has stays listed. */
	offered() {
		const hidden = this.context.globalState.get('hiddenAgents', []);
		return this.agents().filter(({ id }) => id === this.current.agentId || !hidden.includes(id));
	}

	async refreshAgents() {
		this.detected = await detect(this.agents());
		await this.context.globalState.update('detected', this.detected);
		this.sendState();
		return this.detected;
	}

	// The panel

	resolveWebviewView(view) {
		this.view = view;
		view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
		view.webview.onDidReceiveMessage(message => Promise.resolve(this.receive(message)).catch(error => {
			this.log.appendLine(error.stack ?? String(error));
			vscode.window.showErrorMessage(error.message);
		}));
		view.onDidChangeVisibility(() => this.warm());
		view.onDidDispose(() => { this.view = undefined; });
		view.webview.html = page(view.webview, this.context.extensionUri, 'chat', ['vendor.js', 'chat.js']);
	}

	post(message) { this.view?.webview.postMessage(message); }

	sendThread() {
		this.post({ type: 'thread', id: this.current.id, items: this.current.items, changes: this.current.changeList(), commands: this.current.commands });
		this.sendState();
		this.sendActiveFile();
	}

	sendState() {
		const { current } = this;
		const agent = this.agent(current.agentId);
		const cached = this.context.globalState.get(`options.${current.agentId}`);
		if (current.options.length || current.mode) {
			const options = current.options.filter(option => option.category !== 'mode');
			if (JSON.stringify({ options }) !== JSON.stringify(cached)) {
				this.context.globalState.update(`options.${current.agentId}`, { options });
			}
			this.shownOptions = { mode: current.mode, options };
		} else {
			// The mode is another chat's, so it waits for this one's.
			this.shownOptions = { options: cached?.options ?? [] };
		}
		if (this.view) { this.view.badge = current.permissions.size ? { value: current.permissions.size, tooltip: 'Waiting for your answer' } : undefined; }
		this.post({
			type: 'state', thread: current.id, title: current.title, running: current.running, waiting: current.permissions.size > 0, progress: current.progress, usage: current.usage,
			queue: current.queue.map(({ text, images }) => text || `${images.length} image`), ...this.shownOptions,
			agent: agent && { id: agent.id, name: agent.name, login: !!agent.login },
			agents: this.offered().map(({ id, name }) => ({ id, name, installed: this.detected.find(info => info.id === id)?.installed ?? true })),
			history: this.index, open: !!this.cwd, trusted: this.trusted(),
		});
	}

	/** The page hears that there is a link, not the link. */
	sendSignIn() {
		this.post({ type: 'signIn', signIn: this.signIn.state });
	}

	sendActiveFile() {
		const uri = vscode.window.activeTextEditor?.document.uri;
		this.post({ type: 'activeFile', file: uri?.scheme === 'file' ? { uri: uri.toString(), name: path.basename(uri.fsPath) } : undefined });
	}

	async addSelection() {
		const editor = vscode.window.activeTextEditor;
		if (editor && !editor.selection.isEmpty && editor.document.uri.scheme === 'file') {
			const { document, selection } = editor;
			const last = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1;
			const lines = new vscode.Range(selection.start.line, 0, last - 1, document.lineAt(last - 1).text.length);
			this.pending = { uri: document.uri.toString(), name: path.basename(document.uri.fsPath), range: `${selection.start.line + 1}-${last}`, text: document.getText(lines) };
		}
		await vscode.commands.executeCommand('wanda.chat.focus');
		this.sendPending();
	}

	sendPending() {
		if (this.pageReady) {
			this.post({ type: 'focus', file: this.pending });
			this.pending = undefined;
		}
	}

	async receive(message) {
		const { current } = this;
		switch (message.type) {
			case 'ready':
				this.pageReady = true;
				this.sendThread();
				this.sendSignIn();
				this.sendPending();
				this.warm();
				return this.refreshAgents();
			case 'send': return current.agentId ? current.send(message.message) : this.context.globalState.update('agent', undefined);
			case 'stop': return current.stop();
			case 'unqueue': current.queue.splice(message.index, 1); return this.sendState();
			case 'sendQueued': return current.sendQueued(message.index);
			case 'configure': return current.configure(message.id, message.value).catch(error => { if (current.empty) { throw error; } current.fail(error); });
			case 'agent': return this.setAgent(message.id);
			case 'answer': return current.answer(message.id, message.option);
			case 'newChat': return this.newChat();
			case 'openThread': return this.openThread(message.id);
			case 'deleteThread': return this.deleteThread(message.id);
			case 'keep': return current.keep(message.path && [message.path]);
			case 'undo': return this.undo(message.path);
			case 'review': return this.review(message.path);
			case 'open': return this.open(message.href);
			case 'copy': return vscode.env.clipboard.writeText(message.text);
			case 'search': return this.post({ type: 'files', query: message.query, files: await this.search(message.query) });
			case 'login': return this.setUp(current.agentId, true);
			case 'signIn':
				if (message.instead) { await this.signIn.cancel(); }
				return this.signInTo('claude', message.method);
			case 'signInCode': return this.signIn.submit(message.code) || vscode.window.showErrorMessage('That is not a sign-in code. Copy the whole code from the browser.');
			case 'signInOpen': return this.signIn.link && vscode.env.openExternal(this.signIn.link);
			case 'signInCopy': return this.signIn.link && vscode.env.clipboard.writeText(this.signIn.link);
			case 'signInCancel': return this.signIn.cancel();
			case 'signInTerminal': await this.signIn.cancel(); return this.runInTerminal(this.agent('claude').login);
			case 'setup': return vscode.commands.executeCommand('wanda.onboarding');
			case 'openFolder': return vscode.commands.executeCommand('workbench.action.files.openFolder');
			case 'trust': return vscode.commands.executeCommand('workbench.trust.manage');
		}
	}

	/** Makes an agent ready: the sign-in in the chat where there is one, otherwise its own command in a terminal. */
	async setUp(id, login) {
		const agent = this.agent(id);
		if (login && agent?.signIn) {
			vscode.commands.executeCommand('wanda.chat.focus');
			return this.signInTo(id);
		}
		this.runInTerminal(login ? agent?.login : agent?.install);
	}

	/** @returns {Promise<{phase: string, account?: string, error?: string}>} how it ended */
	async signInTo(id, method = 'subscription') {
		const args = this.agent(id)?.signIn?.[method];
		if (!args) { return { phase: 'failed' }; }
		const state = await this.signIn.start(args);
		// A process that started signed out would go on saying so.
		if (state.phase === 'done' && ![...this.threads.values()].some(thread => thread.agentId === id && thread.running)) {
			await this.connections.stop(id);
			this.warm();
		}
		return state;
	}

	runInTerminal(command) {
		if (command) {
			const terminal = vscode.window.createTerminal({ name: 'Set Up Agent', cwd: os.homedir() });
			terminal.show();
			terminal.sendText(command);
		}
	}

	async undo(file) {
		const thread = this.current;
		const files = file ? [file] : [...thread.changes.keys()];
		const conflicts = await thread.conflicts(files);
		if (conflicts.length) {
			const names = conflicts.map(conflict => path.basename(conflict)).join(', ');
			const answer = await vscode.window.showWarningMessage(`${names} also changed outside this chat.`, { modal: true, detail: 'Undoing restores the text from before the agent’s first edit, so those other changes are lost.' }, 'Undo Anyway');
			if (answer !== 'Undo Anyway') { return; }
		}
		await thread.undo(files);
	}

	async review(file) {
		const files = file ? [file] : [...this.current.changes.keys()];
		for (const each of files) {
			const change = this.current.changes.get(each);
			if (!change) {
				await this.open(each);
				continue;
			}
			const original = vscode.Uri.from({ scheme: 'wanda-original', path: each, query: JSON.stringify({ thread: this.current.id, file: each, n: Date.now() }) });
			await vscode.commands.executeCommand('vscode.diff', original, vscode.Uri.file(each), `${path.basename(each)} (Chat Changes)`, { preview: files.length === 1 });
		}
	}

	async open(href) {
		if (/^(https?|mailto):/i.test(href)) {
			return vscode.env.openExternal(vscode.Uri.parse(href));
		}
		const [, name, line] = /^(.*?)(?:[:#]L?(\d+)(?:[-:].*)?)?$/s.exec(href.startsWith('file:') ? vscode.Uri.parse(href).fsPath + (/#.*/.exec(href)?.[0] ?? '') : href);
		const file = path.resolve(this.cwd ?? '/', name.replace(/^~(?=\/)/, os.homedir()));
		const stat = await fs.promises.stat(file).catch(() => undefined);
		if (stat?.isFile()) {
			const position = new vscode.Position(Math.max(0, (Number(line) || 1) - 1), 0);
			await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, ...(line && { selection: new vscode.Range(position, position) }) });
		} else if (stat && this.cwd && !path.relative(this.cwd, file).startsWith('..')) {
			await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(file));
		}
	}

	async search(query) {
		if (!this.files || Date.now() - this.filesAt > 15_000) {
			this.filesAt = Date.now();
			this.files = vscode.workspace.findFiles('**/*', '**/{node_modules,.git,target,dist,out,build}/**', 20_000);
		}
		const text = query.toLowerCase();
		const score = name => {
			const lower = name.toLowerCase(), base = lower.slice(lower.lastIndexOf('/') + 1);
			if (base.startsWith(text)) { return base.length; }
			if (base.includes(text)) { return 200 + base.length; }
			if (lower.includes(text)) { return 400 + lower.length; }
			let at = -1;
			for (const letter of text) { if ((at = lower.indexOf(letter, at + 1)) < 0) { return Infinity; } }
			return 800 + lower.length;
		};
		return (await this.files).map(uri => ({ uri: uri.toString(), path: vscode.workspace.asRelativePath(uri, false) }))
			.map(file => ({ ...file, score: score(file.path) })).filter(file => file.score < Infinity)
			.sort((a, b) => a.score - b.score).slice(0, 12).map(({ uri, path: name }) => ({ uri, path: name, name: path.basename(name) }));
	}
}

module.exports = { ChatView };
