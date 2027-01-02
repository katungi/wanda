// The agents Wanda knows: how to find, start, install and sign in to each.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cause, Context, Effect, Layer, Option, Schema } from 'effect';
import { AgentMissing, ChatError } from './errors.ts';
import { file } from './files.ts';
import { output } from './processes.ts';
import type { Launch, Output } from './processes.ts';
import { fieldsOf } from './protocol.ts';
import { makeShared } from './shared.ts';
import { findSource } from './updates.ts';

/** What the pickers show of an agent. A run of the extension keeps it for the next one. */
const AgentInfo = Schema.Struct({
	id: Schema.String, name: Schema.String, plan: Schema.String, install: Schema.optional(Schema.String), login: Schema.optional(Schema.String), signIn: Schema.Boolean, installed: Schema.Boolean,
	signedIn: Schema.optional(Schema.Boolean), account: Schema.optional(Schema.String), outdated: Schema.optional(Schema.Boolean),
});
export type AgentInfo = typeof AgentInfo.Type;
export const decodeDetected = Schema.decodeUnknownOption(Schema.Array(AgentInfo));

/** What an agent says about its account when asked. Nothing when its answer is not one Wanda knows. */
export type AgentStatus = Pick<AgentInfo, 'signedIn' | 'account'>;

interface Adapter {
	readonly name: string;
	readonly entry: string;
	/** The variable that names the agent's own command. */
	readonly bin: string;
}

/** How to run an agent's own sign-in from the chat (signin.ts). */
export interface SignInFlow {
	/** The maker's own sites. A link to any other is not offered. */
	readonly hosts: ReadonlyArray<string>;
	/** The first is the usual one. */
	readonly ways: readonly [SignInWay, ...ReadonlyArray<SignInWay>];
	/** Leads to the other ways. */
	readonly others: string;
}
interface SignInWay {
	readonly id: string;
	readonly name: string;
	readonly args: ReadonlyArray<string>;
}

/**
 * `adapter`: the agent speaks ACP through a package pinned by adapters/<name>/bun.lock. It is fetched on first use,
 * not shipped, because the Claude Agent SDK's license does not allow Wanda to redistribute it.
 * `signIn`: the agents without it sign in with `login` in a terminal.
 * `requires`: tells from what the agent prints whether it is new enough.
 * `updates`: its npm package, and its own command to update if it has one. Only for an agent whose models depend on its version.
 */
export interface Agent {
	readonly id: string;
	readonly name: string;
	readonly plan: string;
	readonly bin: string;
	readonly args?: ReadonlyArray<string>;
	readonly env?: NodeJS.ProcessEnv;
	readonly adapter?: Adapter;
	readonly install?: string;
	readonly login?: string;
	readonly signIn?: SignInFlow;
	readonly status?: { readonly args: ReadonlyArray<string>; readonly read: (text: string) => AgentStatus };
	readonly updates?: { readonly package: string; readonly command?: string };
	readonly requires?: { readonly args: ReadonlyArray<string>; readonly met: (text: string) => boolean };
}

const title = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);

const decodeClaudeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean, subscriptionType: Schema.optional(Schema.NullOr(Schema.String)) })));
/** An older version prints something else, which says nothing. */
const claudeStatus = (text: string): AgentStatus => Option.match(decodeClaudeStatus(text), {
	onNone: () => ({}),
	onSome: ({ loggedIn, subscriptionType }) => ({ signedIn: loggedIn, account: subscriptionType ? title(subscriptionType) : undefined }),
});

/** It fails when signed out, and also when it is broken, so only its words tell. */
function codexStatus(text: string): AgentStatus {
	if (/not logged in/i.test(text)) {
		return { signedIn: false };
	}
	const account = /API key/i.test(text) ? 'API Key' : undefined;
	return /logged in/i.test(text) ? { signedIn: true, account: text.includes('ChatGPT') ? 'ChatGPT' : account } : {};
}

