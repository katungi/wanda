// The parts of the Agent Client Protocol the chat reads. A field left out or null is fine; one of the wrong type is not.
import { Option, Schema } from 'effect';

/** A field that can be left out or null. */
export const maybe = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema));
/** Read where it is used, because agents differ in it. */
const any = Schema.optional(Schema.Unknown);

/** An object of JSON. */
export type Fields = Schema.JsonObject;
/** Everything asked about here was read from JSON, so its values are JSON too. */
export const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The fields of what an agent sent, none if it is not an object. */
export const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});

const TextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String });
const OtherBlock = Schema.Struct({ type: any }).check(Schema.makeFilter(block => block.type !== 'text'));
const Block = Schema.Union([TextBlock, OtherBlock]);
type Block = typeof Block.Type;
/** The text of a block, empty for an image and the like. */
export const textOf = (block: Block | null | undefined) => block && 'text' in block ? block.text : '';

const DiffPart = Schema.Struct({ type: Schema.Literal('diff'), path: Schema.String, oldText: maybe(Schema.String), newText: maybe(Schema.String) });
const ContentPart = Schema.Struct({ type: Schema.Literal('content'), content: maybe(Block) });
const OtherPart = Schema.Struct({ type: any }).check(Schema.makeFilter(part => part.type !== 'diff' && part.type !== 'content'));
const Part = Schema.Union([DiffPart, ContentPart, OtherPart]);
type Part = typeof Part.Type;
export const isDiff = (part: Part): part is typeof DiffPart.Type => part.type === 'diff';
export const isContent = (part: Part): part is typeof ContentPart.Type => part.type === 'content';

const tool = {
	toolCallId: Schema.String, title: maybe(Schema.String), kind: maybe(Schema.String), status: maybe(Schema.String), content: maybe(Schema.Array(Part)),
	locations: maybe(Schema.Array(Schema.Struct({ path: Schema.String, line: any }))), rawInput: any, rawOutput: any, _meta: any,
};
const chunk = { content: Block, messageId: any };

const updates = {
	agent_message_chunk: Schema.Struct({ sessionUpdate: Schema.Literal('agent_message_chunk'), ...chunk }),
	agent_thought_chunk: Schema.Struct({ sessionUpdate: Schema.Literal('agent_thought_chunk'), ...chunk }),
	tool_call: Schema.Struct({ sessionUpdate: Schema.Literal('tool_call'), ...tool }),
	tool_call_update: Schema.Struct({ sessionUpdate: Schema.Literal('tool_call_update'), ...tool }),
	plan: Schema.Struct({ sessionUpdate: Schema.Literal('plan'), entries: maybe(Schema.Array(Schema.Struct({ content: Schema.String, status: maybe(Schema.String) }))) }),
	available_commands_update: Schema.Struct({
		sessionUpdate: Schema.Literal('available_commands_update'), availableCommands: maybe(Schema.Array(Schema.Struct({ name: Schema.String, description: maybe(Schema.String) }))),
	}),
	config_option_update: Schema.Struct({ sessionUpdate: Schema.Literal('config_option_update'), configOptions: maybe(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))) }),
	current_mode_update: Schema.Struct({ sessionUpdate: Schema.Literal('current_mode_update'), currentModeId: Schema.String }),
	usage_update: Schema.Struct({ sessionUpdate: Schema.Literal('usage_update'), used: maybe(Schema.Finite), size: maybe(Schema.Finite) }),
	session_info_update: Schema.Struct({ sessionUpdate: Schema.Literal('session_info_update'), title: maybe(Schema.String) }),
};
const SessionUpdate = Schema.Union(Object.values(updates));
export type SessionUpdate = typeof SessionUpdate.Type;
export type ChunkUpdate = Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' }>;

const Notification = Schema.Struct({ sessionId: Schema.String, update: Schema.Struct({ sessionUpdate: Schema.String }) });
const decodeNotification = Schema.decodeUnknownOption(Notification);
const decodeSessionUpdate = Schema.decodeUnknownOption(SessionUpdate);

