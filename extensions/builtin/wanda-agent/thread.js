'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { AcpError } = require('./acp.js');
const { summarize } = require('./diff.js');
const { carried, followsUser, unrestricted } = require('./preferences.js');
const { validModes, validOption } = require('./validate.js');

const maxOutput = 40_000;
const maxTrackedFile = 2 << 20;
/** How long an agent may take to end its turn once asked. */
const stopTimeout = 15_000;
const readText = async file => {
	try {
		const stat = await fs.promises.stat(file);
		return stat.isFile() && stat.size <= maxTrackedFile ? await fs.promises.readFile(file, 'utf8') : undefined;
	} catch (error) {
		return error.code === 'ENOENT' ? null : undefined;
	}
};

/**
 * One chat: turns what an agent sends into the items the panel draws, and remembers what its edits replaced.
 * `host` supplies { agent(id), connections, cwd, trusted(), preferences(agentId), savePreference(agentId, id, value, everywhere), stopTimeout?, changed(thread, what), save(thread) }.
 */
class Thread {
	constructor(host, saved) {
		this.host = host;
		this.id = saved.id;
		this.agentId = saved.agentId;
		this.sessionId = saved.sessionId;
		this.title = saved.title ?? '';
		this.updated = saved.updated ?? Date.now();
		this.items = saved.items ?? [];
		/** @type {Map<string, {before: string | null, after: string | null, mixed?: boolean}>} */
		this.changes = new Map(saved.changes ?? []);
		this.queue = [];
		this.running = false;
		this.options = [];
		this.modes = undefined;
		this.commands = [];
		this.usage = undefined;
		this.progress = '';
		this.permissions = new Map();
		this.early = new Map();
		this.settling = Promise.resolve();
		for (const item of this.items) {
			settle(item);
		}
	}

	toJSON() {
		return { id: this.id, agentId: this.agentId, sessionId: this.sessionId, title: this.title, updated: this.updated, items: this.items, changes: [...this.changes] };
	}

	get empty() {
		return !this.items.length;
	}

	// Sessions

	/** Starts or reopens the agent's session once. */
	ensure() {
		return this.ready ??= this.open().catch(error => {
			this.ready = undefined;
			this.setProgress('');
			throw error;
		});
	}

	async open() {
		const { cwd } = this.host;
		if (!cwd) {
			throw new Error('Open a folder to start a chat.');
		}
		if (!this.host.trusted()) {
			throw new Error('Trust this folder to let an agent work in it.');
		}
		const agent = this.host.agent(this.agentId);
		if (!agent) {
			throw Object.assign(new Error('This agent is no longer set up. Choose another one.'), { code: 'missing' });
		}
		this.setProgress(`Starting ${agent.name}`);
		const connection = await this.host.connections.get(agent, cwd, text => this.setProgress(text));
		const { client, capabilities } = connection;
		let session;
		if (this.sessionId) {
			const method = capabilities.sessionCapabilities?.resume ? 'session/resume' : capabilities.loadSession ? 'session/load' : undefined;
			if (method) {
				this.replaying = true; // `session/load` sends the old messages again; they are already here.
				connection.attach(this.sessionId, this);
				try {
					session = { ...await client.request(method, { sessionId: this.sessionId, cwd, mcpServers: [] }), sessionId: this.sessionId };
				} catch {
					connection.detach(this.sessionId);
				} finally {
					this.replaying = false;
				}
			}
			if (!session && !this.empty) {
				this.push({ k: 'note', text: `${agent.name} could not reopen this chat, so it continues without the earlier messages.` });
			}
		}
		session ??= await client.request('session/new', { cwd, mcpServers: [] });
		if (typeof session.sessionId !== 'string') {
			throw new Error(`${agent.name} did not start a chat.`);
		}
		this.connection = connection;
		this.sessionId = session.sessionId;
		this.setConfig(session);
		connection.attach(this.sessionId, this);
		for (const [id, value] of carried(this.host.preferences(this.agentId), this.mode?.id === '$mode' ? [...this.options, this.mode] : this.options)) {
			await this.configure(id, value, false).catch(() => { /* the agent dropped this choice */ });
		}
		this.setProgress('');
	}

	setProgress(text) {
		if (this.progress !== text) {
			this.progress = text;
			this.host.changed(this, 'state');
		}
	}

