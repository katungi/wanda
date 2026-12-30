'use strict';
// The agents Wanda knows: how to find, start, install and sign in to each.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * `adapter`: the agent speaks ACP through a package pinned by adapters/<name>/bun.lock. It is fetched on first use,
 * not shipped, because the Claude Agent SDK's license does not allow Wanda to redistribute it.
 * `signIn`: the ways to run its own sign-in from the chat (signin.js). The others sign in with `login` in a terminal.
 */
const known = [
	{
		id: 'claude', name: 'Claude Code', plan: 'Claude Pro, Max, Team or API', bin: 'claude', adapter: { name: 'claude', entry: '@agentclientprotocol/claude-agent-acp/dist/index.js', bin: 'CLAUDE_CODE_EXECUTABLE' },
		install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude auth login',
		signIn: { subscription: ['auth', 'login', '--claudeai'], console: ['auth', 'login', '--console'], sso: ['auth', 'login', '--sso'] },
		status: { args: ['auth', 'status'], read: text => { const status = JSON.parse(text); return { signedIn: !!status.loggedIn, account: status.subscriptionType && title(status.subscriptionType) }; } }
	},
	{
		id: 'codex', name: 'Codex', plan: 'ChatGPT Plus, Pro, Business or API', bin: 'codex', adapter: { name: 'codex', entry: '@agentclientprotocol/codex-acp/dist/index.js', bin: 'CODEX_PATH' },
		install: 'npm install -g @openai/codex', login: 'codex login',
		status: { args: ['login', 'status'], read: text => ({ signedIn: /logged in/i.test(text) && !/not logged in/i.test(text), account: /ChatGPT/.test(text) ? 'ChatGPT' : /API key/i.test(text) ? 'API Key' : undefined }) }
	},
	{ id: 'opencode', name: 'OpenCode', plan: 'Any provider, bring your own keys', bin: 'opencode', args: ['acp'], install: 'curl -fsSL https://opencode.ai/install | bash', login: 'opencode auth login' },
	{ id: 'cursor', name: 'Cursor', plan: 'Cursor Pro or Business', bin: 'cursor-agent', args: ['acp'], install: 'curl https://cursor.com/install -fsS | bash', login: 'cursor-agent login' },
	{
		id: 'gemini', name: 'Gemini CLI', plan: 'Google account or API key', bin: 'gemini', args: ['--acp'], install: 'npm install -g @google/gemini-cli@latest', login: 'gemini',
		status: { args: ['--help'], read: text => ({ outdated: !/--acp\b/.test(text) }) }
	},
	{ id: 'copilot', name: 'GitHub Copilot', plan: 'Copilot Pro or Business', bin: 'copilot', args: ['--acp'], install: 'npm install -g @github/copilot', login: 'copilot login' },
	{ id: 'qwen', name: 'Qwen Code', plan: 'Qwen account or API key', bin: 'qwen', args: ['--acp'], install: 'npm install -g @qwen-code/qwen-code@latest', login: 'qwen' },
	{ id: 'goose', name: 'Goose', plan: 'Any provider, bring your own keys', bin: 'goose', args: ['acp'], install: 'brew install block-goose-cli', login: 'goose configure' },
];

const title = text => text[0].toUpperCase() + text.slice(1);

