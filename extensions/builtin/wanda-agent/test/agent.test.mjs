// Against real processes: a fake agent (test/agent.js) and a fake `claude` (test/claude.js) that misbehave on request.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, expect, test } from 'vitest';
import { AcpClient } from '../acp.js';
import { Connections } from '../connections.js';
import { carried } from '../preferences.js';
import { stopsDone } from '../processes.js';
import { SignIn, signInLink } from '../signin.js';
import { Thread } from '../thread.js';
import { validPermission, validUpdate } from '../validate.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wanda-agent-'));
const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) { await cleanup(); } });
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

const command = (script, ...flags) => ({ command: process.execPath, args: [path.join(import.meta.dirname, script), ...flags], env: { ...process.env }, cwd: folder });
/** A process that ended keeps its number until its parent collects it, a moment later: `ps` tells the two apart. */
const alive = pid => /^[^Z\s]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const until = async (check, timeout = 4000) => {
	for (const end = Date.now() + timeout; Date.now() < end; await sleep(10)) { if (await check()) { return; } }
	throw new Error(`timed out: ${check}`);
};

function client(flags, handlers = {}, limits = { grace: 200 }) {
	const seen = { exits: [], errors: [] };
	const acp = new AcpClient(command('agent.js', ...flags), { onNotification() { }, onRequest: async () => ({}), onExit: error => seen.exits.push(error), onError: error => seen.errors.push(error), ...handlers }, limits);
	cleanups.push(() => acp.dispose());
	return { acp, seen };
}

/** A chat with a fake agent, and the choices its host kept. */
function chat(flags, options = {}) {
	const saved = { user: {}, folder: {}, ...options.saved }, log = [];
	const agent = { id: 'fake', name: 'Fake' };
	const connections = options.connections ?? new Connections({ version: '1', log: text => log.push(text), launch: async () => command('agent.js', ...flags) });
	cleanups.push(() => connections.dispose());
	const host = {
		connections, cwd: folder, stopTimeout: 150, trusted: () => true, agent: () => agent, changed() { }, save() { },
		preferences: () => saved, savePreference: (_, id, value, everywhere) => { saved[everywhere ? 'user' : 'folder'][id] = value; },
	};
	return { thread: new Thread(host, { id: String(Math.random()), agentId: 'fake' }), connections, saved, log };
}
const message = text => ({ text, files: [], images: [] });

// Processes

test('closing an agent ends it and what it started, though both ignore the signal', async () => {
	const { acp } = client(['stubborn', 'child', 'stray']);
	const { pid, child, stray } = await acp.request('pids');
	expect([pid, child, stray].map(alive)).toEqual([true, true, true]);
	await acp.dispose();
	await until(() => ![pid, child, stray].some(alive));
});

test('an agent that ends by itself leaves nothing behind', async () => {
	const { acp, seen } = client(['child']);
	const { child } = await acp.request('pids');
	acp.notify('exit');
	await until(() => seen.exits.length && !alive(child));
	expect(seen.exits[0].code).toBe('exit');
});

test('closing during the start ends the process too', async () => {
	const { thread, connections } = chat(['mute']);
	const opened = thread.ensure();
	opened.catch(() => { });
	await until(() => connections.clients.size);
	const [{ child: { pid } }] = connections.clients.keys();
	await connections.dispose();
	expect(alive(pid)).toBe(false);
	await expect(opened).rejects.toThrow('closed');
});

test('closing again waits for the end that is under way', async () => {
	const { acp } = client(['stubborn']);
	const { pid } = await acp.request('pids');
	void acp.dispose();
	await stopsDone();
	expect(alive(pid)).toBe(false);
});

// Messages

test('a message without an end stops at the limit', async () => {
	const { acp, seen } = client(['flood'], {}, { grace: 200, maxMessage: 1 << 20 });
	await until(() => seen.exits.length);
	expect(seen.exits[0].code).toBe('invalid');
	expect(acp.size).toBeLessThan(3 << 20);
});

test('a long message arrives whole, and lines that are not messages are skipped', async () => {
	const { acp } = client([]);
	expect((await acp.request('long', { length: 5 << 20 })).text.length).toBe(5 << 20);
	expect(await acp.request('noise')).toEqual({ fine: true });
});

test('a handler that throws does not end the host', async () => {
	const { acp, seen } = client([], { onNotification() { throw new Error('notification'); }, onRequest() { throw new Error('request'); } });
	expect(await acp.request('callback')).toMatchObject({ error: { code: -32603, message: 'request' } });
	expect(seen.errors.map(error => error.message)).toEqual(['notification']);
});

