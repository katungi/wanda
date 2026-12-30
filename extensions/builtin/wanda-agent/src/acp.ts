// A client for the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC over an agent's stdio, one message per line.
import { Cause, Data, Deferred, Effect, Option, Queue, Schema } from 'effect';
import { AgentClosed, AgentRefused } from './errors.ts';
import type { Launch } from './processes.ts';
import { Processes } from './processes.ts';
import { fieldsOf } from './protocol.ts';
import type { Fields } from './protocol.ts';

/** Far more than an agent has to say at once, images included. */
const defaultMaxMessage = 16 << 20;
/** The answer to a request whose handler failed without a reason of the protocol. */
const internalError = -32603;

export interface Handlers {
	readonly onNotification: (method: string, params: Fields) => Effect.Effect<void>;
	readonly onRequest: (method: string, params: Fields) => Effect.Effect<unknown, AgentRefused>;
	/** Runs once, before the requests that wait for an answer fail. */
	readonly onExit: (error: AgentClosed) => Effect.Effect<void>;
}

export interface Limits {
	readonly maxMessage?: number;
	readonly grace?: number;
}

export interface AcpClient {
	readonly pid: number | undefined;
	readonly request: (method: string, params?: unknown) => Effect.Effect<unknown, AgentClosed | AgentRefused>;
	readonly notify: (method: string, params?: unknown) => Effect.Effect<void>;
	/** Starts to end the agent and everything it started. */
	readonly close: (error: AgentClosed) => Effect.Effect<void>;
	/** The same, and waits until they are gone. */
	readonly dispose: (error?: AgentClosed) => Effect.Effect<void>;
}

type Output = Data.TaggedEnum<{
	Text: { readonly text: string };
	/** The process is gone, but what it wrote may still be on its way. */
	Exited: { readonly code: number | null };
	Ended: { readonly code: number | null };
	Failed: { readonly message: string };
}>;
const { Text, Exited, Ended, Failed, $match } = Data.taggedEnum<Output>();

const any = Schema.optional(Schema.Unknown);
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: any, method: any, params: any, result: any, error: any })));

/** Runs a handler. What an agent sends must not end the extension host. */
const guard = (run: () => Effect.Effect<void>) => Effect.suspend(run).pipe(Effect.catchCause(cause => Effect.logError(Cause.pretty(cause))));

