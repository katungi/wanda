'use strict';
// A client for the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC over an agent's stdio, one message per line.
const { spawn } = require('node:child_process');

class AcpError extends Error {
	constructor(message, code, data) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

class AcpClient {
	/**
	 * @param {{command: string, args: string[], env: Record<string, string>, cwd: string}} launch
	 * @param {{onNotification(method: string, params: any): void, onRequest(method: string, params: any): Promise<any>, onExit(error: AcpError): void}} handlers
	 */
	constructor(launch, handlers) {
		this.handlers = handlers;
		this.pending = new Map();
		this.nextId = 1;
		this.stderr = '';
		this.closed = undefined;
		this.child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] });
		this.child.on('error', error => this.close(new AcpError(error.message, 'spawn')));
		this.child.on('close', code => this.close(new AcpError(this.exitMessage(code), 'exit')));
		this.child.stdin.on('error', () => { /* `close` reports it */ });
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', text => { this.stderr = (this.stderr + text).slice(-4000); });
		let rest = '';
		this.child.stdout.setEncoding('utf8');
		this.child.stdout.on('data', text => {
			const lines = (rest + text).split('\n');
			rest = lines.pop();
			for (const line of lines) {
				this.receive(line);
			}
		});
	}

	exitMessage(code) {
		const detail = this.stderr.trim().split('\n').slice(-4).join('\n');
		return `The agent stopped${code ? ` with code ${code}` : ''}.${detail ? `\n${detail}` : ''}`;
	}

	receive(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return; // Some agents print a banner first.
		}
		if (!message || typeof message !== 'object') {
			return;
		}
		if (typeof message.method === 'string') {
			if (message.id === undefined || message.id === null) {
				this.handlers.onNotification(message.method, message.params ?? {});
				return;
			}
			this.handlers.onRequest(message.method, message.params ?? {}).then(
				result => this.write({ id: message.id, result }),
				error => this.write({ id: message.id, error: { code: typeof error.code === 'number' ? error.code : -32603, message: String(error.message ?? error) } }));
			return;
		}
		const request = this.pending.get(message.id);
		if (!request) {
			return;
		}
		this.pending.delete(message.id);
		if (message.error) {
			request.reject(new AcpError(errorText(message.error), message.error.code, message.error.data));
		} else {
			request.resolve(message.result ?? {});
		}
	}

	write(message) {
		if (!this.closed) {
			this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
		}
	}

	request(method, params) {
		if (this.closed) {
			return Promise.reject(this.closed);
		}
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			this.pending.set(id, { resolve, reject });
			this.write({ id, method, params });
		});
	}

	notify(method, params) {
		this.write({ method, params });
	}

	close(error) {
		if (this.closed) {
			return;
		}
		this.closed = error;
		for (const request of this.pending.values()) {
			request.reject(error);
		}
		this.pending.clear();
		this.handlers.onExit(error);
	}

	dispose() {
		this.close(new AcpError('The agent was closed.', 'disposed'));
		this.child.kill();
	}
}

function errorText(error) {
	const data = error.data;
	const detail = typeof data === 'string' ? data : typeof data?.details === 'string' ? data.details : typeof data?.message === 'string' ? data.message : '';
	const message = String(error.message ?? 'Unknown error');
	return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
}

module.exports = { AcpClient, AcpError };
