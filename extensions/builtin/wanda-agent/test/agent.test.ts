// Against real processes: a fake agent (test/agent.js) and a fake `claude` (test/claude.js) that misbehave on request.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from '@effect/vitest';
import { Cause, Context, Effect, Exit, Fiber, Layer, Logger, Option, PubSub, Schedule, Scope } from 'effect';
import { makeAcpClient } from '../src/acp.ts';
import type { Handlers, Limits } from '../src/acp.ts';
import { makeAgentSetup } from '../src/agent-setup.ts';
import { Agents, listAgents } from '../src/agents.ts';
import type { Agent, AgentInfo } from '../src/agents.ts';
import { Changes } from '../src/changes.ts';
import { Connections } from '../src/connections.ts';
import { lostSession } from '../src/dialects.ts';
import { AgentClosed, AgentMissing, AgentRefused, EditorError } from '../src/errors.ts';
import { decodeSavedThread, savedItems } from '../src/items.ts';
import type { Item, Message, SavedThread } from '../src/items.ts';
import { installedSkills } from '../src/skill-folders.ts';
import { carried } from '../src/preferences.ts';
import { Processes } from '../src/processes.ts';
import type { Launch } from '../src/processes.ts';
import { decodePermission, decodeUpdate, fieldsOf, requests } from '../src/protocol.ts';
import { AgentSettings } from '../src/settings.ts';
import { makeSignIn, signInLink } from '../src/signin.ts';
import type { SignInHost, SigningAgent } from '../src/signin.ts';
import { Thread } from '../src/thread.ts';
import type { Changed, ThreadHost } from '../src/thread.ts';
import { makeContext } from './vscode.mjs';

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
const connect = Effect.fnUntraced(function* (flags: ReadonlyArray<string>, options: Partial<ThreadHost> = {}, launch: Effect.Effect<Launch> = Effect.succeed(command('agent.js', ...flags))) {
	const agents = Layer.succeed(Agents, Agents.of({ detect: () => Effect.succeed([]), locate: () => Effect.fail(new AgentMissing({ message: 'not here' })), launch: () => launch }));
	const context = yield* Layer.build(Connections.layer({ version: '1' }).pipe(Layer.provide([agents, Processes.layer])));
	const connections = Context.get(context, Connections);
	const saved: Saved = { user: {}, folder: {} };
	const agent: Agent = { id: 'fake', name: 'Fake', plan: '', bin: 'fake' };
	const services = { connections, scope: yield* Effect.scope };
	const open = (chat: Partial<SavedThread> = {}) => Effect.sync(() => new Thread({
		cwd: folder, stopTimeout: 150, trusted: () => true, agent: () => agent, changed: () => { /* nothing draws it */ }, save: () => Effect.void, saveOptions: () => Effect.void,
		preferences: () => saved, savePreference: (_, id, value, everywhere) => Effect.sync(() => { saved[everywhere ? 'user' : 'folder'][id] = value; }), ...options,
	}, { id: 'chat', agentId: 'fake', ...chat }, services));
	return { connections, saved, open };
});
/** The same with a first chat. */
const chat = Effect.fnUntraced(function* (...args: Parameters<typeof connect>) {
	const all = yield* connect(...args);
	return { ...all, thread: yield* all.open(), another: all.open() };
});
const message = (text: string): Message => ({ text, files: [], images: [] });
const textOf = (item: Item | undefined) => (item && 'text' in item ? item.text : undefined);
/** The agent has the message `hang`, and is at it. */
const working = (thread: Thread) => textOf(thread.items.at(-1)) === 'working';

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

