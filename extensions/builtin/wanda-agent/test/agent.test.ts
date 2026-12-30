// Against real processes: a fake agent (test/agent.js) and a fake `claude` (test/claude.js) that misbehave on request.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from '@effect/vitest';
import { Context, Effect, Exit, Fiber, Layer, Logger, Option, Schedule, Scope } from 'effect';
import { makeAcpClient } from '../src/acp.ts';
import type { Handlers, Limits } from '../src/acp.ts';
import { Agents } from '../src/agents.ts';
import type { Agent } from '../src/agents.ts';
import { Connections } from '../src/connections.ts';
import { AgentClosed, AgentMissing } from '../src/errors.ts';
import { decodeSavedThread, savedItems } from '../src/items.ts';
import type { Item, Message } from '../src/items.ts';
import { carried } from '../src/preferences.ts';
import { Processes } from '../src/processes.ts';
import type { Launch } from '../src/processes.ts';
import { decodePermission, decodeUpdate, fieldsOf } from '../src/protocol.ts';
import { makeSignIn, signInLink } from '../src/signin.ts';
import type { SignInHost } from '../src/signin.ts';
import { Thread } from '../src/thread.ts';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wanda-agent-'));
afterAll(() => { fs.rmSync(folder, { recursive: true, force: true }); });

const command = (script: string, ...flags: ReadonlyArray<string>): Launch => ({ command: process.execPath, args: [path.join(import.meta.dirname, script), ...flags], env: { ...process.env }, cwd: folder });
/** A process that ended keeps its number until its parent collects it, a moment later: `ps` tells the two apart. */
const alive = (pid: unknown) => /^[^Z\s]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const until = (check: () => boolean) => Effect.sync(check).pipe(Effect.repeat({ until: done => done, schedule: Schedule.spaced('10 millis') }), Effect.timeout('4 seconds'), Effect.orDie);

const logging = (log: Array<string>) => Logger.layer([Logger.make(({ message }) => { log.push([message].flat().join(' ')); })]);

const client = Effect.fnUntraced(function* (flags: ReadonlyArray<string>, handlers: Partial<Handlers> = {}, limits: Limits = { grace: 200 }) {
	const exits: Array<AgentClosed> = [];
	const acp = yield* makeAcpClient(command('agent.js', ...flags), {
		onNotification: () => Effect.void, onRequest: () => Effect.succeed({}), onExit: error => Effect.sync(() => { exits.push(error); }), ...handlers,
	}, limits);
	yield* Effect.addFinalizer(() => acp.dispose());
	return { acp, exits, ask: (method: string, params?: unknown) => acp.request(method, params).pipe(Effect.map(fieldsOf)) };
});

type Choices = Record<string, string | undefined>;
interface Saved { user: Choices; folder: Choices }

/** Connections to a fake agent, for its chats. */
const connect = Effect.fnUntraced(function* (flags: ReadonlyArray<string>) {
	const agents = Layer.succeed(Agents, Agents.of({ detect: () => Effect.succeed([]), locate: () => Effect.fail(new AgentMissing({ message: 'not here' })), launch: () => Effect.succeed(command('agent.js', ...flags)) }));
	const context = yield* Layer.build(Connections.layer({ version: '1' }).pipe(Layer.provide([agents, Processes.layer])));
	const connections = Context.get(context, Connections);
	const saved: Saved = { user: {}, folder: {} };
	const agent: Agent = { id: 'fake', name: 'Fake', plan: '', bin: 'fake' };
	const services = { connections, scope: yield* Effect.scope };
	const thread = Effect.sync(() => new Thread({
		cwd: folder, stopTimeout: 150, trusted: () => true, agent: () => agent, changed: () => { /* nothing draws it */ }, save: () => Effect.void,
		preferences: () => saved, savePreference: (_, id, value, everywhere) => Effect.sync(() => { saved[everywhere ? 'user' : 'folder'][id] = value; }),
	}, { id: 'chat', agentId: 'fake' }, services));
	return { connections, saved, thread };
});
/** The same with a first chat. */
const chat = Effect.fnUntraced(function* (flags: ReadonlyArray<string>) {
	const all = yield* connect(flags);
	return { ...all, thread: yield* all.thread, another: all.thread };
});
const message = (text: string): Message => ({ text, files: [], images: [] });
const textOf = (item: Item | undefined) => (item && 'text' in item ? item.text : undefined);

