// Reads what agents send, each in its own way, into one shape. The chat itself knows nothing about a single agent.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Option, Schema } from 'effect';
import type { Edit } from './changes.ts';
import type { AgentRefused } from './errors.ts';
import { fieldsOf, isContent, isDiff, textOf } from './protocol.ts';
import type { ToolCall } from './protocol.ts';
import { plain } from './text.ts';

const maxOutput = 40_000;

/** What an agent says about one of its steps. What it leaves out is undefined, and stays as it was. */
export interface Step {
	readonly id: string;
	/** The step of the subagent that took this one. */
	readonly parent: string | undefined;
	readonly kind: string | undefined;
	readonly title: string | undefined;
	readonly status: string | undefined;
	readonly locations: ReadonlyArray<{ readonly path: string; readonly line?: unknown }> | undefined;
	/** The command line, as the reader would type it. */
	readonly command: string | undefined;
	readonly about: string | undefined;
	readonly output: string | undefined;
	/** The output of a step that says nothing better. */
	readonly rawOutput: string | undefined;
	/** Every path is absolute. */
	readonly edits: ReadonlyArray<Edit>;
	/** What a file was before the step, null for no file. */
	readonly original: { readonly path: string; readonly text: string | null } | undefined;
}

/** Of JSON-RPC and the protocol: no such resource, method or parameters, and the one that asks for a sign-in. */
const gone = new Set([-32_002, -32_601, -32_602]), signedOut = -32_000;
const missing = /\b(?:session|conversation|rollout|thread)\b.*\b(?:not found|does(?: not|n't) exist|expired|unknown)\b|\b(?:no such|unknown|invalid) (?:session|conversation|rollout|thread)\b|\bno (?:session|conversation|rollout|thread) found\b/i;
/** Whether an agent that did not reopen a session no longer has it. Most say so only in words; any other refusal can be over the next time. */
export const lostSession = ({ code, message }: AgentRefused) => gone.has(code) || (code !== signedOut && missing.test(message));

const textIn = (value: unknown) => typeof value === 'string' ? value : undefined;

export const absolute = (cwd: string, name: string) => name.startsWith('file:') ? fileURLToPath(name) : path.resolve(cwd, name);

export function stepOf({ toolCallId: id, kind, title, status, locations, content, rawInput, rawOutput, _meta }: ToolCall, cwd: string): Step {
	const { command, cmd, description } = fieldsOf(rawInput);
	// Claude Code has more to say than the protocol asks for.
	const { parentToolUseId, toolResponse } = fieldsOf(fieldsOf(_meta)['claudeCode']), { filePath, originalFile } = fieldsOf(toolResponse);
	const parent = textIn(parentToolUseId), file = textIn(filePath);
	const text = content?.filter(isContent).filter(part => part.content?.type === 'text').map(part => textOf(part.content)).join('\n');
	return {
		id, parent: parent === id ? undefined : parent || undefined, kind: kind ?? undefined, title: title ?? undefined, status: status ?? undefined, locations: locations?.length ? locations : undefined,
		command: commandOf(command ?? cmd), about: textIn(description),
		output: text ? clip(unfence(text)) : undefined, rawOutput: !content && typeof rawOutput === 'string' ? clip(rawOutput) : undefined,
		edits: content?.filter(isDiff).filter(part => part.path).map(part => ({ path: absolute(cwd, part.path), old: part.oldText ?? null, new: part.newText ?? '' })) ?? [],
		original: file && (typeof originalFile === 'string' || originalFile === null) ? { path: absolute(cwd, file), text: originalFile } : undefined,
	};
}

function commandOf(command: unknown) {
	if (Array.isArray(command)) {
		const words = command.map(String);
		return /^-l?c$/.test(words[1] ?? '') ? words[2] : words.join(' ');
	}
	return typeof command === 'string' ? unwrap(command) : undefined;
}

/** `/bin/zsh -lc 'npm test'`, as Codex runs everything, is `npm test` to the reader. */
function unwrap(command: string) {
	const [, quote, inner = ''] = /^(?:\/\S*\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command) ?? [];
	if (!quote) {
		return command;
	}
	return quote === '"' ? inner.replaceAll(/\\(["\\$`])/g, '$1') : inner.replaceAll(`'\\''`, `'`);
}

const unfence = (text: string) => /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;

function clip(output: string) {
	const text = plain(output);
	return text.length > maxOutput ? `…${text.slice(-maxOutput)}` : text;
}

const decodeProviderError = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })));

/** Codex streams its provider's error as JSON in the reply, then fails with a message that says less. Gives the error, and the reply without it. */
export function providerErrorIn(reply: string) {
	const json = /^\{"type":"error".*\}$/m.exec(reply)?.[0];
	return json === undefined ? undefined : Option.getOrUndefined(Option.map(decodeProviderError(json), ({ error }) => ({ message: error.message, rest: reply.replace(json, '').trim() })));
}
