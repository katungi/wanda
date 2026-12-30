'use strict';
const { AcpClient, AcpError } = require('./acp.js');
const { launch } = require('./agents.js');
const { validPermission, validUpdate } = require('./validate.js');

const protocolVersion = 1;

/** One running process per agent, shared by its chats. */
class Connections {
	constructor({ storage, extensionDir, version, log, launch: find = launch }) {
		Object.assign(this, { storage, extensionDir, version, log, launch: find });
		this.running = new Map();
		/** Every started process with its agent's id, those that still say hello included. */
		this.clients = new Map();
		this.disposals = 0;
	}

	/** @returns {Promise<{client: AcpClient, capabilities: any, sessions: Map<string, any>}>} */
	get(agent, cwd, onProgress) {
		let connection = this.running.get(agent.id);
		if (!connection) {
			connection = this.start(agent, cwd, onProgress);
			this.running.set(agent.id, connection);
			connection.catch(() => this.forget(agent.id, connection));
		}
		return connection;
	}

	forget(id, connection) {
		if (this.running.get(id) === connection) {
			this.running.delete(id);
		}
	}

	async start(agent, cwd, onProgress) {
		const { disposals } = this;
		const command = await this.launch(agent, { storage: this.storage, extensionDir: this.extensionDir, cwd, onProgress });
		if (disposals !== this.disposals) {
			throw new AcpError('The agent was closed.', 'disposed');
		}
		onProgress?.(`Starting ${agent.name}`);
		const sessions = new Map(), early = new Map();
		const client = new AcpClient(command, {
			onNotification: (method, params) => {
				if (method !== 'session/update') {
					return; // Agents also report sign-in and quota state, which the chat does not show.
				}
				if (!validUpdate(params)) {
					this.log(`${agent.name}: skipped an update that is not valid`);
					return;
				}
				const session = sessions.get(params.sessionId);
				if (session) {
					session.onUpdate(params.update);
				} else {
					// An update can arrive before the reply that names its session.
					early.set(params.sessionId, [...early.get(params.sessionId) ?? [], params.update].slice(-50));
				}
			},
			onRequest: async (method, params) => {
				const session = sessions.get(params.sessionId);
				if (method === 'session/request_permission' && session) {
					if (!validPermission(params)) {
						throw Object.assign(new Error('Invalid permission request'), { code: -32602 });
					}
					return { outcome: await session.onPermission(params) };
				}
				throw Object.assign(new Error(`Wanda does not support ${method}`), { code: -32601 });
			},
			onExit: error => {
				this.log(`${agent.name}: ${error.message}`);
				this.clients.delete(client);
				if (this.running.get(agent.id) === running) {
					this.running.delete(agent.id);
				}
				for (const session of sessions.values()) {
					session.onDisconnect(error);
				}
			},
			onError: error => this.log(`${agent.name}: ${error.stack ?? error}`),
		});
		this.clients.set(client, agent.id);
		const running = this.running.get(agent.id);
		const timeout = setTimeout(() => { void client.dispose(); }, 60_000);
		let info;
		try {
			info = await client.request('initialize', { protocolVersion, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wanda', title: 'Wanda', version: this.version } });
			if (info.protocolVersion !== protocolVersion) {
				throw new AcpError(`${agent.name} speaks another version of the Agent Client Protocol than Wanda. Update ${agent.name} or Wanda.`, 'version');
			}
		} catch (error) {
			void client.dispose(error);
			throw error;
		} finally {
			clearTimeout(timeout);
		}
		return {
			client, capabilities: info.agentCapabilities ?? {},
			attach(id, session) {
				sessions.set(id, session);
				for (const update of early.get(id) ?? []) {
					session.onUpdate(update);
				}
				early.delete(id);
			},
			detach: id => sessions.delete(id),
		};
	}

	/** Ends one agent, so its chats start it again when they need it. */
	async stop(agentId) {
		await Promise.all(this.clients.entries().filter(([, id]) => id === agentId).map(([client]) => client.dispose()));
	}

	async dispose() {
		this.disposals++;
		this.running.clear();
		await Promise.all([...this.clients.keys()].map(client => client.dispose()));
	}
}

module.exports = { Connections };