// Processes

it.layer(Processes.layer, { excludeTestServices: true })('processes', test => {
	test.effect('closing an agent ends it and what it started, though both ignore the signal', () => Effect.gen(function* () {
		const { acp, ask } = yield* client(['stubborn', 'child', 'stray']);
		const { pid, child, stray } = yield* ask('pids');
		expect([pid, child, stray].map(alive)).toEqual([true, true, true]);
		yield* acp.dispose();
		yield* until(() => ![pid, child, stray].some(alive));
	}));

	test.effect('an agent that ends by itself leaves nothing behind', () => Effect.gen(function* () {
		const { acp, ask, exits } = yield* client(['child']);
		const { child } = yield* ask('pids');
		yield* acp.notify('exit');
		yield* until(() => exits.length > 0 && !alive(child));
		expect(exits[0]?.reason).toBe('exit');
	}));

	test.effect('a command that cannot start says so', () => Effect.gen(function* () {
		const acp = yield* makeAcpClient({ ...command('agent.js'), command: path.join(folder, 'missing') }, { onNotification: () => Effect.void, onRequest: () => Effect.void, onExit: () => Effect.void });
		expect(yield* Effect.flip(acp.request('initialize'))).toMatchObject({ _tag: 'AgentClosed', reason: 'spawn' });
	}));

	// Messages

	test.effect('a message without an end stops at the limit', () => Effect.gen(function* () {
		const { exits } = yield* client(['flood'], {}, { grace: 200, maxMessage: 1 << 20 });
		yield* until(() => exits.length > 0);
		expect(exits[0]?.reason).toBe('invalid');
	}));

	test.effect('a long message arrives whole, and lines that are not messages are skipped', () => Effect.gen(function* () {
		const { ask } = yield* client([]);
		const { text } = yield* ask('long', { length: 5 << 20 });
		expect(String(text).length).toBe(5 << 20);
		expect(yield* ask('noise')).toEqual({ fine: true });
	}));

	test.effect('a handler that throws does not end the host', () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const { ask } = yield* client([], { onNotification() { throw new Error('notification'); }, onRequest() { throw new Error('request'); } });
			expect(yield* ask('callback')).toMatchObject({ error: { code: -32603, message: 'request' } });
			expect(log).toEqual([expect.stringContaining('notification')]);
		}).pipe(Effect.provide(logging(log)));
	});
});

it.live('the services do not end before the processes they stop', () => Effect.gen(function* () {
	const scope = yield* Scope.make();
	const processes = yield* Layer.buildWithScope(Processes.layer, scope);
	const { acp, ask } = yield* client(['stubborn']).pipe(Effect.provideContext(processes), Effect.provideService(Scope.Scope, scope));
	const { pid } = yield* ask('pids');
	yield* acp.close(new AgentClosed({ message: 'bye', reason: 'disposed' }));
	yield* Scope.close(scope, Exit.void);
	expect(alive(pid)).toBe(false);
}));

const update = (value: unknown) => Option.isSome(decodeUpdate(fieldsOf({ sessionId: 's', update: value })));
const permission = (value: unknown) => Option.isSome(decodePermission(value));
it('updates and questions of the wrong shape are told apart', () => {
	expect(update({ sessionUpdate: 'tool_call', toolCallId: 't', title: null, locations: [{ path: '/a' }], content: [{ type: 'diff', path: '/a', oldText: null, newText: '' }] })).toBe(true);
	expect(update({ sessionUpdate: 'tool_call', toolCallId: 't', content: [{ type: 'terminal', terminalId: 'x' }, { type: 'content', content: { type: 'image' } }] })).toBe(true);
	expect(update({ sessionUpdate: 'something_new' })).toBe(true);
	expect(update({ sessionUpdate: 'constructor' })).toBe(true);
	expect([
		undefined, 'text', {}, { sessionUpdate: 'tool_call' }, { sessionUpdate: 'tool_call', toolCallId: 't', title: {} }, { sessionUpdate: 'tool_call', toolCallId: 't', locations: [{ path: 1 }] }, { sessionUpdate: 'plan', entries: 'x' },
		{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: {} } }, { sessionUpdate: 'tool_call', toolCallId: 't', content: [{ type: 'diff', path: 1 }] },
	].map(update)).toEqual(Array(9).fill(false));
	expect(permission({ sessionId: 's', toolCall: { toolCallId: 't' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] })).toBe(true);
	expect(permission({ sessionId: 's', toolCall: { toolCallId: 't' }, options: [] })).toBe(false);
	expect(permission({ sessionId: 's', options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] })).toBe(false);
});