/** The params of a `session/update`, or none if they cannot be used. A kind Wanda does not know is fine: it has no `update`. */
export const decodeUpdate = (params: Fields) =>
	Option.flatMap(decodeNotification(params), ({ sessionId, update: { sessionUpdate } }) => {
		const update: Option.Option<SessionUpdate | undefined> = Object.hasOwn(updates, sessionUpdate) ? decodeSessionUpdate(params['update']) : Option.some(undefined);
		return Option.map(update, (known) => ({ sessionId, update: known }));
	});

const Permission = Schema.Struct({
	sessionId: Schema.String, toolCall: Schema.Struct(tool), options: Schema.NonEmptyArray(Schema.Struct({ optionId: Schema.String, name: Schema.String, kind: Schema.String })),
});
export type Permission = typeof Permission.Type;
/** What an agent says of a step it takes. */
export type ToolCall = Permission['toolCall'];
export const decodePermission = Schema.decodeUnknownOption(Permission);
/** What the user said to a `session/request_permission`. */
export type PermissionOutcome = { readonly outcome: 'cancelled' } | { readonly outcome: 'selected'; readonly optionId: string };

const Value = Schema.Struct({ value: Schema.String, name: maybe(Schema.String), description: maybe(Schema.String) });
const ValueGroup = Schema.Struct({ name: maybe(Schema.String), options: Schema.Array(Value) });
const ConfigOption = Schema.Struct({
	type: Schema.Literal('select'), id: Schema.String, name: maybe(Schema.String), category: maybe(Schema.String), currentValue: any, options: maybe(Schema.Array(Schema.Union([ValueGroup, Value]))),
});
const Modes = Schema.Struct({
	currentModeId: Schema.String, availableModes: Schema.Array(Schema.Struct({ id: Schema.String, name: maybe(Schema.String), description: maybe(Schema.String) })),
});
const decodeConfigOption = Schema.decodeUnknownOption(ConfigOption);
const decodeModes = Schema.decodeUnknownOption(Modes);

/** What an agent lets its user choose. What it did not say, or not in a way Wanda can read, is undefined. */
export interface Offers {
	readonly configOptions: ReadonlyArray<typeof ConfigOption.Type> | undefined;
	/** The older way to offer modes. */
	readonly modes: typeof Modes.Type | undefined;
}
/** An option that cannot be read is skipped, so that the others stay. */
export function offersOf({ configOptions, modes }: { readonly configOptions?: unknown; readonly modes?: unknown }): Offers {
	return {
		configOptions: Array.isArray(configOptions) ? configOptions.flatMap((given: unknown) => Option.toArray(decodeConfigOption(given))) : undefined,
		modes: Option.getOrUndefined(decodeModes(modes)),
	};
}

/** What an agent can do, by its answer to `initialize`. */
export interface Capabilities {
	readonly loadSession: boolean;
	readonly resume: boolean;
	readonly close: boolean;
	readonly image: boolean;
	readonly embeddedContext: boolean;
}
function capabilitiesOf(value: unknown): Capabilities {
	const { loadSession, sessionCapabilities, promptCapabilities } = fieldsOf(value);
	const { resume, close } = fieldsOf(sessionCapabilities), { image, embeddedContext } = fieldsOf(promptCapabilities);
	return { loadSession: !!loadSession, resume: !!resume, close: !!close, image: !!image, embeddedContext: !!embeddedContext };
}

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

/** A request to an agent, and what Wanda reads of its reply. A reply that lacks something is fine: whoever needs it says so. */
export interface Ask<Reply> {
	readonly method: string;
	readonly read: (reply: Fields) => Reply;
}
const asks = <Reply>(method: string, read: (reply: Fields) => Reply): Ask<Reply> => ({ method, read });

export const requests = {
	initialize: asks('initialize', ({ protocolVersion, agentCapabilities }) => ({ protocolVersion, capabilities: capabilitiesOf(agentCapabilities) })),
	newSession: asks('session/new', reply => ({ sessionId: text(reply['sessionId']), offers: offersOf(reply) })),
	resumeSession: asks('session/resume', offersOf),
	loadSession: asks('session/load', offersOf),
	closeSession: asks('session/close', () => undefined),
	setMode: asks('session/set_mode', offersOf),
	setOption: asks('session/set_config_option', offersOf),
	prompt: asks('session/prompt', ({ stopReason }) => ({ stopReason: text(stopReason) })),
};