	setConfig({ configOptions, modes }) {
		if (Array.isArray(configOptions)) {
			this.options = configOptions.filter(option => option?.type === 'select' && validOption(option)).map(option => ({
				id: option.id, name: option.name, category: option.category, value: option.currentValue,
				values: (option.options ?? []).flatMap(value => value.options ? value.options.map(inner => ({ ...inner, group: value.name })) : [value]).map(({ value, name, description, group }) => ({ value, name, description, group })),
			}));
		}
		if (validModes(modes)) {
			this.modes = { value: modes.currentModeId, values: modes.availableModes.map(({ id, name, description }) => ({ value: id, name, description })) };
		}
		this.host.changed(this, 'state');
	}

	/** The mode picker: a `mode` option where the agent has one, otherwise the protocol's older session modes. */
	get mode() {
		const option = this.options.find(option => option.category === 'mode');
		return option ?? (this.modes && { id: '$mode', name: 'Mode', category: 'mode', ...this.modes });
	}

	async configure(id, value, remember = true) {
		const option = id === '$mode' ? this.mode : this.options.find(option => option.id === id);
		if (!option || !option.values.some(candidate => candidate.value === value) || option.value === value) {
			return;
		}
		if (remember) {
			await this.ensure();
		}
		const { client } = this.connection;
		if (id === '$mode') {
			await client.request('session/set_mode', { sessionId: this.sessionId, modeId: value });
			this.modes.value = value;
			this.host.changed(this, 'state');
		} else {
			const result = await client.request('session/set_config_option', { sessionId: this.sessionId, configId: id, value });
			option.value = value;
			this.setConfig(result);
		}
		if (remember) {
			// Undefined forgets the one before: the next chat starts as the agent does by itself.
			this.host.savePreference(this.agentId, id, unrestricted(option.values.find(candidate => candidate.value === value)) ? undefined : value, followsUser(option));
		}
	}

	// Turns

	/** @param {{text: string, files: {uri: string, name: string, range?: string, text?: string}[], images: {mimeType: string, data: string}[]}} message */
	send(message) {
		if (this.running) {
			this.queue.push(message);
			this.host.changed(this, 'state');
			return;
		}
		return this.run(message);
	}

	async run(message) {
		this.running = true;
		this.stopping = false;
		this.updated = Date.now();
		if (!this.title) {
			this.title = (message.text.trim().split('\n')[0] || 'Image').slice(0, 80);
		}
		this.push({ k: 'user', text: message.text, files: message.files.map(({ uri, name, range }) => ({ uri, name, range })), images: message.images });
		this.host.changed(this, 'state');
		this.host.save(this);
		let failed = false;
		try {
			// Nothing was asked of the agent yet, so stopping need not wait until it runs.
			const opened = this.ensure();
			opened.catch(() => { /* the race reports it, unless the user stopped first */ });
			await Promise.race([opened, new Promise(resolve => { this.abandon = resolve; })]);
			this.abandon = undefined;
			if (!this.stopping) {
				this.prompting = true;
				const result = await this.connection.client.request('session/prompt', { sessionId: this.sessionId, prompt: this.prompt(message) });
				const notes = { max_tokens: 'The agent reached its output limit.', max_turn_requests: 'The agent reached its step limit.', refusal: 'The agent declined to continue.' };
				if (notes[result.stopReason]) {
					this.push({ k: 'note', text: notes[result.stopReason] });
				}
			}
		} catch (error) {
			// The user asked for the end, so a message to send next still goes out.
			failed = !this.stopping || error.code === 'disposed';
			if (!failed) {
				this.push({ k: 'note', text: error.message });
			} else if (error.code !== 'disposed') {
				this.fail(error);
			}
		}
		this.abandon = undefined;
		this.prompting = false;
		clearTimeout(this.stopTimer);
		this.stopTimer = undefined;
		await this.settling;
		for (const [id] of this.permissions) {
			this.answer(id, undefined);
		}
		this.items.forEach((item, i) => settle(item) && this.host.changed(this, 'item', i));
		this.running = false;
		this.updated = Date.now();
		this.host.changed(this, 'state');
		this.host.save(this);
		const next = !this.stopping || this.sendNext;
		this.sendNext = false;
		if (this.queue.length && !failed && next) {
			return this.run(this.queue.shift());
		}
	}