// Chats

it.live('closing during the start ends the process too', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['mute']);
	const opened = yield* Effect.forkChild(Effect.flip(thread.ensure));
	yield* until(() => connections.clients.size > 0);
	const pids = [...connections.clients.keys()].map(({ pid }) => pid);
	yield* connections.dispose;
	expect(pids.map(alive)).toEqual([false]);
	expect((yield* Fiber.join(opened)).message).toContain('closed');
}));

it.live('a chat goes on after an update that is not valid', () => {
	const log: Array<string> = [];
	return Effect.gen(function* () {
		const { thread } = yield* chat(['invalid']);
		yield* thread.run(message('hi'));
		expect(thread.items.map(item => [item.k, textOf(item)])).toEqual([['user', 'hi'], ['text', 'hello']]);
		expect(log).toEqual(['Fake: skipped an update that is not valid']);
	}).pipe(Effect.provide(logging(log)));
});

it.live('an agent of another protocol version is not used', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['version2']);
	expect((yield* Effect.flip(thread.ensure)).message).toContain('another version');
	expect([connections.clients.size, thread.progress]).toEqual([0, '']);
}));

it.live('what an agent edits can be undone, and a saved chat keeps it', () => Effect.gen(function* () {
	const file = path.join(folder, 'edited.txt');
	fs.writeFileSync(file, 'one\ntwo\n');
	const { thread } = yield* chat([]);
	yield* thread.run(message(`edit ${file}`));
	expect(fs.readFileSync(file, 'utf8')).toBe('one\nthree\n');
	expect(thread.changeList()).toMatchObject([{ path: file, add: 1, del: 1, created: false, deleted: false }]);
	const saved = decodeSavedThread(JSON.stringify(thread));
	expect(Option.map(saved, ({ items, changes }) => [savedItems({ id: 'chat', items }), changes])).toEqual(Option.some([structuredClone(thread.items), [...thread.changes]]));
	expect(yield* thread.conflicts([file])).toEqual([]);
	yield* thread.undo([file]);
	expect([fs.readFileSync(file, 'utf8'), thread.changes.size]).toEqual(['one\ntwo\n', 0]);
}));

it.live('a question waits for its answer, and Stop takes it back', () => Effect.gen(function* () {
	const { thread } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('ask')));
	yield* until(() => thread.permissions.size > 0);
	expect(thread.items.at(-1)).toMatchObject({ k: 'tool', ask: [{ id: 'yes' }, { id: 'no' }] });
	yield* thread.answer('q', 'no');
	yield* Fiber.join(turn);
	expect(thread.items.slice(1)).toMatchObject([{ k: 'tool', rejected: true }, { k: 'text', text: '{"outcome":"selected","optionId":"no"}' }]);
	const again = yield* Effect.forkChild(thread.run(message('ask')));
	yield* until(() => thread.permissions.size > 0);
	yield* thread.stop;
	yield* Fiber.join(again);
	expect(thread.items.at(-1)).toMatchObject({ k: 'text', text: '{"outcome":"cancelled"}' });
}));

// Stop

it.live('an agent that ignores Stop is closed, and the next message starts it again', () => Effect.gen(function* () {
	const { thread, another } = yield* chat(['deaf']);
	const other = yield* another;
	const turns = yield* Effect.forkChild(Effect.all([thread.run(message('hang')), other.run(message('hang'))], { concurrency: 2 }));
	yield* until(() => thread.prompting && other.prompting);
	yield* thread.stop;
	yield* Fiber.join(turns);
	expect([thread.running, thread.items.at(-1)?.k, other.items.at(-1)?.k]).toEqual([false, 'note', 'error']);
	expect(textOf(other.items.at(-1))).toContain('did not stop when asked');
	yield* thread.run(message('hi'));
	expect(textOf(thread.items.at(-1))).toBe('hello');
}));