const valid = update => validUpdate({ sessionId: 's', update });
test('updates and questions of the wrong shape are told apart', () => {
	expect(valid({ sessionUpdate: 'tool_call', toolCallId: 't', title: null, locations: [{ path: '/a' }], content: [{ type: 'diff', path: '/a', oldText: null, newText: '' }] })).toBe(true);
	expect(valid({ sessionUpdate: 'something_new' })).toBe(true);
	expect(valid({ sessionUpdate: 'constructor' })).toBe(true);
	expect([undefined, 'text', {}, { sessionUpdate: 'tool_call' }, { sessionUpdate: 'tool_call', toolCallId: 't', title: {} }, { sessionUpdate: 'tool_call', toolCallId: 't', locations: [{ path: 1 }] }, { sessionUpdate: 'plan', entries: 'x' }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: {} } }].map(valid)).toEqual(Array(8).fill(false));
	expect(validPermission({ sessionId: 's', toolCall: { toolCallId: 't' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] })).toBe(true);
	expect(validPermission({ sessionId: 's', toolCall: { toolCallId: 't' }, options: [] })).toBe(false);
	expect(validPermission({ sessionId: 's', options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] })).toBe(false);
});

test('a chat goes on after an update that is not valid', async () => {
	const { thread, log } = chat(['invalid']);
	await thread.run(message('hi'));
	expect(thread.items.map(item => [item.k, item.text])).toEqual([['user', 'hi'], ['text', 'hello']]);
	expect(log).toEqual(['Fake: skipped an update that is not valid']);
});

test('an agent of another protocol version is not used', async () => {
	const { thread, connections } = chat(['version2']);
	await expect(thread.ensure()).rejects.toThrow('another version');
	expect([connections.clients.size, connections.running.size]).toEqual([0, 0]);
});

// Stop

test('an agent that ignores Stop is closed, and the next message starts it again', async () => {
	const { thread, connections } = chat(['deaf']);
	const other = chat([], { connections }).thread;
	const [turn, otherTurn] = [thread.run(message('hang')), other.run(message('hang'))];
	await until(() => thread.prompting && other.prompting);
	thread.stop();
	await Promise.all([turn, otherTurn]);
	expect([thread.running, thread.items.at(-1).k, other.items.at(-1).k]).toEqual([false, 'note', 'error']);
	expect(other.items.at(-1).text).toContain('did not stop when asked');
	await thread.run(message('hi'));
	expect(thread.items.at(-1).text).toBe('hello');
});

test('a message to send now goes out though the agent ignored Stop', async () => {
	const { thread } = chat(['deaf']);
	const turn = thread.run(message('hang'));
	await until(() => thread.prompting);
	thread.send(message('hi'));
	thread.sendQueued(0);
	await turn;
	expect(thread.items.at(-1).text).toBe('hello');
});

test('a message to send now goes out though the agent answered Stop with an error', async () => {
	const { thread } = chat(['rude']);
	const turn = thread.run(message('hang'));
	await until(() => thread.prompting);
	thread.send(message('hi'));
	thread.sendQueued(0);
	await turn;
	expect([thread.items.at(-1).text, thread.sendNext]).toEqual(['hello', false]);
});

test('an agent that listens keeps running', async () => {
	const { thread, connections } = chat([]);
	const turn = thread.run(message('hang'));
	await until(() => thread.prompting);
	thread.stop();
	await turn;
	await sleep(250);
	expect([thread.running, connections.clients.size]).toEqual([false, 1]);
});

test('Stop does not wait for an agent that is still starting', async () => {
	const { thread } = chat(['mute']);
	const turn = thread.run(message('hi'));
	await until(() => thread.abandon);
	thread.stop();
	await turn;
	expect([thread.running, thread.items.length]).toEqual([false, 1]);
});

// Choices

test('a mode stays in its folder, a model does not, and working without asking stays in its chat', async () => {
	const { thread, saved, connections } = chat([]);
	await thread.ensure();
	await thread.configure('model', 'large');
	await thread.configure('mode', 'plan');
	expect(saved).toEqual({ user: { model: 'large' }, folder: { mode: 'plan' } });
	const next = chat([], { saved, connections }).thread;
	await next.ensure();
	expect(next.options.map(option => option.value)).toEqual(['large', 'plan']);
	await next.configure('mode', 'bypassPermissions');
	expect([next.mode.value, saved.folder.mode]).toEqual(['bypassPermissions', undefined]);
	const last = chat([], { saved, connections }).thread;
	await last.ensure();
	expect(last.mode.value).toBe('default');
});