const known: ReadonlyArray<Agent> = [
	{
		id: 'claude', name: 'Claude Code', plan: 'Claude Pro, Max, Team or API', bin: 'claude', adapter: { name: 'claude', entry: '@agentclientprotocol/claude-agent-acp/dist/index.js', bin: 'CLAUDE_CODE_EXECUTABLE' },
		install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude auth login',
		signIn: {
			hosts: ['claude.ai', 'claude.com', 'anthropic.com'], others: 'Not a Claude subscription?', ways: [
				{ id: 'subscription', name: 'Claude Subscription', args: ['auth', 'login', '--claudeai'] },
				{ id: 'console', name: 'Anthropic Console', args: ['auth', 'login', '--console'] },
				{ id: 'sso', name: 'Company SSO', args: ['auth', 'login', '--sso'] },
			],
		},
		status: { args: ['auth', 'status'], read: claudeStatus }, updates: { package: '@anthropic-ai/claude-code', command: 'claude update' },
	},
	{
		id: 'codex', name: 'Codex', plan: 'ChatGPT Plus, Pro, Business or API', bin: 'codex', adapter: { name: 'codex', entry: '@agentclientprotocol/codex-acp/dist/index.js', bin: 'CODEX_PATH' },
		install: 'npm install -g @openai/codex', login: 'codex login',
		status: { args: ['login', 'status'], read: codexStatus }, updates: { package: '@openai/codex', command: 'codex update' },
	},
	{ id: 'opencode', name: 'OpenCode', plan: 'Any provider, bring your own keys', bin: 'opencode', args: ['acp'], install: 'curl -fsSL https://opencode.ai/install | bash', login: 'opencode auth login' },
	{ id: 'cursor', name: 'Cursor', plan: 'Cursor Pro or Business', bin: 'cursor-agent', args: ['acp'], install: 'curl https://cursor.com/install -fsS | bash', login: 'cursor-agent login' },
	{
		id: 'gemini', name: 'Gemini CLI', plan: 'Google account or API key', bin: 'gemini', args: ['--acp'], install: 'npm install -g @google/gemini-cli@latest', login: 'gemini',
		requires: { args: ['--help'], met: text => /--acp\b/.test(text) }, updates: { package: '@google/gemini-cli' },
	},
	{ id: 'copilot', name: 'GitHub Copilot', plan: 'Copilot Pro or Business', bin: 'copilot', args: ['--acp'], install: 'npm install -g @github/copilot', login: 'copilot login', updates: { package: '@github/copilot', command: 'copilot update' } },
	{ id: 'qwen', name: 'Qwen Code', plan: 'Qwen account or API key', bin: 'qwen', args: ['--acp'], install: 'npm install -g @qwen-code/qwen-code@latest', login: 'qwen', updates: { package: '@qwen-code/qwen-code' } },
	{ id: 'goose', name: 'Goose', plan: 'Any provider, bring your own keys', bin: 'goose', args: ['acp'], install: 'brew install block-goose-cli', login: 'goose configure' },
];

const decodeCustom = Schema.decodeUnknownOption(Schema.Struct({
	command: Schema.String, args: Schema.optional(Schema.Array(Schema.String)), env: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))),
}));

/** The known agents and those of the setting `wanda.customAgents`. */
export const listAgents = (custom: unknown): ReadonlyArray<Agent> => [...known, ...Object.entries(fieldsOf(custom)).flatMap(([name, value]) => Option.toArray(decodeCustom(value)).map(({ command, args = [], env = {} }): Agent => ({
	id: `custom:${name}`, name, plan: command, bin: command, args, env: Object.fromEntries(Object.entries(env).map(([key, each]) => [key, String(each)])),
})))];

const exists = (name: string) => file(() => fs.promises.access(name)).pipe(Effect.isSuccess);
const runnable = (name: string) => file(async () => {
	await fs.promises.access(name, fs.constants.X_OK);
	const stat = await fs.promises.stat(name);
	return stat.isFile();
}).pipe(Effect.orElseSucceed(() => false));

const which = Effect.fnUntraced(function* (bin: string, searched: string) {
	const names = process.platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
	const folders = path.isAbsolute(bin) ? [''] : searched.split(path.delimiter);
	return yield* Effect.findFirst(folders.flatMap(folder => names.map(name => (folder ? path.join(folder, name) : name))), runnable);
});

/** An app opened from the Dock gets a short PATH, so ask the login shell, then add the usual install folders. */
const findPath = Effect.gen(function* () {
	const home = os.homedir();
	const extra = ['.local/bin', '.opencode/bin', '.bun/bin', '.cargo/bin', '.npm-global/bin', '.claude/local'].map(folder => path.join(home, folder));
	let shell = '';
	if (process.platform !== 'win32') {
		extra.push('/opt/homebrew/bin', '/usr/local/bin');
		const { text } = yield* output(process.env['SHELL'] ?? '/bin/sh', ['-ilc', 'printf "<wanda>%s</wanda>" "$PATH"'], process.env, 5000);
		shell = /<wanda>(.*)<\/wanda>/s.exec(text)?.[1] ?? '';
	}
	return [...new Set([...shell.split(path.delimiter), ...(process.env['PATH'] ?? '').split(path.delimiter), ...extra].filter(Boolean))].join(path.delimiter);
});

export type Progress = (text: string) => Effect.Effect<void>;
export type LaunchFailure = AgentMissing | ChatError;