it.live.each([['ignored Stop', 'deaf'], ['answered Stop with an error', 'rude']] as const)('a message to send now goes out though the agent %s', ([, flag]) => Effect.gen(function* () {
	const { thread } = yield* chat([flag]);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => thread.prompting);
	yield* thread.send(message('hi'));
	yield* thread.sendQueued(0);
	yield* Fiber.join(turn);
	expect([textOf(thread.items.at(-1)), thread.sendNext, thread.running]).toEqual(['hello', false, false]);
}));

it.live('an agent that listens keeps running', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => thread.prompting);
	yield* thread.stop;
	yield* Fiber.join(turn);
	yield* Effect.sleep('250 millis');
	expect([thread.running, connections.clients.size]).toEqual([false, 1]);
}));

it.live('Stop does not wait for an agent that is still starting', () => Effect.gen(function* () {
	const { thread } = yield* chat(['mute']);
	const turn = yield* Effect.forkChild(thread.run(message('hi')));
	yield* until(() => thread.abandon !== undefined);
	yield* thread.stop;
	yield* Fiber.join(turn);
	expect([thread.running, thread.items.length]).toEqual([false, 1]);
}));

// Choices

it.live('a mode stays in its folder, a model does not, and working without asking stays in its chat', () => Effect.gen(function* () {
	const { thread, another, saved } = yield* chat([]);
	yield* thread.ensure;
	yield* thread.configure('model', 'large');
	yield* thread.configure('mode', 'plan');
	expect(saved).toEqual({ user: { model: 'large' }, folder: { mode: 'plan' } });
	const next = yield* another;
	yield* next.ensure;
	expect(next.options.map(option => option.value)).toEqual(['large', 'plan']);
	yield* next.configure('mode', 'bypassPermissions');
	expect([next.mode?.value, saved.folder['mode']]).toEqual(['bypassPermissions', undefined]);
	const last = yield* another;
	yield* last.ensure;
	expect(last.mode?.value).toBe('default');
}));

it('modes that earlier versions kept for all folders do not carry over', () => {
	const mode = { id: 'mode', category: 'mode', values: [{ value: 'default' }, { value: 'acceptEdits' }, { value: 'full-access' }, { value: 'auto', description: 'Automatically approve tool calls' }] };
	expect(carried({ user: { mode: 'acceptEdits' }, folder: {} }, [mode])).toEqual([]);
	expect(carried({ user: {}, folder: { mode: 'acceptEdits' } }, [mode])).toEqual([['mode', 'acceptEdits']]);
	for (const value of ['full-access', 'auto', 'gone']) {
		expect(carried({ user: {}, folder: { mode: value } }, [mode])).toEqual([]);
	}
});

// Sign-in

let signIns = 0;
const signIn = Effect.fnUntraced(function* (flags: ReadonlyArray<string>, options: Partial<SignInHost> = {}) {
	const phases: Array<string> = [];
	const file = path.join(folder, `signed-in-${signIns++}`);
	const launch = command('claude.js', ...flags);
	const signing = yield* makeSignIn({
		launch: Effect.succeed({ ...launch, env: { ...launch.env, SIGNED_IN: file } }), grace: 200, timeout: 5000,
		check: Effect.sync(() => ({ signedIn: fs.existsSync(file), account: 'Max' })), changed: () => { phases.push(signing.state.phase); }, ...options,
	});
	yield* Effect.addFinalizer(() => signing.cancel);
	// The fake takes its script and flags as arguments, so the ones of the sign-in follow them.
	const start = signing.start([...launch.args, 'auth', 'login', '--claudeai']);
	/** Starts, and goes on when there is a link. */
	const begin = Effect.forkChild(start).pipe(Effect.tap(() => until(() => signing.link !== undefined)));
	return { signing, phases, start, begin };
});

const ends = (flags: ReadonlyArray<string>, options?: Partial<SignInHost>) => signIn(flags, options).pipe(Effect.flatMap(({ start }) => start));