	prompt({ text, files, images }) {
		const embed = this.connection.capabilities.promptCapabilities ?? {};
		const blocks = [{ type: 'text', text }];
		for (const file of files) {
			if (file.text === undefined) {
				blocks.push({ type: 'resource_link', uri: file.uri, name: file.name });
			} else if (embed.embeddedContext) {
				blocks.push({ type: 'resource', resource: { uri: `${file.uri}#L${file.range}`, mimeType: 'text/plain', text: file.text } });
			} else {
				blocks.push({ type: 'text', text: `${file.name}, lines ${file.range}:\n\`\`\`\n${file.text}\n\`\`\`` });
			}
		}
		if (embed.image) {
			blocks.push(...images.map(image => ({ type: 'image', ...image })));
		}
		return blocks;
	}

	stop() {
		if (!this.running) {
			return;
		}
		this.stopping = true;
		for (const [id] of this.permissions) {
			this.answer(id, undefined);
		}
		this.abandon?.();
		if (this.prompting && this.connection) {
			const { client } = this.connection;
			client.notify('session/cancel', { sessionId: this.sessionId });
			// Its process is all that is left to stop, which its other chats share: they hear why.
			const name = this.host.agent(this.agentId)?.name ?? 'The agent';
			this.stopTimer ??= setTimeout(() => client.dispose(new AcpError(`${name} did not stop when asked, so Wanda closed it. It starts again with your next message.`, 'unresponsive')), this.host.stopTimeout ?? stopTimeout);
		}
	}

	/** Sends a waiting message now, in place of what the agent is doing. */
	sendQueued(index) {
		const [message] = this.queue.splice(index, 1);
		if (!message) {
			return;
		}
		if (this.running) {
			this.queue.unshift(message);
			this.sendNext = true;
			this.stop();
		} else {
			this.run(message);
		}
	}

	fail(error) {
		const text = this.reported() ?? error.message;
		const auth = error.code === -32000 || /\b(log ?in|sign ?in|unauthori[sz]ed|authenticat|api key)/i.test(text);
		this.push({ k: 'error', text, reason: error.code === 'missing' ? 'missing' : auth ? 'auth' : 'other' });
	}

	/** Codex streams the provider's error as JSON text, then fails with a message that says less. Takes it out of the reply. */
	reported() {
		const index = this.items.length - 1, item = this.items[index];
		const json = item?.k === 'text' && /^\{"type":"error".*\}$/m.exec(item.text)?.[0];
		if (!json) { return undefined; }
		try {
			const { message } = JSON.parse(json).error;
			item.text = item.text.replace(json, '').trim();
			this.host.changed(this, 'item', index);
			return message;
		} catch { return undefined; }
	}

	onDisconnect() {
		this.ready = undefined;
		this.connection = undefined;
		this.host.changed(this, 'state');
	}

	// What the agent sends

	push(item) {
		const last = this.items.at(-1);
		if (last?.k === 'thought' && !last.end) {
			last.end = Date.now();
			this.host.changed(this, 'item', this.items.length - 1);
		}
		this.items.push(item);
		this.host.changed(this, 'item', this.items.length - 1);
	}

	append(k, update) {
		const text = update.content?.type === 'text' ? update.content.text : '';
		const last = this.items.at(-1);
		if (last?.k === k && last.mid === update.messageId && !last.end) {
			last.text += text;
			this.host.changed(this, 'item', this.items.length - 1);
		} else if (text) {
			this.push({ k, text, mid: update.messageId, ...(k === 'thought' && { start: Date.now() }) });
		}
	}

	onUpdate(update) {
		const kind = update.sessionUpdate;
		if (kind === 'available_commands_update') {
			this.commands = (update.availableCommands ?? []).map(({ name, description }) => ({ name, description: String(description ?? '').slice(0, 200) }));
			this.host.changed(this, 'commands');
		} else if (kind === 'config_option_update') {
			this.setConfig(update);
		} else if (kind === 'current_mode_update') {
			const mode = this.mode;
			if (mode) {
				mode.value = update.currentModeId;
				if (this.modes) { this.modes.value = update.currentModeId; }
				this.host.changed(this, 'state');
			}
		} else if (kind === 'usage_update') {
			if (update.size) {
				this.usage = { used: update.used, size: update.size };
				this.host.changed(this, 'state');
			}
		} else if (kind === 'session_info_update') {
			if (update.title && !this.empty) {
				this.title = String(update.title).slice(0, 120);
				this.host.changed(this, 'state');
			}
		} else if (this.replaying || !this.running) {
			return;
		} else if (kind === 'agent_message_chunk') {
			this.append('text', update);
		} else if (kind === 'agent_thought_chunk') {
			this.append('thought', update);
		} else if (kind === 'tool_call' || kind === 'tool_call_update') {
			this.onTool(update);
		} else if (kind === 'plan') {
			const entries = (update.entries ?? []).map(({ content, status }) => ({ content, status }));
			// A new list replaces the one in this turn.
			const turn = this.items.findLastIndex(item => item.k === 'user');
			const index = this.items.findIndex((item, i) => i > turn && item.k === 'plan');
			if (index >= 0) {
				this.items[index].entries = entries;
				this.host.changed(this, 'item', index);
			} else if (entries.length) {
				this.push({ k: 'plan', entries });
			}
		}
	}

