// The agents Wanda knows: how to find, start, install and sign in to each.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { AgentMissing, ChatError } from './errors.ts';
import { file } from './files.ts';
import { output } from './processes.ts';
import type { Launch } from './processes.ts';
import { fieldsOf } from './protocol.ts';
import { makeShared } from './shared.ts';

/** What an agent says about itself when asked. */
export interface AgentStatus {
	readonly signedIn?: boolean | undefined;
	readonly account?: string | undefined;
	readonly outdated?: boolean | undefined;
}

interface Adapter {
	readonly name: string;
	readonly entry: string;
	/** The variable that names the agent's own command. */
	readonly bin: string;
}

/**
 * `adapter`: the agent speaks ACP through a package pinned by adapters/<name>/bun.lock. It is fetched on first use,
 * not shipped, because the Claude Agent SDK's license does not allow Wanda to redistribute it.
 * `signIn`: the ways to run its own sign-in from the chat (signin.ts). The others sign in with `login` in a terminal.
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
	readonly signIn?: ReadonlyMap<string, ReadonlyArray<string>>;
	readonly status?: { readonly args: ReadonlyArray<string>; readonly read: (text: string) => AgentStatus };
}

/** What the pickers show of an agent. */
export interface AgentInfo extends AgentStatus {
	readonly id: string;
	readonly name: string;
	readonly plan: string;
	readonly install: string | undefined;
	readonly login: string | undefined;
	readonly signIn: boolean;
	readonly installed: boolean;
}

const title = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);

const decodeClaudeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.optional(Schema.Unknown), subscriptionType: Schema.optional(Schema.NullOr(Schema.String)) })));
/** An older version prints something else, which says nothing. */
const claudeStatus = (text: string): AgentStatus => Option.match(decodeClaudeStatus(text), {
	onNone: () => ({}),
	onSome: ({ loggedIn, subscriptionType }) => ({ signedIn: Boolean(loggedIn), account: subscriptionType ? title(subscriptionType) : undefined }),
});

function codexStatus(text: string): AgentStatus {
	const account = /API key/i.test(text) ? 'API Key' : undefined;
	return { signedIn: /logged in/i.test(text) && !/not logged in/i.test(text), account: text.includes('ChatGPT') ? 'ChatGPT' : account };
}

const speaksAcp = (help: string) => /--acp\b/.test(help);

const known: ReadonlyArray<Agent> = [
	{
		id: 'claude', name: 'Claude Code', plan: 'Claude Pro, Max, Team or API', bin: 'claude', adapter: { name: 'claude', entry: '@agentclientprotocol/claude-agent-acp/dist/index.js', bin: 'CLAUDE_CODE_EXECUTABLE' },
		install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude auth login',
		signIn: new Map([['subscription', ['auth', 'login', '--claudeai']], ['console', ['auth', 'login', '--console']], ['sso', ['auth', 'login', '--sso']]]),
		status: { args: ['auth', 'status'], read: claudeStatus },
	},
	{
		id: 'codex', name: 'Codex', plan: 'ChatGPT Plus, Pro, Business or API', bin: 'codex', adapter: { name: 'codex', entry: '@agentclientprotocol/codex-acp/dist/index.js', bin: 'CODEX_PATH' },
		install: 'npm install -g @openai/codex', login: 'codex login',
		status: { args: ['login', 'status'], read: codexStatus },
	},
	{ id: 'opencode', name: 'OpenCode', plan: 'Any provider, bring your own keys', bin: 'opencode', args: ['acp'], install: 'curl -fsSL https://opencode.ai/install | bash', login: 'opencode auth login' },
	{ id: 'cursor', name: 'Cursor', plan: 'Cursor Pro or Business', bin: 'cursor-agent', args: ['acp'], install: 'curl https://cursor.com/install -fsS | bash', login: 'cursor-agent login' },
	{
		id: 'gemini', name: 'Gemini CLI', plan: 'Google account or API key', bin: 'gemini', args: ['--acp'], install: 'npm install -g @google/gemini-cli@latest', login: 'gemini',
		status: { args: ['--help'], read: text => ({ outdated: !speaksAcp(text) }) },
	},
	{ id: 'copilot', name: 'GitHub Copilot', plan: 'Copilot Pro or Business', bin: 'copilot', args: ['--acp'], install: 'npm install -g @github/copilot', login: 'copilot login' },
	{ id: 'qwen', name: 'Qwen Code', plan: 'Qwen account or API key', bin: 'qwen', args: ['--acp'], install: 'npm install -g @qwen-code/qwen-code@latest', login: 'qwen' },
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
		const text = yield* output(process.env['SHELL'] ?? '/bin/sh', ['-ilc', 'printf "<wanda>%s</wanda>" "$PATH"'], process.env, 5000);
		shell = /<wanda>(.*)<\/wanda>/s.exec(text ?? '')?.[1] ?? '';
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
		const lookUp = yield* makeShared<string, never>();
		const install = yield* makeShared<string, ChatError>();
		let searchPath: string | undefined;

		const agentEnv = Effect.gen(function* () {
			searchPath ??= yield* lookUp('PATH', findPath);
			const env: NodeJS.ProcessEnv = { ...process.env, PATH: searchPath };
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

		const detect = Effect.fn('Agents.detect')(function* (agents: ReadonlyArray<Agent>) {
			const env = yield* agentEnv;
			return yield* Effect.forEach(agents, Effect.fnUntraced(function* (agent) {
				const command = yield* which(agent.bin, env['PATH'] ?? '');
				const text = Option.isSome(command) && agent.status ? yield* output(command.value, agent.status.args, env) : undefined;
				const info: AgentInfo = {
					id: agent.id, name: agent.name, plan: agent.plan, install: agent.install, login: agent.login, signIn: agent.signIn !== undefined, installed: Option.isSome(command),
					...(text ? agent.status?.read(text) : undefined),
				};
				return info;
			}), { concurrency: 'unbounded' });
		});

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
				const text = yield* output(process.execPath, ['install', '--frozen-lockfile', '--production', '--omit=optional', '--omit=peer', '--ignore-scripts', '--cwd', staging], env, 180_000);
				if (!(yield* exists(path.join(staging, 'node_modules', adapter.entry)))) {
					return yield* new ChatError({ message: `Wanda could not download the adapter for this agent. Check your connection and try again.\n${(text ?? '').trim().split('\n').slice(-3).join('\n')}` });
				}
				yield* file(() => fs.promises.rm(folder, { recursive: true, force: true }));
				yield* file(() => fs.promises.rename(staging, folder));
			}).pipe(Effect.ensuring(Effect.ignore(clear)));
			return entry;
		}, Effect.catchTag('FileError', ({ message }) => Effect.fail(new ChatError({ message }))));

		const launch = Effect.fn('Agents.launch')(function* (agent: Agent, cwd: string, onProgress: Progress) {
			const { command, env } = yield* locate(agent);
			if (agent.id === 'gemini' && !speaksAcp((yield* output(command, ['--help'], env)) ?? '--acp')) {
				return yield* new AgentMissing({ message: 'This version of Gemini CLI is too old to work with Wanda. Update it and try again.' });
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
