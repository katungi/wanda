// The skills and commands of an agent, and how a message names them. The chat page uses it too, so it does without Effect.

/** What an agent does when a message names it. */
export interface Command {
	/** Without the sign that calls it. */
	readonly name: string;
	readonly description: string;
	/** How this agent wants it in a message: `/name`, or `$name` for a skill of Codex. */
	readonly call: string;
	readonly skill: boolean;
	/** Where a skill comes from, if the agent says so. */
	readonly source?: string;
}

/** What Claude Code puts after the description of a skill. Its own commands have nothing there. */
const origin = /\s*\((user|project|claude\.ai sync|plugin[^()]*)\)\s*$/;
const sources: Readonly<Record<string, string>> = { user: 'Personal', project: 'Project' };

/** Reads a command as the agent lists it. */
export function commandOf({ name, description }: { readonly name: string; readonly description?: string | null | undefined }): Command {
	const text = description ?? '', short = text.replace(origin, '').slice(0, 200);
	// Codex lists its skills under the sign that calls them.
	if (name.startsWith('$')) {
		return { name: name.slice(1), description: short, call: name, skill: true };
	}
	const from = origin.exec(text)?.[1], source = from === undefined ? undefined : sources[from];
	return { name, description: short, call: `/${name}`, skill: from !== undefined, ...source && { source } };
}

/** A name in a message, with the sign before it. */
export interface Call {
	readonly from: number;
	readonly to: number;
	readonly sign: string;
	readonly name: string;
	/** Undefined for a skill that is installed, but that the agent does not list. */
	readonly command: Command | undefined;
}

// `/$name` mixes the two signs up. The name ends at the end of a word, so a path like /usr/bin is none.
const calls = /(?<=^|\s)(\/\$|\/|\$)([\p{L}\p{N}_](?:[\p{L}\p{N}_.:-]*[\p{L}\p{N}_])?)(?![\p{L}\p{N}_/-])/gu;

/** Whether the text can name a command, whichever the agent has. */
export const mayCall = (text: string) => text.search(calls) >= 0;

/** Finds the skills that a text names, and the command that it starts with. */
export function callsIn(text: string, commands: ReadonlyArray<Command>, installed: ReadonlyArray<string> = []): ReadonlyArray<Call> {
	return [...text.matchAll(calls)].flatMap(({ index, 0: all, 1: sign = '', 2: name = '' }): ReadonlyArray<Call> => {
		const named = commands.filter(command => command.name === name), skill = named.find(command => command.skill);
		// Only the start of a message runs a command. One can share its name with a skill, which the sign `$` then means.
		const own = text.slice(0, index).trim() ? undefined : named.find(command => !command.skill);
		const command = sign === '/' ? own ?? skill : skill ?? own;
		return command || installed.includes(name) ? [{ from: index, to: index + all.length, sign, name, command }] : [];
	});
}

/** Cuts a text at its calls, in order. */
export function splitCalls(text: string, found: ReadonlyArray<Call>): ReadonlyArray<string | Call> {
	return [...found.flatMap((call, i) => [text.slice(found[i - 1]?.to ?? 0, call.from), call]), text.slice(found.at(-1)?.to ?? 0)];
}

/** The text with each call the way the agent wants it. */
export const translated = (text: string, commands: ReadonlyArray<Command>) =>
	splitCalls(text, callsIn(text, commands)).map(part => typeof part === 'string' ? part : part.command?.call ?? text.slice(part.from, part.to)).join('');

/** What to write for a command, so that it is found again. */
export const signFor = ({ name, skill }: Command, sign: '/' | '$', commands: ReadonlyArray<Command>) =>
	`${skill && commands.some(other => other.name === name && !other.skill) ? '$' : sign}${name}`;

export interface CommandGroup {
	readonly name: string;
	readonly commands: ReadonlyArray<Command>;
}
/** The commands with the text in their names, the best first. A project's own skills come before the others that fit as well. */
export function commandGroups(commands: ReadonlyArray<Command>, query: string, skillsOnly: boolean): ReadonlyArray<CommandGroup> {
	const text = query.toLowerCase();
	/** Where the text is in the name, before that for the whole name. Infinite for one without it. */
	const rank = (name: string) => {
		const at = name.toLowerCase().indexOf(text);
		return name.length === text.length && at === 0 ? -1 : at < 0 ? Infinity : at;
	};
	const group = (name: string, skill: boolean) => {
		const ranked = commands.flatMap(command => command.skill === skill && rank(command.name) < Infinity ? [{ command, rank: rank(command.name) }] : [])
			.toSorted((a, b) => a.rank - b.rank || Number(b.command.source === 'Project') - Number(a.command.source === 'Project'));
		return { name, best: ranked[0]?.rank ?? Infinity, commands: ranked.map(({ command }) => command) };
	};
	return (skillsOnly ? [group('Skills', true)] : [group('Skills', true), group('Commands', false)]).filter(each => each.commands.length)
		.toSorted((a, b) => a.best - b.best).map(({ name, commands: found }) => ({ name, commands: found }));
}
