import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from '@effect/vitest';
import { Effect, PubSub, Schedule } from 'effect';
import { makeAgentSetup } from '../src/agent-setup.ts';
import { Agents } from '../src/agents.ts';
import { Processes } from '../src/processes.ts';
import { AgentSettings } from '../src/settings.ts';
import { isNewer, makeLatest, sourceOf, versionIn } from '../src/updates.ts';
import { makeContext, settings, window } from './vscode.mjs';

const codex = { install: 'npm install -g @openai/codex', updates: { package: '@openai/codex', command: 'codex update' } };
const gemini = { install: 'npm install -g @google/gemini-cli@latest', updates: { package: '@google/gemini-cli' } };
const replies = (reply: unknown, status = 200) => {
	const fetched = vi.fn(async (_: string) => Response.json(reply, { status }));
	vi.stubGlobal('fetch', fetched);
	return fetched;
};

let folder = '';
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wanda-updates-')); });
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	delete settings['wanda.checkAgentUpdates'];
	fs.rmSync(folder, { recursive: true, force: true });
});

it('versions compare by their numbers', () => {
	expect(['codex-cli 0.152.1', '2.1.296 (Claude Code)', 'no version'].map(versionIn)).toEqual(['0.152.1', '2.1.296', undefined]);
	expect([isNewer('0.180.0', '0.99.9'), isNewer('1.0.0', '0.180.0'), isNewer('0.152.1', '0.152.1'), isNewer('0.99.9', '0.180.0')]).toEqual([true, true, false, false]);
});

it('an agent is updated by what installed it', () => {
	expect(sourceOf(codex, '/home/me/.codex/releases/0.152.1/codex')).toMatchObject({ url: 'https://registry.npmjs.org/@openai/codex/latest', command: 'codex update' });
	expect(sourceOf(gemini, '/usr/local/lib/node_modules/@google/gemini-cli/index.js')?.command).toBe(gemini.install);
	expect(sourceOf(gemini, '/opt/homebrew/Cellar/gemini-cli/0.26.0/bin/gemini')).toMatchObject({ url: 'https://formulae.brew.sh/api/formula/gemini-cli.json', command: 'brew upgrade gemini-cli' });
	expect(sourceOf(codex, '/opt/homebrew/Caskroom/claude-code@latest/2.1.296/claude')).toMatchObject({ url: 'https://formulae.brew.sh/api/cask/claude-code@latest.json', command: 'brew upgrade --cask claude-code@latest' });
	expect(sourceOf({ install: 'install it' }, '/usr/bin/other')).toBeUndefined();
});

it.live('the latest version is asked for once, and no answer is not an error', () => Effect.gen(function* () {
	const npm = sourceOf(codex, '/bin/codex'), brew = sourceOf(gemini, '/opt/homebrew/Cellar/gemini-cli/1/bin/gemini');
	if (!npm || !brew) { throw new Error('no source'); }
	const latest = makeLatest();
	replies({ error: 'down' }, 500);
	expect(yield* latest(npm)).toBeUndefined();
	vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
	expect(yield* latest(npm)).toBeUndefined();
	const fetched = replies({ version: '0.180.0', versions: { stable: '0.74.0' } });
	expect([yield* latest(npm), yield* latest(npm), yield* latest(brew)]).toEqual(['0.180.0', '0.180.0', '0.74.0']);
	expect(fetched).toHaveBeenCalledTimes(2);
}));

/** A `codex` that prints the version in a file, and the setup that looks at it. */
const withCodex = Effect.gen(function* () {
	const bin = path.join(folder, 'codex'), version = path.join(folder, 'version');
	fs.writeFileSync(bin, `#!/bin/sh\necho "codex-cli $(cat '${version}')"\n`, { mode: 0o755 });
	const install = (number: string) => { fs.writeFileSync(version, number); };
	install('0.152.1');
	const ended: Array<() => void> = [];
	vi.spyOn(window, 'onDidEndTerminalShellExecution').mockImplementation((...listeners: ReadonlyArray<() => void>) => { ended.push(...listeners); return { dispose() { /* nothing to end */ } }; });
	const setup = yield* makeAgentSetup(new AgentSettings(makeContext(folder, folder))).pipe(Effect.provideService(Agents, Agents.of({
		launch: () => Effect.die('not a chat'),
		locate: () => Effect.succeed({ command: bin, env: { ...process.env } }),
		detect: () => Effect.succeed([{ id: 'codex', name: 'Codex', plan: '', signIn: false, installed: true }]),
	})));
	return { setup, install, commandEnds: () => { for (const each of ended) { each(); } } };
});

it.live('an old agent has an update, and its new version is told once it is there', () => Effect.gen(function* () {
	replies({ version: '0.180.0' });
	const { setup, install, commandEnds } = yield* withCodex;
	const events = yield* setup.events;
	yield* setup.refresh;
	yield* Effect.sync(() => setup.updateOf('codex')).pipe(Effect.repeat({ until: update => update !== undefined, schedule: Schedule.spaced('10 millis') }), Effect.timeout('4 seconds'));
	expect(setup.updateOf('codex')).toEqual({ from: '0.152.1', to: '0.180.0', command: 'codex update' });
	install('0.180.0');
	commandEnds();
	const event = yield* PubSub.take(events).pipe(Effect.repeat({ until: ({ _tag }) => _tag === 'Updated' }), Effect.timeout('4 seconds'));
	expect(event).toMatchObject({ id: 'codex' });
	expect(setup.updateOf('codex')).toBeUndefined();
}).pipe(Effect.provide(Processes.layer)));

it.live('nobody is asked when the setting is off', () => Effect.gen(function* () {
	settings['wanda.checkAgentUpdates'] = false;
	const fetched = replies({ version: '0.180.0' });
	const { setup } = yield* withCodex;
	const events = yield* setup.events;
	yield* setup.refresh;
	// Once for the agents, once for their updates.
	yield* PubSub.take(events);
	yield* PubSub.take(events).pipe(Effect.timeout('4 seconds'));
	expect([fetched.mock.calls, setup.updateOf('codex')]).toEqual([[], undefined]);
}).pipe(Effect.provide(Processes.layer)));
