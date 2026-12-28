'use strict';
const { AcpClient } = require('./acp.js');
const { launch } = require('./agents.js');

/** One running process per agent, shared by its chats. */
class Connections {
	constructor({ storage, extensionDir, version, log }) {
		Object.assign(this, { storage, extensionDir, version, log });
		this.running = new Map();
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
		const command = await launch(agent, { storage: this.storage, extensionDir: this.extensionDir, cwd, onProgress });
		onProgress?.(`Starting ${agent.name}`);
		const sessions = new Map(), early = new Map();
		const client = new AcpClient(command, {
			onNotification: (method, params) => {
				if (method !== 'session/update') {
					return; // Agents also report sign-in and quota state, which the chat does not show.
				}
				const session = sessions.get(params.sessionId);
				if (session) {
					session.onUpdate(params.update ?? {});
				} else {
					// An update can arrive before the reply that names its session.
					early.set(params.sessionId, [...early.get(params.sessionId) ?? [], params.update ?? {}].slice(-50));
				}
			},
			onRequest: async (method, params) => {
				const session = sessions.get(params.sessionId);
				if (method === 'session/request_permission' && session) {
					return { outcome: await session.onPermission(params) };
				}
				throw Object.assign(new Error(`Wanda does not support ${method}`), { code: -32601 });
			},
			onExit: error => {
				this.log(`${agent.name}: ${error.message}`);
				this.running.delete(agent.id);
				for (const session of sessions.values()) {
					session.onDisconnect(error);
				}
			},
		});
		const timeout = setTimeout(() => client.dispose(), 60_000);
		let info;
		try {
			info = await client.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wanda', title: 'Wanda', version: this.version } });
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

	async dispose() {
		const running = [...this.running.values()];
		this.running.clear();
		for (const connection of running) {
			connection.then(({ client }) => client.dispose(), () => { });
		}
	}
}

module.exports = { Connections };