/** Output of a command, or undefined when it cannot run or takes too long. */
function output(command, args, env, timeout = 10_000) {
	return new Promise(resolve => {
		const child = execFile(command, args, { env, timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => resolve(error && !stdout && !stderr ? undefined : stdout + stderr));
		child.stdin?.end();
	});
}

let searchPath;
/** An app opened from the Dock gets a short PATH, so ask the login shell, then add the usual install folders. */
function resolvePath() {
	return searchPath ??= (async () => {
		const home = os.homedir();
		const extra = ['.local/bin', '.opencode/bin', '.bun/bin', '.cargo/bin', '.npm-global/bin', '.claude/local'].map(folder => path.join(home, folder));
		let shell = '';
		if (process.platform !== 'win32') {
			extra.push('/opt/homebrew/bin', '/usr/local/bin');
			const text = await output(process.env.SHELL || '/bin/sh', ['-ilc', 'printf "<wanda>%s</wanda>" "$PATH"'], process.env, 5000);
			shell = /<wanda>(.*)<\/wanda>/s.exec(text ?? '')?.[1] ?? '';
		}
		return [...new Set([...shell.split(path.delimiter), ...(process.env.PATH ?? '').split(path.delimiter), ...extra].filter(Boolean))].join(path.delimiter);
	})();
}

async function agentEnv() {
	const env = { ...process.env, PATH: await resolvePath() };
	// Set when Wanda itself was started from an agent's terminal; the CLIs refuse to nest.
	delete env.CLAUDECODE;
	delete env.CLAUDE_CODE_ENTRYPOINT;
	return env;
}

async function which(bin, searched) {
	const names = process.platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
	const folders = path.isAbsolute(bin) ? [''] : searched.split(path.delimiter);
	for (const folder of folders) {
		for (const name of names) {
			const file = folder ? path.join(folder, name) : name;
			try {
				await fs.promises.access(file, fs.constants.X_OK);
				if ((await fs.promises.stat(file)).isFile()) {
					return file;
				}
			} catch { /* not here */ }
		}
	}
}

/** @param {Record<string, {command: string, args?: string[], env?: Record<string, string>}>} custom `wanda.customAgents` */
function listAgents(custom = {}) {
	return [...known, ...Object.entries(custom).filter(([, agent]) => typeof agent?.command === 'string').map(([name, agent]) => ({ id: `custom:${name}`, name, plan: agent.command, bin: agent.command, args: agent.args ?? [], env: agent.env }))];
}

/** The agent's own command and what to run it with. */
async function locate(agent) {
	const env = { ...await agentEnv(), ...agent.env };
	const command = await which(agent.bin, env.PATH);
	if (!command) {
		throw Object.assign(new Error(`${agent.name} is not installed.`), { code: 'missing' });
	}
	return { command, env };
}

/** What the pickers show: whether each agent is installed and signed in. */
async function detect(agents) {
	const env = await agentEnv();
	return Promise.all(agents.map(async agent => {
		const file = await which(agent.bin, env.PATH);
		const info = { id: agent.id, name: agent.name, plan: agent.plan, install: agent.install, login: agent.login, signIn: !!agent.signIn, installed: !!file };
		if (file && agent.status) {
			const text = await output(file, agent.status.args, env);
			try {
				Object.assign(info, text && agent.status.read(text));
			} catch { /* an older version prints something else */ }
		}
		return info;
	}));
}

/** Installs the locked adapter into `storage` once, with the Bun that runs the extension host. */
async function installAdapter(adapter, storage, extensionDir, env) {
	const source = path.join(extensionDir, 'adapters', adapter.name);
	const lock = await fs.promises.readFile(path.join(source, 'bun.lock'));
	const hash = require('node:crypto').createHash('sha256').update(lock).digest('hex').slice(0, 12);
	const folder = path.join(storage, 'adapters', `${adapter.name}-${hash}`);
	const entry = path.join(folder, 'node_modules', adapter.entry);
	if (fs.existsSync(entry)) {
		return entry;
	}
	const staging = `${folder}.${process.pid}`;
	await fs.promises.rm(staging, { recursive: true, force: true });
	await fs.promises.mkdir(staging, { recursive: true });
	try {
		await fs.promises.writeFile(path.join(staging, 'bun.lock'), lock);
		await fs.promises.copyFile(path.join(source, 'package.json'), path.join(staging, 'package.json'));
		const text = await output(process.execPath, ['install', '--frozen-lockfile', '--production', '--omit=optional', '--omit=peer', '--ignore-scripts', '--cwd', staging], env, 180_000);
		if (!fs.existsSync(path.join(staging, 'node_modules', adapter.entry))) {
			throw new Error(`Wanda could not download the adapter for this agent. Check your connection and try again.\n${(text ?? '').trim().split('\n').slice(-3).join('\n')}`);
		}
		await fs.promises.rm(folder, { recursive: true, force: true });
		await fs.promises.rename(staging, folder);
	} finally {
		await fs.promises.rm(staging, { recursive: true, force: true });
	}
	return entry;
}

const installing = new Map();

/** The command that starts `agent` as an ACP server. */
async function launch(agent, { storage, extensionDir, cwd, onProgress }) {
	const { command: file, env } = await locate(agent);
	if (agent.id === 'gemini' && !/--acp\b/.test(await output(file, ['--help'], env) ?? '--acp')) {
		throw Object.assign(new Error('This version of Gemini CLI is too old to work with Wanda. Update it and try again.'), { code: 'missing' });
	}
	if (!agent.adapter) {
		return { command: file, args: agent.args, env, cwd };
	}
	const { name, bin } = agent.adapter;
	if (!installing.has(name)) {
		onProgress?.(`Setting up ${agent.name}`);
		installing.set(name, installAdapter(agent.adapter, storage, extensionDir, env).finally(() => installing.delete(name)));
	}
	const entry = await installing.get(name);
	return { command: process.execPath, args: [entry], env: { ...env, [bin]: file }, cwd };
}

module.exports = { listAgents, detect, launch, locate };
