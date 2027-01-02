// The whole extension, against a VS Code that only remembers what it was told (test/vscode.mjs) and the fake agent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, assert, beforeEach, expect, it, vi } from '@effect/vitest';
import { activate, deactivate } from '../src/extension.ts';
import { Uri, makeContext, openPanel, seen, settings, window, workspace } from './vscode.mjs';

const agent = 'custom:Fake';
let folder = '';
let context = makeContext('', '');

const until = (check: () => void) => vi.waitFor(check, { timeout: 8000, interval: 10 });
const run = (id: string, argument?: unknown) => seen.commands.get(id)?.(argument);
/** The latest that the page heard of a type. */
const last = (page: Pick<ReturnType<typeof openPanel>, 'heard'>, type: string) => page.heard.findLast(message => message.type === type);
const chatFile = (id: string) => path.join(folder, 'storage', 'chats', crypto.createHash('sha256').update(folder).digest('hex').slice(0, 16), `${id}.json`);

beforeEach(() => {
	// The agents of this computer are looked up too, and no test asks the network for their latest versions.
	vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
	folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wanda-extension-'));
	workspace.workspaceFolders = [{ uri: Uri.file(folder) }];
	settings['wanda.customAgents'] = { Fake: { command: process.execPath, args: [path.join(import.meta.dirname, 'agent.js')] } };
	Object.assign(seen, { calls: [], errors: [], log: [], opened: [] });
	context = makeContext(path.join(folder, 'storage'), path.dirname(import.meta.dirname));
	void context.globalState.update('agent', agent);
});
afterEach(async () => {
	await deactivate();
	vi.unstubAllGlobals();
	fs.rmSync(folder, { recursive: true, force: true });
});

it('a message gets its reply, and the chat opens again in the next window', async () => {
	activate(context);
	const page = openPanel();
	expect(page.html).toContain('/dist/chat.js');
	page.say({ type: 'ready' });
	await until(() => { expect(last(page, 'state')?.options).toMatchObject([{ id: 'model' }]); });
	page.say({ type: 'send', message: { text: 'hi', files: [], images: [] } });
	await until(() => { expect(last(page, 'state')).toMatchObject({ running: false, title: 'hi', history: [{ title: 'hi', agentId: agent }] }); });
	const [{ id }] = last(page, 'state')?.['history'] ?? [];
	const saved = JSON.parse(fs.readFileSync(chatFile(id), 'utf8'));
	expect(saved.items).toMatchObject([{ k: 'user', text: 'hi' }, { k: 'text', text: 'hello' }]);
	await deactivate();

	activate(context);
	const next = openPanel();
	next.say({ type: 'openThread', id });
	await until(() => { expect(last(next, 'thread')).toMatchObject({ id, items: saved.items }); });
	next.say({ type: 'deleteThread', id });
	await until(() => { expect(last(next, 'state')).toMatchObject({ title: '', history: [] }); });
	expect([fs.existsSync(chatFile(id)), seen.errors]).toEqual([false, []]);
});

it('a reply that is cut off by the end of the window is kept', async () => {
	activate(context);
	const page = openPanel();
	page.say({ type: 'send', message: { text: 'hang', files: [], images: [] } });
	await until(() => { expect(last(page, 'items')?.items).toContainEqual([1, expect.objectContaining({ text: 'working' })]); });
	const id = last(page, 'state')?.['thread'];
	await deactivate();
	expect(JSON.parse(fs.readFileSync(chatFile(id), 'utf8')).items).toMatchObject([{ k: 'user', text: 'hang' }, { k: 'text', text: 'working' }]);
});

it('a chat that an earlier version saved opens', async () => {
	const items = [
		{ k: 'user', text: 'old', files: [{ uri: 'file:///a', name: 'a' }], images: [] }, { k: 'thought', text: 'hm', mid: null, start: 1, end: 2 },
		{ k: 'tool', id: 't', kind: 'edit', title: 'Edit', status: 'completed', diffs: [{ path: '/a', add: 1, del: 0, lines: [{ t: '@' }, { t: '+', s: 'x' }], truncated: false }], locations: [{ path: '/a', line: null }] },
		{ k: 'plan', entries: [{ content: 'c', status: 'pending', priority: 'high' }] }, { k: 'text', text: 'done' }, { k: 'error', text: 'e', reason: 'other' },
	];
	fs.mkdirSync(path.dirname(chatFile('old')), { recursive: true });
	fs.writeFileSync(chatFile('old'), JSON.stringify({ id: 'old', agentId: agent, sessionId: 's', title: 'old', updated: 1, items, changes: [['/a', { before: null, after: 'x' }]] }));
	fs.writeFileSync(chatFile('broken'), '{');
	activate(context);
	const page = openPanel();
	page.say({ type: 'openThread', id: 'broken' });
	await until(() => { expect(seen.errors).toEqual(['This chat could not be opened.']); });
	page.say({ type: 'openThread', id: 'old' });
	await until(() => { expect(last(page, 'thread')).toMatchObject({ id: 'old', changes: [{ path: '/a', created: true }] }); });
	expect(last(page, 'thread')?.items).toMatchObject(items.map(({ k }) => ({ k })));
});