it('a reply that lacks something, or has it in a wrong shape, is read for what is left', () => {
	const model = { type: 'select', id: 'model' };
	expect(requests.newSession.read({ sessionId: 7, configOptions: [{ id: 'odd' }, model, null], modes: 'odd' })).toEqual({ sessionId: undefined, offers: { configOptions: [model], modes: undefined } });
	expect(requests.setOption.read({})).toEqual({ configOptions: undefined, modes: undefined });
	expect(requests.prompt.read({ stopReason: null })).toEqual({ stopReason: undefined });
	expect(requests.initialize.read({ protocolVersion: 1, agentCapabilities: null })).toMatchObject({ protocolVersion: 1, capabilities: { resume: false, loadSession: false, close: false } });
});

it.live('closing during the start ends the process too', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['mute']);
	const opened = yield* Effect.forkChild(Effect.flip(thread.ensure));
	yield* until(() => connections.clients().length > 0);
	const pids = connections.clients().map(({ pid }) => pid);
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
	expect([connections.clients().length, thread.progress]).toEqual([0, '']);
}));

it.live('what an agent edits can be undone, and a saved chat keeps it', () => Effect.gen(function* () {
	const file = path.join(folder, 'edited.txt');
	fs.writeFileSync(file, 'one\ntwo\n');
	const { thread } = yield* chat([]);
	yield* thread.run(message(`edit ${file}`));
	expect(fs.readFileSync(file, 'utf8')).toBe('one\nthree\n');
	expect(thread.changes.list(folder)).toMatchObject([{ path: file, add: 1, del: 1, created: false, deleted: false }]);
	const saved = decodeSavedThread(JSON.stringify(thread));
	expect(Option.map(saved, ({ items, changes }) => [savedItems({ id: 'chat', items }), changes])).toEqual(Option.some([structuredClone(thread.items), thread.changes.toJSON()]));
	expect(yield* thread.changes.conflicts([file])).toEqual([]);
	yield* thread.undo([file]);
	expect([fs.readFileSync(file, 'utf8'), thread.changes.paths]).toEqual(['one\ntwo\n', []]);
}));

it.live('a question waits for its answer, and Stop takes it back', () => Effect.gen(function* () {
	const { thread } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('ask')));
	yield* until(() => thread.transcript.questions > 0);
	expect(thread.items.at(-1)).toMatchObject({ k: 'tool', ask: [{ id: 'yes' }, { id: 'no' }] });
	yield* thread.transcript.answer('q', 'no');
	yield* Fiber.join(turn);
	expect(thread.items.slice(1)).toMatchObject([{ k: 'tool', rejected: true }, { k: 'text', text: '{"outcome":"selected","optionId":"no"}' }]);
	const again = yield* Effect.forkChild(thread.run(message('ask')));
	yield* until(() => thread.transcript.questions > 0);
	yield* thread.stop;
	yield* Fiber.join(again);
	expect(thread.items.at(-1)).toMatchObject({ k: 'text', text: '{"outcome":"cancelled"}' });
}));

it.live('a question after the turn is over is not asked', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat([]);
	yield* thread.run(message('ask late'));
	expect(yield* arrived(connections, 'late answer')).toEqual({ outcome: { outcome: 'cancelled' } });
	expect([thread.transcript.questions, thread.items.map(({ k }) => k)]).toEqual([0, ['user']]);
}));

// Stop

it.live('an agent that ignores Stop is closed, and the next message starts it again', () => Effect.gen(function* () {
	const { thread, another } = yield* chat(['deaf']);
	const other = yield* another;
	const turns = yield* Effect.forkChild(Effect.all([thread.run(message('hang')), other.run(message('hang'))], { concurrency: 2 }));
	yield* until(() => working(thread) && working(other));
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
	yield* until(() => working(thread));
	yield* thread.send(message('hi'));
	yield* thread.sendQueued(0);
	yield* Fiber.join(turn);
	expect([textOf(thread.items.at(-1)), thread.queue, thread.running]).toEqual(['hello', [], false]);
}));

it.live('an agent that listens keeps running', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => working(thread));
	yield* thread.stop;
	yield* Fiber.join(turn);
	yield* Effect.sleep('250 millis');
	expect([thread.running, connections.clients().length]).toEqual([false, 1]);
}));

