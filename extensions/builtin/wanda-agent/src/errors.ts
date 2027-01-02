import { Schema } from 'effect';

/** What was thrown, so the log can show where it came from. */
const cause = Schema.optional(Schema.Defect());

/** The connection to an agent is over, or never began. */
export class AgentClosed extends Schema.TaggedError<AgentClosed, { readonly brand: unique symbol }>()('AgentClosed', {
	message: Schema.String,
	/** `disposed`: Wanda itself ends. `restarted`: the user, or a sign-in, starts the agent anew. */
	reason: Schema.Literals(['spawn', 'exit', 'invalid', 'disposed', 'restarted', 'unresponsive', 'version']),
	cause,
}) {}

/** The agent answered a request with an error. `code` is the one of JSON-RPC. */
export class AgentRefused extends Schema.TaggedError<AgentRefused, { readonly brand: unique symbol }>()('AgentRefused', { message: Schema.String, code: Schema.Finite }) {}

/** The agent is not installed, too old, or no longer set up: setting up agents helps. */
export class AgentMissing extends Schema.TaggedError<AgentMissing, { readonly brand: unique symbol }>()('AgentMissing', { message: Schema.String }) {}

/** Anything else that keeps a chat from going on, in words for the user. */
export class ChatError extends Schema.TaggedError<ChatError, { readonly brand: unique symbol }>()('ChatError', { message: Schema.String }) {}

/** A file could not be read, written or removed. `code` is the one of Node, such as `ENOENT`. */
export class FileError extends Schema.TaggedError<FileError, { readonly brand: unique symbol }>()('FileError', { message: Schema.String, code: Schema.UndefinedOr(Schema.String), cause }) {}

/** VS Code turned a call down. */
export class EditorError extends Schema.TaggedError<EditorError, { readonly brand: unique symbol }>()('EditorError', { message: Schema.String, cause }) {}

export type ChatFailure = AgentClosed | AgentRefused | AgentMissing | ChatError;

/** The words of something that was thrown. */
export const messageOf = (thrown: unknown) => thrown instanceof Error ? thrown.message : String(thrown);