	onTool(update) {
		const parent = update._meta?.claudeCode?.parentToolUseId;
		if (parent && parent !== update.toolCallId) {
			// A subagent's steps show as its latest one, not as steps of the chat.
			const index = this.items.findLastIndex(item => item.k === 'tool' && item.id === parent);
			if (index >= 0) {
				const item = this.items[index];
				item.steps = (item.steps ?? 0) + (update.sessionUpdate === 'tool_call' ? 1 : 0);
				item.step = update.title ?? item.step;
				this.host.changed(this, 'item', index);
			}
		}
		let index = this.items.findLastIndex(item => item.k === 'tool' && item.id === update.toolCallId);
		if (index < 0) {
			if (parent && parent !== update.toolCallId && !update.content?.some(part => part.type === 'diff')) {
				return;
			}
			this.push({ k: 'tool', id: update.toolCallId, kind: 'other', title: '', status: 'pending', diffs: [] });
			index = this.items.length - 1;
		}
		const item = this.items[index];
		item.kind = update.kind ?? item.kind;
		item.title = update.title ?? item.title;
		item.status = update.status ?? item.status;
		if (update.locations?.length) {
			item.locations = update.locations.map(({ path: file, line }) => ({ path: file, line }));
		}
		const input = update.rawInput;
		if (input && typeof input === 'object') {
			const command = input.command ?? input.cmd;
			item.command = Array.isArray(command) ? /^-l?c$/.test(command[1]) ? command[2] : command.join(' ') : typeof command === 'string' ? unwrap(command) : item.command;
			item.about = typeof input.description === 'string' ? input.description : item.about;
		}
		if (update.content) {
			const diffs = update.content.filter(part => part.type === 'diff' && part.path);
			if (diffs.length) {
				item.diffs = diffs.map(part => ({ path: this.absolute(part.path), ...summarize(part.oldText ?? null, part.newText ?? '') }));
				item.kind = 'edit';
				this.raw ??= new Map();
				this.raw.set(item.id, diffs.map(part => ({ path: this.absolute(part.path), old: part.oldText ?? null, new: part.newText ?? '' })));
			}
			const text = update.content.filter(part => part.type === 'content' && part.content?.type === 'text').map(part => part.content.text).join('\n');
			if (text) {
				item.output = clip(unfence(text));
			}
		} else if (typeof update.rawOutput === 'string' && !item.output) {
			item.output = clip(update.rawOutput);
		}
		const original = update._meta?.claudeCode?.toolResponse;
		if (original && typeof original === 'object' && 'originalFile' in original && original.filePath) {
			this.originals ??= new Map();
			this.originals.set(this.absolute(original.filePath), original.originalFile);
		}
		if (item.kind === 'edit' || item.kind === 'delete' || item.kind === 'move') {
			for (const { path: file } of item.locations ?? []) {
				const key = this.absolute(file);
				if (item.status !== 'completed' && !this.early.has(key)) {
					this.early.set(key, readText(key));
				}
			}
		}
		if (update.status === 'completed' && this.raw?.has(item.id)) {
			const diffs = this.raw.get(item.id);
			this.raw.delete(item.id);
			this.settling = this.settling.then(() => this.track(diffs)).catch(() => { });
		}
		this.host.changed(this, 'item', index);
	}

	absolute(file) {
		return file.startsWith('file:') ? fileURLToPath(file) : path.resolve(this.host.cwd, file);
	}