it.live('Stop does not wait for an agent that is still starting', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['mute']);
	const turn = yield* Effect.forkChild(thread.run(message('hi')));
	yield* until(() => connections.clients().length > 0);
	yield* thread.stop;
	yield* Fiber.join(turn);
	expect([thread.running, thread.items.length]).toEqual([false, 1]);
}));

it.live('Stop after asking for the next message keeps it back', () => Effect.gen(function* () {
	const { thread } = yield* chat(['deaf']);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => working(thread));
	yield* thread.send(message('hi'));
	yield* thread.sendQueued(0);
	yield* thread.stop;
	yield* Fiber.join(turn);
	expect([thread.queue.length, thread.running]).toEqual([1, false]);
	thread.unqueue(0);
	expect(thread.queue).toEqual([]);
}));

it.live('restarting the agents during a turn is not an error, and the next message starts them again', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => working(thread));
	yield* connections.restart;
	yield* Fiber.join(turn);
	expect(thread.items.at(-1)).toMatchObject({ k: 'note', text: expect.stringContaining('restarted') });
	yield* thread.run(message('hi'));
	expect(textOf(thread.items.at(-1))).toBe('hello');
}));

it.live('restarting the agents also ends one that is still looked up', () => Effect.gen(function* () {
	let looked = false;
	const { thread, connections } = yield* chat([], {}, Effect.sync(() => { looked = true; }).pipe(Effect.andThen(Effect.never)));
	const turn = yield* Effect.forkChild(thread.run(message('hi')));
	yield* until(() => looked);
	yield* connections.restart;
	yield* Fiber.join(turn);
	expect([thread.running, thread.items.at(-1)?.k]).toEqual([false, 'note']);
}));

it.live('restarting an agent that says hello ends it for all who wait, and the next one starts anew', () => Effect.gen(function* () {
	const { connections } = yield* connect(['ignore:initialize']);
	const get = connections.get({ id: 'fake', name: 'Fake', plan: '', bin: 'fake' }, folder, () => Effect.void);
	const gone = yield* Effect.forkChild(get), waiting = yield* Effect.forkChild(Effect.flip(get));
	yield* until(() => connections.clients().length > 0);
	const pids = connections.clients().map(({ pid }) => pid);
	yield* Fiber.interrupt(gone);
	expect(pids.map(alive)).toEqual([true]);
	yield* connections.restart;
	expect([pids.map(alive), connections.clients(), yield* Fiber.join(waiting)]).toMatchObject([[false], [], { reason: 'restarted' }]);
	const next = yield* Effect.forkChild(get);
	yield* until(() => connections.clients().length > 0);
	expect(connections.clients()[0]?.pid).not.toBe(pids[0]);
	yield* Fiber.interrupt(next);
}));

// Sessions

/** What the agent got with a method, once it did. */
const arrived = (connections: Context.Service.Shape<typeof Connections>, method: string) => Effect.suspend(() => connections.clients()[0]?.request('arrived', { method }) ?? Effect.die('no agent'));

it.live.each([['claude', '/tidy this'], ['codex', '$tidy this']] as const)('the first message names a skill the way %s wants it, though its list comes after the session', ([list, sent]) => Effect.gen(function* () {
	const { connections, thread } = yield* chat([`lists:${list}`]);
	yield* thread.run(message('/$tidy this'));
	expect(yield* arrived(connections, 'session/prompt')).toMatchObject({ prompt: [{ type: 'text', text: sent }] });
	expect(textOf(thread.items[0])).toBe('/$tidy this');
}));

it.live('installed skills are those with a SKILL.md, here and for the user', () => Effect.gen(function* () {
	const home = path.join(folder, 'home'), cwd = path.join(folder, 'work');
	for (const name of [path.join(home, '.claude/skills/one'), path.join(cwd, '.agents/skills/two'), path.join(cwd, '.codex/skills/one')]) {
		fs.mkdirSync(name, { recursive: true });
		fs.writeFileSync(path.join(name, 'SKILL.md'), '');
	}
	fs.mkdirSync(path.join(home, '.claude/skills/notes'));
	expect(yield* installedSkills(cwd, home)).toEqual(['one', 'two']);
	expect(yield* installedSkills(undefined, path.join(folder, 'nobody'))).toEqual([]);
}));

