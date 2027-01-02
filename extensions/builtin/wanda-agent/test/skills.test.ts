import { expect, it } from '@effect/vitest';
import { callsIn, commandGroups, commandOf, mayCall, signFor, splitCalls, translated } from '../src/skills.ts';

const claude = [{ name: 'compact', description: 'Clear the history' }, { name: 'review', description: 'Reviews a change (user)' }, { name: 'pr', description: 'Opens a pull request (project)' }, { name: 'docs', description: 'Writes (claude.ai sync)' }].map(commandOf);
const codex = [{ name: 'review', description: 'Reviews changes' }, { name: 'plan' }, { name: '$review', description: 'Reviews a change' }, { name: '$documents:documents' }].map(commandOf);
const names = (text: string, commands = claude, installed: ReadonlyArray<string> = []) => callsIn(text, commands, installed).map(({ name }) => name);
const listed = (...args: Parameters<typeof commandGroups>) => commandGroups(...args).map(({ name, commands }) => [name, ...commands.map(command => command.name)]);

it('skills are told from commands the way each agent lists them', () => {
	expect(claude).toMatchObject([
		{ name: 'compact', skill: false, call: '/compact' }, { name: 'review', skill: true, source: 'Personal', description: 'Reviews a change' },
		{ name: 'pr', skill: true, source: 'Project' }, { name: 'docs', skill: true, description: 'Writes' },
	]);
	expect(codex.at(-1)).toEqual({ name: 'documents:documents', description: '', call: '$documents:documents', skill: true });
	// A description that is cut short keeps where the skill is from.
	expect(commandOf({ name: 'long', description: `${'a'.repeat(500)} (user)` })).toMatchObject({ skill: true, description: 'a'.repeat(200) });
});

it('each agent gets a skill in its own way, whichever way it was written', () => {
	for (const text of ['/review this', '/$review this', '$review this']) { expect(translated(text, claude)).toBe('/review this'); }
	expect(translated('/$review this', codex)).toBe('$review this');
	expect(translated('/documents:documents', codex)).toBe('$documents:documents');
	expect(translated('first /$review, then\n$documents:documents.', codex)).toBe('first $review, then\n$documents:documents.');
});

it('a command that shares its name with a skill stays the command', () => {
	expect(translated('/review', codex)).toBe('/review');
	expect(codex.flatMap(command => command.name === 'review' ? [signFor(command, '/', codex)] : [])).toEqual(['/review', '$review']);
	expect(claude.map(command => signFor(command, '/', claude))).toEqual(['/compact', '/review', '/pr', '/docs']);
});

it('only the start of a message runs a command, and other words are left alone', () => {
	expect(names('\n/compact now')).toEqual(['compact']);
	for (const text of ['then /compact', '/review/notes.md', '/pr-old', 'a/review', '/unknown', '$HOME', '/', '$', 'costs $5']) { expect([text, names(text)]).toEqual([text, []]); }
	expect([mayCall('fix it'), mayCall('see src/review'), mayCall('/review')]).toEqual([false, false, true]);
	expect(translated('echo $HOME /unknown', codex)).toBe('echo $HOME /unknown');
});

it('a skill that only another agent has is found, and sent as it is', () => {
	expect(callsIn('/tidy it', claude, ['tidy'])).toEqual([{ from: 0, to: 5, sign: '/', name: 'tidy', command: undefined }]);
	expect(translated('/$tidy it', claude)).toBe('/$tidy it');
	expect(splitCalls('a /tidy b', callsIn('a /tidy b', [], ['tidy'])).map(part => typeof part === 'string' ? part : part.name)).toEqual(['a ', 'tidy', ' b']);
});

it('the menu lists all that fits: the project\'s skills first, and the group of the best name on top', () => {
	expect(listed(claude, '', false)).toEqual([['Skills', 'pr', 'review', 'docs'], ['Commands', 'compact']]);
	expect(listed(claude, 'C', false)).toEqual([['Commands', 'compact'], ['Skills', 'docs']]);
	expect(listed(codex, 'review', true)).toEqual([['Skills', 'review']]);
	expect(listed(claude, 'nothing', false)).toEqual([]);
	const many = Array.from({ length: 143 }, (_, i) => commandOf({ name: `skill-${i}`, description: '(user)' }));
	expect(commandGroups(many, '', false)[0]?.commands).toHaveLength(143);
});
