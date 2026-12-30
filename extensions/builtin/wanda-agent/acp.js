'use strict';
// A client for the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC over an agent's stdio, one message per line.
const { start, stopTree } = require('./processes.js');

/** Far more than an agent has to say at once, images included. */
const maxMessage = 16 << 20;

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
	 * @param {{onNotification(method: string, params: any): void, onRequest(method: string, params: any): Promise<any>, onExit(error: AcpError): void, onError?(error: Error): void}} handlers
		 * @param {{maxMessage?: number, grace?: number}} [limits]
	 */
	constructor(launch, handlers, limits = {}) {
		this.handlers = handlers;
		this.limits = { maxMessage, ...limits };
		this.pending = new Map();
		this.nextId = 1;
		this.stderr = '';
		this.closed = undefined;
		this.child = start(launch);
		this.child.on('error', error => this.close(new AcpError(error.message, 'spawn')));
		const ended = code => this.close(new AcpError(this.exitMessage(code), 'exit'));
		this.child.on('close', ended);
		// A child of the agent can hold its output open, so `close` may never come.
		this.child.on('exit', code => setTimeout(ended, 500, code));
		this.child.stdin.on('error', () => { /* `close` reports it */ });
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', text => { this.stderr = (this.stderr + text).slice(-4000); });
		this.parts = [];
		this.size = 0;
		this.child.stdout.setEncoding('utf8');
		this.child.stdout.on('data', text => this.read(text));
	}

	/** Joins a message only once it is complete: a long one comes in thousands of pieces. */
	read(text) {
		for (let from = 0; !this.closed && from < text.length;) {
			const end = text.indexOf('\n', from);
			const part = text.slice(from, end < 0 ? undefined : end);
			this.size += part.length;
			if (this.size > this.limits.maxMessage) {
				this.parts = [];
				this.close(new AcpError('The agent sent a message that is too long, so Wanda closed it.', 'invalid'));
				return;
			}
			this.parts.push(part);
			if (end < 0) {
				return;
			}
			const line = this.parts.join('');
			this.parts = [];
			this.size = 0;
			this.receive(line);
			from = end + 1;
		}
	}

	/** Runs a handler. What an agent sends must not end the extension host. */
	guard(run) {
		try {
			return run();
		} catch (error) {
			this.handlers.onError?.(error);
		}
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
			const params = typeof message.params === 'object' && message.params !== null ? message.params : {};
			if (message.id === undefined || message.id === null) {
				this.guard(() => this.handlers.onNotification(message.method, params));
				return;
			}
			Promise.resolve().then(() => this.handlers.onRequest(message.method, params)).then(
				result => this.write({ id: message.id, result }),
				error => this.write({ id: message.id, error: { code: typeof error?.code === 'number' ? error.code : -32603, message: String(error?.message ?? error) } }));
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

	/** Ends the agent and everything it started. `stopped` settles when they are gone. */
	close(error) {
		if (this.closed) {
			return;
		}
		this.closed = error;
		for (const request of this.pending.values()) {
			request.reject(error);
		}
		this.pending.clear();
		this.stopped = stopTree(this.child, this.limits.grace);
		this.guard(() => this.handlers.onExit(error));
	}

	dispose(error = new AcpError('The agent was closed.', 'disposed')) {
		this.close(error);
		return this.stopped;
	}
}

function errorText(error) {
	const data = error.data;
	const detail = typeof data === 'string' ? data : typeof data?.details === 'string' ? data.details : typeof data?.message === 'string' ? data.message : '';
	const message = String(error.message ?? 'Unknown error');
	return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
}

module.exports = { AcpClient, AcpError };