/** Lets an agent that is `held` open its sessions. */
const release = (connections: Context.Service.Shape<typeof Connections>) => Effect.suspend(() => connections.clients()[0]?.notify('release') ?? Effect.void);

it.live('closing a chat closes its session, also one that is still opening', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['held']);
	const opening = yield* Effect.forkChild(Effect.exit(thread.ensure));
	yield* until(() => connections.clients().length > 0);
	yield* arrived(connections, 'session/new');
	yield* thread.close;
	expect(Exit.isFailure(yield* Fiber.join(opening))).toBe(true);
	yield* release(connections);
	expect(yield* arrived(connections, 'session/close')).toEqual({ sessionId: 's0' });
	expect(connections.clients()).toHaveLength(1);
}));

it.live('a chat that closes or loses its agent while its saved choices are taken over leaves that session', () => Effect.gen(function* () {
	const { connections, open, saved } = yield* connect(['ignore:session/set_config_option'], { startTimeout: 500 });
	saved.user['model'] = 'large';
	const begin = Effect.fnUntraced(function* (thread: Thread) {
		const opening = yield* Effect.forkChild(Effect.exit(thread.ensure));
		yield* until(() => connections.clients().length === 1);
		const [acp] = connections.clients();
		yield* acp?.request('arrived', { method: 'session/set_config_option' }) ?? Effect.void;
		return { opening, acp };
	});
	const closed = yield* open(), { acp } = yield* begin(closed);
	yield* closed.close;
	expect(yield* acp?.request('arrived', { method: 'session/close' }) ?? Effect.void).toEqual({ sessionId: 's0' });
	yield* connections.restart;
	const lost = yield* open(), { opening } = yield* begin(lost);
	yield* connections.restart;
	yield* Fiber.join(opening);
	yield* lost.run(message('hi'));
	expect(textOf(lost.items.at(-1))).toBe('hello');
}));

it.live('an agent that never opens a session fails the turn, and the next message asks again', () => Effect.gen(function* () {
	const { thread } = yield* chat(['ignore:session/new'], { startTimeout: 150 });
	yield* thread.run(message('hi'));
	expect(thread.items.at(-1)).toMatchObject({ k: 'error', text: expect.stringContaining('did not answer in time') });
	yield* thread.run(message('hi'));
	expect(textOf(thread.items.at(-1))).toBe('hello');
}));

it.live('a session that opens too late is closed', () => Effect.gen(function* () {
	const { thread, connections } = yield* chat(['held'], { startTimeout: 150 });
	expect((yield* Effect.flip(thread.ensure)).message).toContain('did not answer in time');
	yield* release(connections);
	expect(yield* arrived(connections, 'session/close')).toEqual({ sessionId: 's0' });
}));

it.live.each(['usual', 'older'])('what an agent says right after it opened a session is newer than its reply (%s)', flag => Effect.gen(function* () {
	const { thread } = yield* chat(['eager', flag]);
	yield* thread.ensure;
	yield* until(() => thread.mode?.value === 'plan');
}));

const refused = (message: string, code = -32603) => lostSession(new AgentRefused({ message, code }));

it('only an agent that no longer has a session makes a chat start anew', () => {
	expect(['No such session', 'Session not found', 'No conversation found with session ID: a', 'Invalid session identifier "a"', 'no rollout found for thread id a', 'Session a does not exist'].filter(text => !refused(text))).toEqual([]);
	expect([-32002, -32601, -32602].filter(code => !refused('Refused', code))).toEqual([]);
	expect(['Overloaded', 'Internal error', 'Session could not be loaded: rate limit', 'No session slots are free right now'].filter(text => refused(text))).toEqual([]);
	expect(refused('Sign in, no session found', -32000)).toBe(false);
});

