// What an agent says of its steps, as the panel draws it.
import { expect, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';
import { providerErrorIn, stepOf } from '../src/dialects.ts';
import { pickersOf } from '../src/pickers.ts';
import { offersOf } from '../src/protocol.ts';
import type { ToolCall } from '../src/protocol.ts';
import { Transcript } from '../src/transcript.ts';

const make = () => {
	const changed: Array<number | 'state'> = [];
	const transcript = new Transcript({ id: 'chat' }, what => { changed.push(what); });
	const say = (call: ToolCall, started = false) => transcript.step(stepOf(call, '/work'), started);
	return { transcript, changed, say };
};
const text = (value: string) => ({ type: 'content', content: { type: 'text', text: value } }) as const;
const commandOf = (rawInput: unknown) => stepOf({ toolCallId: 'a', rawInput }, '/work').command;
const originalOf = (toolResponse: object) => stepOf({ toolCallId: 'a', _meta: { claudeCode: { toolResponse } } }, '/work').original;

it('a command reads as the user would type it', () => {
	expect([
		commandOf({ command: `/bin/zsh -lc 'echo '\\''hi'\\'''` }), commandOf({ command: String.raw`bash -c "echo \"hi\""` }), commandOf({ cmd: ['bash', '-lc', 'npm test'] }), commandOf({ command: ['git', 'status'] }), commandOf({ command: 'ls' }), commandOf('ls'),
	]).toEqual([`echo 'hi'`, 'echo "hi"', 'npm test', 'git status', 'ls', undefined]);
});

it('a choice without a name goes by its value', () => {
	expect(pickersOf(offersOf({ configOptions: [{ type: 'select', id: 'model', category: 'model', options: [{ value: 'large' }, { value: 'small', name: 'Small' }] }] }), [])[0]?.values.map(({ name }) => name)).toEqual(['large', 'Small']);
});

it('a step takes over what is new and keeps the rest', () => {
	const { transcript, changed, say } = make();
	say({ toolCallId: 'a', kind: 'execute', title: 'Run', status: 'pending', rawInput: { command: 'ls', description: 'List' } }, true);
	say({ toolCallId: 'a', status: 'in_progress', content: [text('```console\none\n```')] });
	say({ toolCallId: 'a', status: 'completed', rawOutput: 'raw' });
	expect(transcript.items).toMatchObject([{ kind: 'execute', title: 'Run', status: 'completed', command: 'ls', about: 'List', output: 'one' }]);
	expect(changed).toEqual([0, 0, 0]);
	say({ toolCallId: 'b', rawOutput: 'raw' }, true);
	say({ toolCallId: 'b', kind: 'other', content: [{ type: 'diff', path: 'a.txt', oldText: 'x', newText: 'y' }] });
	expect(transcript.items[1]).toMatchObject({ kind: 'edit', output: 'raw', diffs: [{ path: '/work/a.txt', add: 1, del: 1 }] });
});

it('the steps of a subagent show as its latest, except its edits', () => {
	const { transcript, say } = make(), _meta = { claudeCode: { parentToolUseId: 'task' } };
	say({ toolCallId: 'task', title: 'Task' }, true);
	expect(say({ toolCallId: 'a', title: 'Read', _meta }, true)).toBeUndefined();
	say({ toolCallId: 'a', title: 'Read a.txt', _meta });
	expect(say({ toolCallId: 'b', title: 'Edit', content: [{ type: 'diff', path: '/b', newText: 'y' }], _meta }, true)).toMatchObject({ id: 'b', kind: 'edit' });
	expect(transcript.items).toMatchObject([{ id: 'task', steps: 2, step: 'Edit' }, { id: 'b' }]);
});

it('Claude Code tells what a file was before', () => {
	expect([originalOf({ filePath: 'a', originalFile: null }), originalOf({ filePath: 'file:///b', originalFile: 'x' }), originalOf({ filePath: 'c' })]).toEqual([{ path: '/work/a', text: null }, { path: '/b', text: 'x' }, undefined]);
});

it('the error of a provider comes out of the reply', () => {
	const json = JSON.stringify({ type: 'error', error: { message: 'No credit' } });
	expect([providerErrorIn(`Hello\n${json}`), providerErrorIn('{"type":"error"}'), providerErrorIn('Hello')]).toEqual([{ message: 'No credit', rest: 'Hello' }, undefined, undefined]);
	const { transcript } = make();
	transcript.append('text', { content: { type: 'text', text: json } });
	expect([transcript.takeProviderError(), transcript.items]).toMatchObject(['No credit', [{ k: 'text', text: '' }]]);
});

it('a list of to-dos is replaced within a turn, and a thought ends when something follows', () => {
	const { transcript } = make(), user = { k: 'user', text: 'hi', files: [], images: [] } as const;
	transcript.push(user);
	transcript.append('thought', { content: { type: 'text', text: 'hm' } });
	transcript.plan([{ content: 'a', status: 'pending' }]);
	transcript.plan([{ content: 'b', status: 'pending' }]);
	transcript.push(user);
	transcript.plan([{ content: 'c', status: 'pending' }]);
	expect(transcript.items).toMatchObject([user, { k: 'thought', end: expect.any(Number) }, { entries: [{ content: 'b' }] }, user, { entries: [{ content: 'c' }] }]);
});

it.effect('a second question about a step takes the place of the first', () => Effect.gen(function* () {
	const { transcript, say } = make(), options = [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] as const;
	say({ toolCallId: 'a' }, true);
	const first = yield* Effect.forkChild(transcript.ask('a', options), { startImmediately: true }), second = yield* Effect.forkChild(transcript.ask('a', options), { startImmediately: true });
	expect([yield* Fiber.join(first), transcript.questions]).toEqual([{ outcome: 'cancelled' }, 1]);
	yield* transcript.answer('a', 'yes');
	expect([yield* Fiber.join(second), transcript.questions, transcript.items]).toMatchObject([{ outcome: 'selected', optionId: 'yes' }, 0, [{ id: 'a' }]]);
	expect(transcript.items[0]).not.toHaveProperty('ask');
}));