/** The agents on this computer. */
export class Agents extends Context.Service<Agents, {
	/** What the pickers show: whether each agent is installed and signed in. */
	readonly detect: (agents: ReadonlyArray<Agent>) => Effect.Effect<ReadonlyArray<AgentInfo>>;
	/** The agent's own command and what to run it with. */
	readonly locate: (agent: Agent) => Effect.Effect<Pick<Launch, 'command' | 'env'>, AgentMissing>;
	/** The command that starts the agent as an ACP server. */
	readonly launch: (agent: Agent, cwd: string, onProgress: Progress) => Effect.Effect<Launch, LaunchFailure>;
}>()('wanda/Agents') {
	/** Adapters are installed into `storage`. */
	static readonly layer = ({ storage, extensionDir }: { readonly storage: string; readonly extensionDir: string }) => Layer.effect(Agents, Effect.gen(function* () {
		const install = makeShared<string, ChatError>(yield* Effect.scope);
		const searchPath = yield* Effect.cached(findPath);

		const agentEnv = Effect.gen(function* () {
			const env: NodeJS.ProcessEnv = { ...process.env, PATH: yield* searchPath };
			// Set when Wanda itself was started from an agent's terminal; the CLIs refuse to nest.
			delete env['CLAUDECODE'];
			delete env['CLAUDE_CODE_ENTRYPOINT'];
			return env;
		});

		const locate = Effect.fn('Agents.locate')(function* (agent: Agent) {
			const env = { ...yield* agentEnv, ...agent.env };
			const command = yield* which(agent.bin, env['PATH'] ?? '');
			if (Option.isNone(command)) {
				return yield* new AgentMissing({ message: `${agent.name} is not installed.` });
			}
			return { command: command.value, env };
		});

		/** Whether the agent is too old. One that fails to answer may not be, so it gets to say why when it starts. */
		const isOutdated = Effect.fnUntraced(function* ({ requires }: Agent, { command, env }: Pick<Launch, 'command' | 'env'>) {
			const help: Output | undefined = requires && (yield* output(command, requires.args, env));
			return help !== undefined && help.succeeded && !requires?.met(help.text);
		});

		const detect = Effect.fn('Agents.detect')((agents: ReadonlyArray<Agent>) => Effect.forEach(agents, Effect.fnUntraced(function* (agent) {
			const { id, name, plan, install: installation, login, status } = agent;
			const found = Option.getOrUndefined(yield* Effect.option(locate(agent)));
			const info: AgentInfo = { id, name, plan, install: installation, login, signIn: agent.signIn !== undefined, installed: found !== undefined };
			if (!found) {
				return info;
			}
			const said = status && (yield* output(found.command, status.args, found.env));
			const ready = { ...info, ...(said && status.read(said.text)) };
			if (!(yield* isOutdated(agent, found))) {
				return ready;
			}
			const source = yield* findSource(agent, found.command);
			return { ...ready, outdated: true, install: source?.command ?? installation };
		}), { concurrency: 'unbounded' }));

		/** Installs the locked adapter once, with the Bun that runs the extension host. */
		const installAdapter = Effect.fnUntraced(function* (adapter: Adapter, env: NodeJS.ProcessEnv) {
			const source = path.join(extensionDir, 'adapters', adapter.name);
			const lock = yield* file(() => fs.promises.readFile(path.join(source, 'bun.lock')));
			const hash = createHash('sha256').update(lock).digest('hex').slice(0, 12);
			const folder = path.join(storage, 'adapters', `${adapter.name}-${hash}`);
			const entry = path.join(folder, 'node_modules', adapter.entry);
			if (yield* exists(entry)) {
				return entry;
			}
			const staging = `${folder}.${process.pid}`;
			const clear = file(() => fs.promises.rm(staging, { recursive: true, force: true }));
			yield* clear;
			yield* file(() => fs.promises.mkdir(staging, { recursive: true }));
			yield* Effect.gen(function* () {
				yield* file(() => fs.promises.writeFile(path.join(staging, 'bun.lock'), lock));
				yield* file(() => fs.promises.copyFile(path.join(source, 'package.json'), path.join(staging, 'package.json')));
				const { text, succeeded } = yield* output(process.execPath, ['install', '--frozen-lockfile', '--production', '--omit=optional', '--omit=peer', '--ignore-scripts', '--cwd', staging], env, 180_000);
				if (!succeeded || !(yield* exists(path.join(staging, 'node_modules', adapter.entry)))) {
					return yield* new ChatError({ message: `Wanda could not download the adapter for this agent. Check your connection and try again.\n${text.trim().split('\n').slice(-3).join('\n')}` });
				}
				yield* file(() => fs.promises.rm(folder, { recursive: true, force: true }));
				yield* file(() => fs.promises.rename(staging, folder));
			}).pipe(Effect.ensuring(Effect.ignore(clear)));
			return entry;
		}, Effect.catchTag('FileError', error => Effect.logWarning('Installing an adapter failed:', Cause.fail(error)).pipe(Effect.andThen(new ChatError({ message: error.message })))));

		const launch = Effect.fn('Agents.launch')(function* (agent: Agent, cwd: string, onProgress: Progress) {
			const found = yield* locate(agent), { command, env } = found;
			if (yield* isOutdated(agent, found)) {
				return yield* new AgentMissing({ message: `This version of ${agent.name} is too old to work with Wanda. Update it and try again.` });
			}
			const { adapter } = agent;
			if (!adapter) {
				return { command, args: agent.args ?? [], env, cwd };
			}
			const entry = yield* install(adapter.name, onProgress(`Setting up ${agent.name}`).pipe(Effect.andThen(installAdapter(adapter, env))));
			return { command: process.execPath, args: [entry], env: { ...env, [adapter.bin]: command }, cwd };
		});

		return Agents.of({ detect, locate, launch });
	}));
}