it.live('a turn that fails is logged, and one that was ended is not', () => {
	const log: Array<string> = [];
	return Effect.gen(function* () {
		const { thread, connections } = yield* chat(['ignore:session/new'], { startTimeout: 150 });
		yield* thread.run(message('hi'));
		expect(log).toEqual([expect.stringContaining('Fake: a turn failed:')]);
		const turn = yield* Effect.forkChild(thread.run(message('hang')));
		yield* until(() => working(thread));
		yield* connections.restart;
		yield* Fiber.join(turn);
		expect(log.filter(line => line.includes('a turn failed'))).toHaveLength(1);
	}).pipe(Effect.provide(logging(log)));
});

it.live('a chat keeps its session when reopening it fails for now, and starts anew when the agent lost it', () => Effect.gen(function* () {
	const saved: Partial<SavedThread> = { sessionId: 'old', items: [{ k: 'user', text: 'before', files: [], images: [] }] };
	const later = yield* (yield* connect(['ignore:session/resume'], { startTimeout: 150 })).open(saved);
	yield* later.run(message('hi'));
	expect([later.sessionId, later.items.at(-1)?.k]).toEqual(['old', 'error']);
	yield* later.run(message('hi'));
	expect([later.sessionId, textOf(later.items.at(-1)), later.items.some(({ k }) => k === 'note')]).toEqual(['old', 'hello', false]);
	const busy = yield* (yield* connect(['busy'])).open(saved);
	yield* busy.run(message('hi'));
	expect([busy.sessionId, busy.items.at(-1)]).toMatchObject(['old', { k: 'error', text: 'Overloaded' }]);
	yield* busy.run(message('hi'));
	expect([busy.sessionId, textOf(busy.items.at(-1))]).toEqual(['old', 'hello']);
	const lost = yield* (yield* connect(['forgetful'])).open(saved);
	yield* lost.run(message('hi'));
	expect([lost.sessionId, lost.items.slice(-2).map(({ k }) => k), textOf(lost.items.at(-2))]).toEqual(['s0', ['note', 'text'], expect.stringContaining('could not reopen this chat')]);
}));

it.live('a session keeps what arrives before its chat, and nothing after its chat left', () => Effect.gen(function* () {
	const { connections } = yield* connect([]);
	const connection = yield* connections.get({ id: 'fake', name: 'Fake', plan: '', bin: 'fake' }, folder, () => Effect.void);
	const heard: Array<string> = [];
	const session = { onUpdate: ({ sessionUpdate }: { readonly sessionUpdate: string }) => Effect.sync(() => { heard.push(sessionUpdate); }), onPermission: () => Effect.die('no question'), onDisconnect: () => { /* nothing to do */ } };
	const speak = connection.client.request('session/prompt', { sessionId: 'x', prompt: [{ text: 'hi' }] });
	yield* speak;
	yield* connection.attach('x', session);
	expect(heard).toEqual(['agent_message_chunk']);
	connection.detach('x');
	yield* speak;
	yield* connection.attach('x', session);
	expect(heard).toHaveLength(1);
	yield* speak;
	expect(heard).toHaveLength(2);
}));

// Edits

it.live('undo gives back the text from before the edit, not from before a step that failed', () => Effect.gen(function* () {
	const file = path.join(folder, 'by-hand.txt');
	fs.writeFileSync(file, 'one\ntwo\n');
	const { thread } = yield* chat([]);
	const turn = yield* Effect.forkChild(thread.run(message('hang')));
	yield* until(() => working(thread));
	const step = (toolCallId: string) => thread.onUpdate({ sessionUpdate: 'tool_call', toolCallId, kind: 'edit', status: 'pending', locations: [{ path: file }] }).pipe(Effect.andThen(Effect.sleep('50 millis')));
	yield* step('1');
	yield* thread.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'failed' });
	fs.writeFileSync(file, 'one\ntwo\nby hand\n');
	yield* step('2');
	fs.writeFileSync(file, 'one\nthree\nby hand\n');
	yield* thread.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: '2', status: 'completed', content: [{ type: 'diff', path: file, oldText: 'two', newText: 'three' }] });
	yield* thread.stop;
	yield* Fiber.join(turn);
	expect(yield* thread.changes.conflicts([file])).toEqual([]);
	yield* thread.undo([file]);
	expect(fs.readFileSync(file, 'utf8')).toBe('one\ntwo\nby hand\n');
}));

