// Whether an installed agent is behind its latest release. An agent tells its models by its version, so an old one hides the new models.
import fs from 'node:fs';
import { Effect, Option, Schema } from 'effect';
import type { Agent } from './agents.ts';
import { ChatError, messageOf } from './errors.ts';
import { file } from './files.ts';

/** A newer release of an agent, and the command that installs it. */
export interface Update {
	readonly from: string;
	readonly to: string;
	readonly command: string;
}

/** Where a copy of an agent came from: who knows its latest version, and how to get it. */
interface Source {
	readonly url: string;
	readonly read: (reply: unknown) => Option.Option<string>;
	readonly command: string;
}

const decodeVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }));
const decodeFormula = Schema.decodeUnknownOption(Schema.Struct({ versions: Schema.Struct({ stable: Schema.String }) }));
const version = (reply: unknown) => Option.map(decodeVersion(reply), each => each.version);

/** `name` is the agent's command with its links followed. Homebrew can be behind npm, and only it updates what it installed. */
export function sourceOf({ install, updates }: Pick<Agent, 'install' | 'updates'>, name: string): Source | undefined {
	const [, room, brewed] = /\/(Caskroom|Cellar)\/([^/]+)\//.exec(name) ?? [];
	if (brewed) {
		return room === 'Cellar'
			? { url: `https://formulae.brew.sh/api/formula/${brewed}.json`, read: reply => Option.map(decodeFormula(reply), ({ versions }) => versions.stable), command: `brew upgrade ${brewed}` }
			: { url: `https://formulae.brew.sh/api/cask/${brewed}.json`, read: version, command: `brew upgrade --cask ${brewed}` };
	}
	const command = updates?.command ?? install;
	return updates && command ? { url: `https://registry.npmjs.org/${updates.package}/latest`, read: version, command } : undefined;
}

/** Where the agent behind this command came from. */
export const findSource = (agent: Agent, command: string) => file(() => fs.promises.realpath(command)).pipe(Effect.orElseSucceed(() => command), Effect.map(name => sourceOf(agent, name)));

/** The version in what an agent or a registry prints, such as `codex-cli 0.152.1`. */
export const versionIn = (text: string) => /\d+\.\d+\.\d+/.exec(text)?.[0];

export function isNewer(one: string, other: string) {
	const theirs = other.split('.').map(Number);
	const difference = one.split('.').map((part, index) => Number(part) - (theirs[index] ?? 0)).find(each => each !== 0);
	return difference !== undefined && difference > 0;
}

/** How long an answer about the latest version counts, in milliseconds. */
const fresh = 3_600_000;

/** Asks for the latest versions, each at most once an hour. */
export function makeLatest() {
	const known = new Map<string, { readonly version: string; readonly at: number }>();
	return Effect.fnUntraced(function* ({ url, read }: Source) {
		const before = known.get(url);
		if (before && Date.now() - before.at < fresh) {
			return before.version;
		}
		const reply = yield* Effect.tryPromise({
			try: async signal => {
				const response = await fetch(url, { signal });
				return response.ok ? read(await response.json()) : Option.none<string>();
			},
			catch: cause => new ChatError({ message: messageOf(cause) }),
		}).pipe(Effect.timeoutOption('10 seconds'), Effect.map(Option.flatten), Effect.orElseSucceed(() => Option.none<string>()));
		const latest = versionIn(Option.getOrElse(reply, () => ''));
		if (latest) {
			known.set(url, { version: latest, at: Date.now() });
		}
		return latest;
	});
}