test('modes that earlier versions kept for all folders do not carry over', () => {
	const mode = { id: 'mode', category: 'mode', values: [{ value: 'default' }, { value: 'acceptEdits' }, { value: 'full-access' }, { value: 'auto', description: 'Automatically approve tool calls' }] };
	expect(carried({ user: { mode: 'acceptEdits' }, folder: {} }, [mode])).toEqual([]);
	expect(carried({ user: {}, folder: { mode: 'acceptEdits' } }, [mode])).toEqual([['mode', 'acceptEdits']]);
	for (const value of ['full-access', 'auto', 'gone']) { expect(carried({ user: {}, folder: { mode: value } }, [mode])).toEqual([]); }
});

// Sign-in

function signIn(flags, options = {}) {
	const states = [];
	const file = path.join(folder, `signed-in-${Math.random()}`);
	const launch = command('claude.js', ...flags);
	const it = new SignIn({
		launch: async () => ({ ...launch, env: { ...launch.env, SIGNED_IN: file } }), grace: 200, timeout: 5000,
		check: async () => ({ signedIn: fs.existsSync(file), account: 'Max' }), changed: () => states.push(it.state.phase), ...options,
	});
	cleanups.push(() => it.cancel());
	// The fake takes its script and flags as arguments, so the ones of the sign-in follow them.
	return { it, states, start: () => it.start([...launch.args, 'auth', 'login', '--claudeai']) };
}

test('signs in when the browser comes back', async () => {
	const { states, start } = signIn(['browser']);
	expect(await start()).toEqual({ phase: 'done', account: 'Max' });
	expect(states).toEqual(['starting', 'waiting', 'checking', 'done']);
});

test('signs in with a pasted code, which nothing keeps', async () => {
	const { it, start } = signIn([]);
	const running = start();
	await until(() => it.link);
	expect(['', 'two words#b', 'a#b\nc', 'x#'.padEnd(5000, 'y'), undefined, 'half', 'half#', '#half'].map(code => it.submit(code))).toEqual(Array(8).fill(false));
	expect(it.submit(' right-code#state ')).toBe(true);
	expect((await running).phase).toBe('done');
	expect(JSON.stringify([it.state, Object.keys(it.attempt)])).not.toContain('right-code');
});

test('says that a code was wrong, and starts again', async () => {
	const { it, start } = signIn([]);
	const running = start();
	await until(() => it.link);
	it.submit('wrong#state');
	expect(await running).toMatchObject({ phase: 'failed', error: expect.stringContaining('code did not work') });
	const again = start();
	await until(() => it.link);
	it.submit('right-code#state');
	expect((await again).phase).toBe('done');
});

test('asks again when the command says the code is not whole', async () => {
	const { it, start } = signIn(['picky']);
	const running = start();
	await until(() => it.link);
	it.submit('odd#state');
	await until(() => it.state.error);
	expect([it.state.phase, !!it.link]).toEqual(['waiting', true]);
	it.submit('right-code#state');
	expect((await running).phase).toBe('done');
});

test('cancelling ends the command', async () => {
	const { it, start } = signIn(['stubborn']);
	void start();
	await until(() => it.link);
	const { pid } = it.attempt.child;
	await it.cancel();
	expect([it.state.phase, alive(pid)]).toEqual(['idle', false]);
});

test('a sign-in that takes too long, fails, or leaves the agent signed out is not one', async () => {
	expect(await signIn([], { timeout: 300 }).start()).toMatchObject({ phase: 'failed', error: expect.stringContaining('too long') });
	expect(await signIn(['broken']).start()).toEqual({ phase: 'failed', error: 'Login failed: see' });
	expect(await signIn(['browser'], { check: async () => ({ signedIn: false }) }).start()).toMatchObject({ phase: 'failed', error: expect.stringContaining('signed out') });
	expect(await signIn([], { launch: async () => { throw new Error('Claude Code is not installed.'); } }).start()).toEqual({ phase: 'failed', error: 'Claude Code is not installed.' });
});

test('only a link of the maker is offered', async () => {
	const good = 'https://claude.com/cai/oauth/authorize?code=true&state=a';
	expect(signInLink(`visit: \u001b[4m${good}\u001b[0m\n`)).toBe(good);
	expect(signInLink(`visit: ${good}`)).toBeUndefined();
	for (const link of ['http://claude.com/a', 'https://claude.com.evil.test/a', 'https://notclaude.com/a', 'https://claude.ai@evil.test/a', 'https://user:pass@claude.ai/a', 'https://claude.ai:8443/a', String.raw`https://claude.ai\@evil.test/a`, 'https://evil.test/?claude.ai', `https://claude.ai/${'a'.repeat(17_000)}`]) {
		expect(signInLink(`visit: ${link}\n`)).toBeUndefined();
	}
	const { it, start } = signIn(['suspicious'], { timeout: 400 });
	const running = start();
	await sleep(200);
	expect([it.state.phase, it.link, it.submit('right-code#state')]).toEqual(['starting', undefined, false]);
	await running;
});