it.effect('an undo that fails halfway keeps only what it did not put back', () => Effect.gen(function* () {
	const good = path.join(folder, 'good.txt'), blocked = path.join(folder, 'blocker', 'bad.txt');
	fs.writeFileSync(good, 'after');
	fs.writeFileSync(path.dirname(blocked), 'not a folder');
	let told = 0;
	const changes = new Changes([good, blocked].map(name => [name, { before: 'before', after: 'after' }]), yield* Effect.scope, () => { told++; });
	expect((yield* Effect.flip(changes.undo([good, blocked])))._tag).toBe('FileError');
	expect([fs.readFileSync(good, 'utf8'), changes.paths, told]).toEqual(['before', [blocked], 1]);
}));

// Choices

it.live('session modes of older agents are a choice like any other', () => Effect.gen(function* () {
	const { thread, another, saved } = yield* chat(['older']);
	yield* thread.ensure;
	yield* thread.configure('model', 'large');
	yield* thread.configure('$mode', 'plan');
	expect([thread.mode?.value, saved]).toEqual(['plan', { user: { model: 'large' }, folder: { $mode: 'plan' } }]);
	const next = yield* another;
	yield* next.ensure;
	expect(next.options.map(option => option.value)).toEqual(['large', 'plan']);
}));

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

it.live('a choice made before the agent runs is taken over', () => Effect.gen(function* () {
	const thread = yield* (yield* connect([])).open({ sessionId: 'old', items: [{ k: 'user', text: 'before', files: [], images: [] }] });
	yield* thread.configure('model', 'large');
	expect(thread.options.map(option => option.value)).toEqual(['large', 'default']);
}));

it.live('a choice that the agent refuses is taken back on the page', () => Effect.gen(function* () {
	const told: Array<Changed> = [];
	const { thread } = yield* chat(['strict'], { changed: (_, what) => { told.push(what); } });
	yield* thread.ensure;
	told.length = 0;
	expect((yield* Effect.flip(thread.configure('model', 'large'))).message).toBe('Not on your plan');
	expect([told, thread.options[0]?.value]).toEqual([['state'], 'small']);
}));

it('modes that earlier versions kept for all folders do not carry over', () => {
	const mode = { id: 'mode', category: 'mode', values: [{ value: 'default', name: 'Default' }, { value: 'acceptEdits', name: 'Accept Edits' }, { value: 'full-access', name: 'Full Access' }, { value: 'auto', name: 'Auto', description: 'Automatically approve tool calls' }] };
	expect(carried({ user: { mode: 'acceptEdits' }, folder: {} }, [mode])).toEqual([]);
	expect(carried({ user: {}, folder: { mode: 'acceptEdits' } }, [mode])).toEqual([['mode', 'acceptEdits']]);
	for (const value of ['full-access', 'auto', 'gone']) {
		expect(carried({ user: {}, folder: { mode: value } }, [mode])).toEqual([]);
	}
});

// Agents

it.live('an agent that breaks when asked is neither signed out nor too old', () => Effect.gen(function* () {
	const bin = path.join(folder, 'crashes');
	fs.writeFileSync(bin, '#!/bin/sh\necho "Error: config.toml: permission denied" >&2\nexit 1\n', { mode: 0o755 });
	const context = yield* Layer.build(Agents.layer({ storage: folder, extensionDir: folder }));
	const found = yield* Context.get(context, Agents).detect(listAgents({}).filter(({ id }) => id === 'codex' || id === 'gemini').map(agent => ({ ...agent, bin })));
	expect(found.map(({ id, installed, signedIn, outdated }) => [id, installed, signedIn, outdated])).toEqual([['codex', true, undefined, undefined], ['gemini', true, undefined, undefined]]);
}));