it.layer(Processes.layer, { excludeTestServices: true })('sign-in', test => {
	test.effect('signs in when the browser comes back', () => Effect.gen(function* () {
		const { phases, start } = yield* signIn(['browser']);
		expect(yield* start).toEqual({ phase: 'done', account: 'Max' });
		expect(phases).toEqual(['starting', 'waiting', 'checking', 'done']);
	}));

	test.effect('signs in with a pasted code', () => Effect.gen(function* () {
		const { signing, begin } = yield* signIn([]);
		const running = yield* begin;
		expect(['', 'two words#b', 'a#b\nc', 'x#'.padEnd(5000, 'y'), 'half', 'half#', '#half'].map(code => signing.submit(code))).toEqual(Array(7).fill(false));
		expect(signing.submit(' right-code#state ')).toBe(true);
		expect(yield* Fiber.join(running)).toEqual({ phase: 'done', account: 'Max' });
	}));

	test.effect('says that a code was wrong, and starts again', () => Effect.gen(function* () {
		const { signing, begin } = yield* signIn([]);
		const running = yield* begin;
		signing.submit('wrong#state');
		expect(yield* Fiber.join(running)).toMatchObject({ phase: 'failed', error: expect.stringContaining('code did not work') });
		const again = yield* begin;
		signing.submit('right-code#state');
		expect((yield* Fiber.join(again)).phase).toBe('done');
	}));

	test.effect('asks again when the command says the code is not whole', () => Effect.gen(function* () {
		const { signing, begin } = yield* signIn(['picky']);
		const running = yield* begin;
		signing.submit('odd#state');
		yield* until(() => signing.state.error !== undefined);
		expect([signing.state.phase, signing.link === undefined]).toEqual(['waiting', false]);
		signing.submit('right-code#state');
		expect((yield* Fiber.join(running)).phase).toBe('done');
	}));

	test.effect('cancelling ends the command', () => Effect.gen(function* () {
		const { signing, begin } = yield* signIn(['stubborn']);
		const running = yield* begin;
		const { pid } = signing;
		expect(alive(pid)).toBe(true);
		yield* signing.cancel;
		expect([signing.state.phase, alive(pid)]).toEqual(['idle', false]);
		expect((yield* Fiber.join(running)).phase).toBe('idle');
	}));

	test.effect('a sign-in that takes too long, fails, or leaves the agent signed out is not one', () => Effect.gen(function* () {
		expect(yield* ends(['stubborn'], { timeout: 300 })).toMatchObject({ phase: 'failed', error: expect.stringContaining('too long') });
		expect(yield* ends(['broken'])).toEqual({ phase: 'failed', error: 'Login failed: see' });
		expect(yield* ends(['browser'], { check: Effect.succeed({ signedIn: false }) })).toMatchObject({ phase: 'failed', error: expect.stringContaining('signed out') });
		expect(yield* ends([], { launch: Effect.fail(new AgentMissing({ message: 'Claude Code is not installed.' })) })).toEqual({ phase: 'failed', error: 'Claude Code is not installed.' });
	}));

	test.effect('a link that is not of the maker is not offered', () => Effect.gen(function* () {
		const { signing, start } = yield* signIn(['suspicious'], { timeout: 400 });
		const running = yield* Effect.forkChild(start);
		yield* Effect.sleep('200 millis');
		expect([signing.state.phase, signing.link, signing.submit('right-code#state')]).toEqual(['starting', undefined, false]);
		yield* Fiber.join(running);
	}));
});

it('only a link of the maker is offered', () => {
	const good = 'https://claude.com/cai/oauth/authorize?code=true&state=a';
	expect(signInLink(`visit: \u001b[4m${good}\u001b[0m\n`)).toBe(good);
	expect(signInLink(`visit: ${good}`)).toBeUndefined();
	for (const link of ['http://claude.com/a', 'https://claude.com.evil.test/a', 'https://notclaude.com/a', 'https://claude.ai@evil.test/a', 'https://user:pass@claude.ai/a', 'https://claude.ai:8443/a', String.raw`https://claude.ai\@evil.test/a`, 'https://evil.test/?claude.ai', `https://claude.ai/${'a'.repeat(17_000)}`]) {
		expect(signInLink(`visit: ${link}\n`)).toBeUndefined();
	}
});
