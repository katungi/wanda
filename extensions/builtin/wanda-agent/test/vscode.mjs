// As much of VS Code as the extension uses, for the tests. `vitest.config.mts` puts it in place of `vscode`.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const nothing = { dispose() { } };
const event = () => nothing;

export class Uri {
	constructor(parts) { Object.assign(this, { scheme: 'file', path: '', query: '', ...parts }); }
	static file(name) { return new Uri({ path: name }); }
	static from(parts) { return new Uri(parts); }
	static joinPath(uri, ...names) { return Uri.file(path.join(uri.path, ...names)); }
	static parse(text) { return text.startsWith('file:') ? Uri.file(fileURLToPath(text)) : new Uri({ scheme: text.split(':')[0], path: text }); }
	get fsPath() { return this.path; }
	toString() { return this.scheme === 'file' ? pathToFileURL(this.path).href : this.path; }
}
export class Position { constructor(line, character) { Object.assign(this, { line, character }); } }
export class Range { constructor(start, end) { Object.assign(this, { start, end }); } }
export const ViewColumn = { One: 1 }, ConfigurationTarget = { Global: 1 };

/**
 * What the extension registered, called and said.
 * @type {{ commands: Map<string, (argument: unknown) => Promise<unknown>>, calls: any[][], errors: string[], log: string[], opened: unknown[], provider: any, original: { provideTextDocumentContent(uri: unknown): string } | undefined, panel: { webview: ReturnType<typeof makeWebview> } | undefined }}
 */
export const seen = { commands: new Map(), calls: [], errors: [], log: [], opened: [], provider: undefined, original: undefined, panel: undefined };
/** @type {Record<string, unknown>} */
export const settings = {};

/**
 * A page: what it heard, and a way to say something to it.
 * @returns {{ heard: { type: string, [field: string]: any }[], html: string, say(message: unknown): void }}
 */
function makeWebview() {
	const listeners = [];
	return {
		heard: [], html: '', cspSource: 'self', asWebviewUri: uri => uri,
		postMessage(message) { this.heard.push(structuredClone(message)); return Promise.resolve(true); },
		onDidReceiveMessage(listener) { listeners.push(listener); return nothing; },
		say(message) { for (const listener of listeners) { listener(message); } },
	};
}
/** Shows the chat panel. */
export function openPanel() {
	const closing = [], webview = makeWebview();
	seen.provider.resolveWebviewView({ webview, visible: true, onDidChangeVisibility: event, onDidDispose(listener) { closing.push(listener); return nothing; } });
	return Object.assign(webview, { close() { closing.forEach(each => each()); } });
}

export const commands = {
	registerCommand(id, run) { seen.commands.set(id, run); return nothing; },
	async executeCommand(id, ...args) { seen.calls.push([id, ...args]); return seen.commands.get(id)?.(...args); },
};
export const env = { clipboard: { writeText: async () => { } }, openExternal: async () => true };
export const window = {
	activeTextEditor: undefined,
	createOutputChannel: () => ({ appendLine(line) { seen.log.push(line); }, dispose() { } }),
	registerWebviewViewProvider(_, provider) { seen.provider = provider; return nothing; },
	createWebviewPanel() {
		const closing = [];
		seen.panel = { webview: makeWebview(), reveal() { }, onDidDispose(listener) { closing.push(listener); }, dispose() { seen.panel = undefined; closing.forEach(each => each()); } };
		return seen.panel;
	},
	showErrorMessage(text) { seen.errors.push(text); return new Promise(() => { }); },
	showTextDocument: async (uri, options) => { seen.opened.push([uri.path, options.selection?.start.line]); },
	onDidChangeActiveTextEditor: event, onDidChangeWindowState: event, onDidEndTerminalShellExecution: event, onDidCloseTerminal: event,
};
/** @type {{ workspaceFolders: { uri: Uri }[] } & Record<string, unknown>} */
export const workspace = {
	isTrusted: true,
	workspaceFolders: [],
	getConfiguration: section => ({ get: key => settings[`${section}.${key}`], async update(key, value) { settings[`${section}.${key}`] = value; } }),
	registerTextDocumentContentProvider(_, provider) { seen.original = provider; return nothing; },
	asRelativePath: uri => path.relative(workspace.workspaceFolders[0].uri.path, uri.path),
	findFiles: async () => ['src/main.rs', 'src/domain.rs', 'readme.md'].map(name => Uri.joinPath(workspace.workspaceFolders[0].uri, name)),
	onDidChangeWorkspaceFolders: event, onDidGrantWorkspaceTrust: event,
};

/** Keeps values as VS Code does, as JSON. */
function makeState(saved = {}) {
	return { saved, get(key, otherwise) { return key in saved ? JSON.parse(saved[key]) : otherwise; }, async update(key, value) { if (value === undefined) { delete saved[key]; } else { saved[key] = JSON.stringify(value); } } };
}
/** @returns {import('vscode').ExtensionContext} */
export function makeContext(storage, extension) {
	return { subscriptions: [], globalState: makeState(), workspaceState: makeState(), globalStorageUri: Uri.file(storage), extensionUri: Uri.file(extension), extensionPath: extension, extension: { packageJSON: { version: '1.0.0' } } };
}