it('the log can print anything that was thrown', () => {
	for (const cause of [new Error('why'), 'text', undefined, { odd: true }]) {
		expect(Cause.pretty(Cause.fail(new EditorError({ message: 'turned down', cause })))).toContain('turned down');
	}
});

// Sign-in

const hosts = ['claude.ai', 'claude.com', 'anthropic.com'];
let signIns = 0;
interface Fake extends Partial<SignInHost> { readonly signedIn?: boolean; readonly missing?: boolean }
const signIn = Effect.fnUntraced(function* (flags: ReadonlyArray<string>, { signedIn, missing, ...options }: Fake = {}) {
	const phases: Array<string> = [];
	const file = path.join(folder, `signed-in-${signIns++}`);
	const { command: node, args, env } = command('claude.js', ...flags);
	const agent: SigningAgent = { id: 'fake', name: 'Fake', plan: '', bin: 'fake', signIn: { hosts, others: '', ways: [{ id: 'usual', name: 'Usual', args: [...args, 'auth', 'login'] }] } };
	const signing = yield* makeSignIn({ grace: 200, timeout: 5000, changed: ({ phase }) => { phases.push(phase); }, done: Effect.void, ...options }).pipe(Effect.provideService(Agents, Agents.of({
		launch: () => Effect.die('not a chat'),
		locate: () => missing ? Effect.fail(new AgentMissing({ message: 'Fake is not installed.' })) : Effect.succeed({ command: node, env: { ...env, SIGNED_IN: file } }),
		detect: () => Effect.sync((): ReadonlyArray<AgentInfo> => [{ id: 'fake', name: 'Fake', plan: '', signIn: true, installed: true, signedIn: signedIn ?? fs.existsSync(file), account: 'Max' }]),
	})));
	yield* Effect.addFinalizer(() => signing.cancel);
	const start = signing.start(agent);
	/** Starts, and goes on when there is a link. */
	const begin = Effect.forkChild(start).pipe(Effect.tap(() => until(() => signing.link !== undefined)));
	return { signing, phases, start, begin };
});

const ends = (...args: Parameters<typeof signIn>) => signIn(...args).pipe(Effect.flatMap(({ start }) => start));

it.layer(Processes.layer, { excludeTestServices: true })('sign-in', test => {
	test.effect('signs in when the browser comes back', () => Effect.gen(function* () {
		const { phases, start } = yield* signIn(['browser']);
		expect(yield* start).toMatchObject({ phase: 'done', account: 'Max', agent: { id: 'fake', terminal: false } });
		expect(phases).toEqual(['starting', 'waiting', 'checking', 'done']);
	}));

	test.effect('what follows a sign-in happens once, before all who wait for it go on', () => Effect.gen(function* () {
		const followed: Array<string> = [];
		const { signing, begin, start } = yield* signIn([], { done: Effect.sleep('50 millis').pipe(Effect.andThen(Effect.sync(() => { followed.push('refresh'); }))) });
		const first = yield* begin, second = yield* Effect.forkChild(start);
		signing.submit('right-code#state');
		for (const running of [first, second]) {
			expect([(yield* Fiber.join(running)).phase, followed]).toEqual(['done', ['refresh']]);
		}
	}));

	test.effect('signs in with a pasted code', () => Effect.gen(function* () {
		const { signing, begin } = yield* signIn([]);
		const running = yield* begin;
		expect(['', 'two words#b', 'a#b\nc', 'x#'.padEnd(5000, 'y'), 'half', 'half#', '#half'].map(code => signing.submit(code))).toEqual(Array(7).fill(false));
		expect(signing.submit(' right-code#state ')).toBe(true);
		expect(yield* Fiber.join(running)).toMatchObject({ phase: 'done', account: 'Max', agent: { id: 'fake', terminal: false } });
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
		yield* until(() => signing.state.phase === 'waiting' && signing.state.error !== undefined);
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
		expect(yield* ends(['broken'])).toMatchObject({ phase: 'failed', error: 'Login failed: see' });
		expect(yield* ends(['browser'], { signedIn: false })).toMatchObject({ phase: 'failed', error: expect.stringContaining('signed out') });
		expect(yield* ends([], { missing: true })).toMatchObject({ phase: 'failed', error: 'Fake is not installed.' });
	}));

	test.effect('a link that is not of the maker is not offered', () => Effect.gen(function* () {
		const { signing, start } = yield* signIn(['suspicious'], { timeout: 400 });
		const running = yield* Effect.forkChild(start);
		yield* Effect.sleep('200 millis');
		expect([signing.state.phase, signing.link, signing.submit('right-code#state')]).toEqual(['starting', undefined, false]);
		yield* Fiber.join(running);
	}));
});