it('a chat that cannot be saved says so once', async () => {
	fs.writeFileSync(path.join(folder, 'storage'), 'not a folder');
	activate(context);
	const page = openPanel();
	for (const text of ['one', 'two']) {
		page.say({ type: 'send', message: { text, files: [], images: [] } });
		await until(() => { expect([last(page, 'state')?.running, page.heard]).toMatchObject([false, expect.arrayContaining([expect.objectContaining({ type: 'items', items: expect.arrayContaining([[expect.anything(), expect.objectContaining({ text })]]) })])]); });
	}
	expect(seen.errors).toEqual([expect.stringContaining('could not save this chat')]);
	expect(seen.log.filter(line => line.startsWith('Saving a chat failed')).length).toBeGreaterThan(1);
});

it('a new chat starts its agent after the open one was deleted', async () => {
	activate(context);
	const page = openPanel();
	page.say({ type: 'send', message: { text: 'hi', files: [], images: [] } });
	await until(() => { expect(last(page, 'state')).toMatchObject({ running: false, history: [{ title: 'hi' }] }); });
	const thread = last(page, 'state')?.['thread'];
	page.say({ type: 'deleteThread', id: thread });
	// Only an agent that runs tells its mode.
	await until(() => { expect(last(page, 'state')).toMatchObject({ title: '', history: [], mode: { id: 'mode' } }); });
	expect(last(page, 'state')?.['thread']).not.toBe(thread);
});

it('an old chat that cannot be removed does not keep a new one from being saved', async () => {
	const old = Array.from({ length: 100 }, (_, i) => ({ id: `old${i}`, title: `old ${i}`, updated: i }));
	void context.workspaceState.update('threads', old);
	fs.mkdirSync(chatFile('old0'), { recursive: true });
	activate(context);
	const page = openPanel();
	page.say({ type: 'send', message: { text: 'hi', files: [], images: [] } });
	await until(() => { expect(last(page, 'state')).toMatchObject({ running: false, history: expect.arrayContaining([expect.objectContaining({ title: 'hi' })]) }); });
	expect([last(page, 'state')?.['history'].length, seen.errors, seen.log]).toEqual([100, [], [expect.stringContaining('Removing an old chat failed')]]);
	expect(context.workspaceState.get<ReadonlyArray<unknown>>('threads')).toHaveLength(100);
});

it('a selection waits for a page that listens', async () => {
	activate(context);
	const closed = openPanel();
	closed.say({ type: 'ready' });
	await until(() => { expect(last(closed, 'thread')).toBeDefined(); });
	closed.close();
	Object.assign(window, { activeTextEditor: { document: { uri: Uri.file('/a.txt'), lineAt: () => ({ text: 'one' }), getText: () => 'one' }, selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } } });
	try {
		await run('wanda.addToChat');
	} finally {
		Object.assign(window, { activeTextEditor: undefined });
	}
	const page = openPanel();
	expect([last(closed, 'focus'), last(page, 'focus')]).toEqual([undefined, undefined]);
	page.say({ type: 'ready' });
	await until(() => { expect(last(page, 'focus')).toMatchObject({ file: { name: 'a.txt', range: '1-1', text: 'one' } }); });
});