	/** Remembers the text an edit replaced. An edit whose old text cannot be known for sure stays out of the list. */
	async track(diffs) {
		for (const file of new Set(diffs.map(diff => diff.path))) {
			const after = await readText(file);
			const early = await this.early.get(file);
			const original = this.originals?.get(file);
			this.early.delete(file);
			this.originals?.delete(file);
			if (after === undefined) {
				continue;
			}
			const own = diffs.filter(diff => diff.path === file);
			let before = original;
			if (before === undefined && own.length === 1 && own[0].new === after) {
				before = own[0].old;
			}
			if (before === undefined && early !== undefined && early !== after) {
				before = early;
			}
			if (before === undefined && after !== null) {
				before = own.reduceRight((text, diff) => text !== undefined && diff.old !== null && diff.new && text.split(diff.new).length === 2 ? text.split(diff.new).join(diff.old) : undefined, after);
			}
			const known = this.changes.get(file);
			if (known) {
				known.mixed ||= before !== undefined && before !== known.after;
				known.after = after;
			} else if (before !== undefined && before !== after) {
				this.changes.set(file, { before, after });
			}
			if (known && known.before === after) {
				this.changes.delete(file);
			}
		}
		this.host.changed(this, 'changes');
	}

	changeList() {
		return [...this.changes].map(([file, { before, after }]) => {
			const { add, del } = summarize(before, after);
			return { path: file, name: path.basename(file), folder: path.dirname(path.relative(this.host.cwd, file)).replace(/^\.$/, ''), add, del, created: before === null, deleted: after === null };
		});
	}

	keep(files = [...this.changes.keys()]) {
		files.forEach(file => this.changes.delete(file));
		this.host.changed(this, 'changes');
		this.host.save(this);
	}

	/** The files that also changed outside this chat, so undoing would lose that work. */
	async conflicts(files) {
		const found = [];
		for (const file of files) {
			const change = this.changes.get(file);
			if (change && (change.mixed || await readText(file) !== change.after)) {
				found.push(file);
			}
		}
		return found;
	}

	async undo(files) {
		for (const file of files) {
			const change = this.changes.get(file);
			if (!change) {
				continue;
			}
			if (change.before === null) {
				await fs.promises.rm(file, { force: true });
			} else {
				await fs.promises.mkdir(path.dirname(file), { recursive: true });
				await fs.promises.writeFile(file, change.before);
			}
			this.changes.delete(file);
		}
		this.host.changed(this, 'changes');
		this.host.save(this);
	}

	onPermission({ toolCall, options }) {
		this.onTool({ sessionUpdate: 'tool_call_update', ...toolCall });
		const id = toolCall.toolCallId;
		const index = this.items.findLastIndex(item => item.k === 'tool' && item.id === id);
		if (index < 0 || this.stopping) {
			return Promise.resolve({ outcome: 'cancelled' });
		}
		this.answer(id, undefined); // An agent that asks twice about one step waits for the last question only.
		this.items[index].ask = options.map(({ optionId, name, kind }) => ({ id: optionId, name, kind }));
		this.host.changed(this, 'item', index);
		this.host.changed(this, 'state');
		return new Promise(resolve => { this.permissions.set(id, resolve); });
	}

	answer(id, optionId) {
		const resolve = this.permissions.get(id);
		if (!resolve) {
			return;
		}
		this.permissions.delete(id);
		const index = this.items.findLastIndex(item => item.k === 'tool' && item.id === id);
		const option = this.items[index].ask?.find(option => option.id === optionId);
		delete this.items[index].ask;
		if (option?.kind.startsWith('reject')) {
			this.items[index].rejected = true;
		}
		this.host.changed(this, 'item', index);
		resolve(option ? { outcome: 'selected', optionId } : { outcome: 'cancelled' });
	}

	close() {
		this.stop();
		if (this.connection) {
			const { client, capabilities, detach } = this.connection;
			detach(this.sessionId);
			if (capabilities.sessionCapabilities?.close) {
				client.request('session/close', { sessionId: this.sessionId }).catch(() => { });
			}
		}
	}
}

/** Ends what a finished or interrupted turn left open. Returns whether the item changed. */
function settle(item) {
	if (item.k === 'thought' && !item.end) {
		item.end = Date.now();
		return true;
	}
	if (item.k === 'tool' && (item.ask || item.status === 'pending' || item.status === 'in_progress')) {
		delete item.ask;
		item.status = 'cancelled';
		return true;
	}
	return false;
}

const unfence = text => /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;
/** `/bin/zsh -lc 'npm test'`, as Codex runs everything, is `npm test` to the reader. */
function unwrap(command) {
	const [, quote, inner] = /^(?:\/\S*\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command) ?? [];
	return quote === '"' ? inner.replaceAll(/\\(["\\$`])/g, '$1') : quote ? inner.replaceAll(`'\\''`, `'`) : command;
}
// eslint-disable-next-line no-control-regex
const clip = text => { const plain = text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, ''); return plain.length > maxOutput ? `…${plain.slice(-maxOutput)}` : plain; };

module.exports = { Thread };