it.live('the chats hear of a sign-in before the page, and neither waits for the look at all agents', () => Effect.gen(function* () {
	const { command: node, args: [script], env } = command('claude.js'), bin = path.join(folder, 'claude');
	fs.writeFileSync(bin, `#!/bin/sh\nexec '${node}' '${script}' browser\n`, { mode: 0o755 });
	const claude: AgentInfo = { id: 'claude', name: 'Claude Code', plan: '', signIn: true, installed: true, signedIn: true };
	const setup = yield* makeAgentSetup(new AgentSettings(makeContext(folder, folder))).pipe(Effect.provideService(Agents, Agents.of({
		launch: () => Effect.die('not a chat'),
		locate: () => Effect.succeed({ command: bin, env: { ...env, SIGNED_IN: path.join(folder, 'signed-in-setup') } }),
		detect: wanted => wanted.length === 1 ? Effect.succeed([claude]) : Effect.never,
	})));
	const events = yield* setup.events, heard: Array<string> = [];
	yield* Effect.forkScoped(setup.signInTo('claude'));
	yield* PubSub.take(events).pipe(
		Effect.tap(event => Effect.sync(() => { heard.push(event._tag === 'SignInChanged' ? event.signIn.phase : event._tag); })),
		Effect.repeat({ until: event => event._tag === 'SignInChanged' && event.signIn.phase === 'done' }),
		Effect.timeout('4 seconds'));
	expect(heard).toEqual(['starting', 'waiting', 'checking', 'SignedIn', 'done']);
}).pipe(Effect.provide(Processes.layer)));

it.live('a sign-in that cannot start says so, in the log too', () => {
	const log: Array<string> = [];
	return ends([], { missing: true }).pipe(
		Effect.tap(state => Effect.sync(() => { expect([state, log]).toMatchObject([{ phase: 'failed', error: 'Fake is not installed.' }, [expect.stringContaining('A sign-in failed:')]]); })),
		Effect.provide([Processes.layer, logging(log)]));
});

it('only a link of the maker is offered', () => {
	const good = 'https://claude.com/cai/oauth/authorize?code=true&state=a';
	expect(signInLink(`visit: \u001b[4m${good}\u001b[0m\n`, hosts)).toBe(good);
	expect(signInLink(`visit: ${good}`, hosts)).toBeUndefined();
	for (const link of ['http://claude.com/a', 'https://claude.com.evil.test/a', 'https://notclaude.com/a', 'https://claude.ai@evil.test/a', 'https://user:pass@claude.ai/a', 'https://claude.ai:8443/a', String.raw`https://claude.ai\@evil.test/a`, 'https://evil.test/?claude.ai', `https://claude.ai/${'a'.repeat(17_000)}`]) {
		expect(signInLink(`visit: ${link}\n`, hosts)).toBeUndefined();
	}
});