it('changes can be reviewed and undone from the page', async () => {
	const file = path.join(folder, 'edited.txt');
	fs.writeFileSync(file, 'one\ntwo\n');
	activate(context);
	const page = openPanel();
	page.say({ type: 'send', message: { text: `edit ${file}`, files: [], images: [] } });
	await until(() => { expect(last(page, 'changes')?.changes).toMatchObject([{ path: file }]); });
	page.say({ type: 'review' });
	await until(() => { expect(seen.calls.at(-1)?.[0]).toBe('vscode.diff'); });
	expect(seen.original?.provideTextDocumentContent(seen.calls.at(-1)?.[1])).toBe('one\ntwo\n');
	await until(() => { expect(last(page, 'state')?.running).toBe(false); });
	page.say({ type: 'undo', path: file });
	await until(() => { expect(last(page, 'changes')?.changes).toEqual([]); });
	expect(fs.readFileSync(file, 'utf8')).toBe('one\ntwo\n');
});

it('the page finds and opens files, and what it cannot mean is skipped', async () => {
	fs.writeFileSync(path.join(folder, 'a.txt'), '');
	activate(context);
	const page = openPanel();
	page.say({ type: 'search', query: 'main' });
	await until(() => { expect(last(page, 'files')?.files).toMatchObject([{ path: 'src/main.rs' }, { path: 'src/domain.rs' }]); });
	page.say({ type: 'open', href: 'a.txt:12' });
	await until(() => { expect(seen.opened).toEqual([[path.join(folder, 'a.txt'), 11]]); });
	page.say({ type: 'signInCode', code: 'half' });
	await until(() => { expect(seen.errors).toEqual([expect.stringContaining('not a sign-in code')]); });
	page.say({ type: 'nonsense' });
	page.say({ type: 'open' });
	await until(() => { expect(seen.log).toEqual(['Skipped a message of the chat page: nonsense', 'Skipped a message of the chat page: open']); });
});

it('the commands of the editor\'s onboarding keep their contract', async () => {
	activate(context);
	expect(await run('wanda.agents.detect')).toContainEqual(expect.objectContaining({ id: agent, name: 'Fake', installed: true, signIn: false }));
	await run('wanda.agents.choose', { default: agent, selected: [agent] });
	expect([context.globalState.get('agent'), context.globalState.get('onboarded')]).toEqual([agent, true]);
	expect(await run('wanda.agents.signIn', { id: agent })).toEqual({ phase: 'failed', error: 'Fake cannot sign in from here.' });
	expect(await run('wanda.agents.run', { id: agent, login: false })).toBeUndefined();
	await run('wanda.agents.cancelSignIn');
	await expect(run('wanda.agents.signIn', {})).rejects.toThrow();
});

it('the setup page shows the agents and closes when done', async () => {
	settings['workbench.colorTheme'] = 'Wanda Light';
	activate(context);
	await run('wanda.onboarding');
	const webview = seen.panel?.webview;
	assert(webview);
	webview.say({ type: 'ready' });
	await until(() => { expect(last(webview, 'agents')?.agents).toContainEqual(expect.objectContaining({ id: agent })); });
	expect(last(webview, 'state')).toMatchObject({ agent, folder: true, look: 'light' });
	webview.say({ type: 'look', look: 'dark' });
	await until(() => { expect(settings['workbench.colorTheme']).toBe('Wanda Dark'); });
	webview.say({ type: 'done' });
	await until(() => { expect(seen.calls).toEqual([['wanda.chat.focus']]); });
	expect([seen.panel, context.globalState.get('onboarded')]).toEqual([undefined, true]);
});

it('a chat that was opened to read it starts its agent for the list of skills', async () => {
	settings['wanda.customAgents'] = { Fake: { command: process.execPath, args: [path.join(import.meta.dirname, 'agent.js'), 'lists:claude'] } };
	fs.mkdirSync(path.join(folder, '.agents/skills/elsewhere'), { recursive: true });
	fs.writeFileSync(path.join(folder, '.agents/skills/elsewhere/SKILL.md'), '');
	fs.mkdirSync(path.dirname(chatFile('old')), { recursive: true });
	fs.writeFileSync(chatFile('old'), JSON.stringify({ id: 'old', agentId: agent, sessionId: 's', title: 'old', updated: 1, items: [{ k: 'user', text: 'old', files: [], images: [] }], changes: [] }));
	activate(context);
	const page = openPanel();
	page.say({ type: 'openThread', id: 'old' });
	await until(() => { expect(last(page, 'thread')).toMatchObject({ id: 'old', commands: { commands: [], listed: false } }); });
	page.say({ type: 'commands' });
	await until(() => { expect(last(page, 'commands')).toMatchObject({ commands: [{ name: 'compact', skill: false }, { name: 'tidy', skill: true, source: 'Personal' }], installed: expect.arrayContaining(['elsewhere']), listed: true }); });
});