/** Starts an agent. It lives until it ends or its owner disposes it; the scope only bounds the fibers that read from it. */
export const makeAcpClient = Effect.fn('makeAcpClient')(function* (launch: Launch, handlers: Handlers, { maxMessage = defaultMaxMessage, grace }: Limits = {}) {
	const processes = yield* Processes;
	const scope = yield* Effect.scope;
	const output = yield* Queue.unbounded<Output>();
	const stopped = yield* Deferred.make<void>();
	const pending = new Map<unknown, Deferred.Deferred<unknown, AgentClosed | AgentRefused>>();
	let nextId = 1, stderr = '', closed: AgentClosed | undefined;

	const child = yield* processes.start(launch);
	child.on('error', error => Queue.offerUnsafe(output, Failed({ message: error.message })));
	child.on('exit', code => Queue.offerUnsafe(output, Exited({ code })));
	child.on('close', code => Queue.offerUnsafe(output, Ended({ code })));
	child.stdin.on('error', () => { /* `close` reports it */ });
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (text: string) => { stderr = (stderr + text).slice(-4000); });
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (text: string) => Queue.offerUnsafe(output, Text({ text })));

	const write = (message: object) => Effect.sync(() => {
		if (!closed) {
			child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
		}
	});

	const close = Effect.fnUntraced(function* (error: AgentClosed) {
		if (closed) {
			return;
		}
		closed = error;
		yield* Queue.shutdown(output);
		yield* processes.stopTree(child, { grace }).pipe(Deferred.into(stopped), Effect.forkDetach);
		yield* guard(() => handlers.onExit(error));
		const waiting = [...pending.values()];
		pending.clear();
		yield* Effect.forEach(waiting, reply => Deferred.fail(reply, error), { discard: true });
	}, Effect.uninterruptible);

	const receive = Effect.fnUntraced(function* (line: string) {
		const parsed = decodeMessage(line);
		if (Option.isNone(parsed)) {
			return; // Some agents print a banner first.
		}
		const { id, method, params, result, error } = parsed.value;
		if (typeof method === 'string') {
			const given = fieldsOf(params);
			if (id === undefined || id === null) {
				yield* guard(() => handlers.onNotification(method, given));
				return;
			}
			// The answer can take as long as the user does, so what comes next does not wait for it.
			yield* Effect.suspend(() => handlers.onRequest(method, given)).pipe(
				Effect.catchDefect(defect => Effect.fail(new AgentRefused({ message: defect instanceof Error ? defect.message : String(defect), code: internalError }))),
				Effect.matchEffect({ onSuccess: value => write({ id, result: value }), onFailure: ({ code, message }) => write({ id, error: { code, message } }) }),
				Effect.forkIn(scope, { startImmediately: true }));
			return;
		}
		const reply = pending.get(id);
		if (reply) {
			pending.delete(id);
			yield* error ? Deferred.fail(reply, refusal(error)) : Deferred.succeed(reply, result ?? {});
		}
	});

	let parts: Array<string> = [], size = 0;
	/** Joins a message only once it is complete: a long one comes in thousands of pieces. */
	const read = Effect.fnUntraced(function* (text: string) {
		for (let from = 0; !closed && from < text.length;) {
			const end = text.indexOf('\n', from);
			const part = text.slice(from, end < 0 ? undefined : end);
			size += part.length;
			if (size > maxMessage) {
				parts = [];
				yield* close(new AgentClosed({ message: 'The agent sent a message that is too long, so Wanda closed it.', reason: 'invalid' }));
				return;
			}
			parts.push(part);
			if (end < 0) {
				return;
			}
			const line = parts.join('');
			parts = [];
			size = 0;
			yield* receive(line);
			from = end + 1;
		}
	});

	const exited = (code: number | null) => {
		const detail = stderr.trim().split('\n').slice(-4).join('\n');
		return new AgentClosed({ message: `The agent stopped${code ? ` with code ${code}` : ''}.${detail ? `\n${detail}` : ''}`, reason: 'exit' });
	};

	yield* Queue.take(output).pipe(
		Effect.flatMap($match({
			Text: ({ text }) => read(text),
			// A child of the agent can hold its output open, so `close` may never come.
			Exited: ({ code }) => Effect.sync(() => Queue.offerUnsafe(output, Ended({ code }))).pipe(Effect.delay(500), Effect.forkIn(scope), Effect.asVoid),
			Ended: ({ code }) => close(exited(code)),
			Failed: ({ message }) => close(new AgentClosed({ message, reason: 'spawn' })),
		})),
		Effect.forever,
		Effect.forkIn(scope));

	const request = Effect.fn('AcpClient.request')(function* (method: string, params?: unknown) {
		if (closed) {
			return yield* closed;
		}
		const id = nextId++, reply = yield* Deferred.make<unknown, AgentClosed | AgentRefused>();
		pending.set(id, reply);
		yield* write({ id, method, params });
		return yield* Deferred.await(reply).pipe(Effect.onInterrupt(() => Effect.sync(() => pending.delete(id))));
	});

	const client: AcpClient = {
		pid: child.pid, request, close,
		notify: (method, params) => write({ method, params }),
		dispose: (error = new AgentClosed({ message: 'The agent was closed.', reason: 'disposed' })) => close(error).pipe(Effect.andThen(Deferred.await(stopped))),
	};
	return client;
});

function refusal(error: unknown) {
	const { code, message, data } = fieldsOf(error);
	const { details, message: inner } = fieldsOf(data);
	const detail = [data, details, inner].find(text => typeof text === 'string') ?? '';
	const text = typeof message === 'string' ? message : 'Unknown error';
	return new AgentRefused({ message: detail && !text.includes(detail) ? `${text}: ${detail}` : text, code: typeof code === 'number' && Number.isFinite(code) ? code : internalError });
}
