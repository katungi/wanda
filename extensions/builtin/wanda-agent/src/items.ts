// What a chat is made of, as the panel draws it and as its file keeps it.
import { Option, Schema } from 'effect';
import { maybe } from './protocol.ts';
import type { PermissionOutcome } from './protocol.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const FileRef = Schema.Struct({ uri: Schema.String, name: Schema.String, range: Schema.optional(Schema.String) });
const Image = Schema.Struct({ mimeType: Schema.String, data: Schema.String });
/** What the user sends. `text` is the selected part of a file. */
export const Message = Schema.Struct({
	text: Schema.String,
	files: Schema.Array(Schema.Struct({ ...FileRef.fields, text: Schema.optional(Schema.String) })),
	images: Schema.Array(Image),
});
export type Message = typeof Message.Type;

const Line = Schema.Union([Schema.Struct({ t: Schema.Literals([' ', '-', '+']), s: Schema.String }), Schema.Struct({ t: Schema.Literal('@') })]);
const FileDiff = Schema.Struct({ path: Schema.String, add: Schema.Finite, del: Schema.Finite, lines: Schema.Array(Line), truncated: Schema.Boolean });

const UserItem = Schema.Struct({ k: Schema.Literal('user'), text: Schema.String, files: Schema.Array(FileRef), images: Schema.Array(Image) });
/** `mid` is the agent's name for the message, if it has one. */
const TextItem = Schema.Struct({ k: Schema.Literal('text'), text: Schema.String, mid: Schema.optional(Schema.Unknown) });
const ThoughtItem = Schema.Struct({ k: Schema.Literal('thought'), text: Schema.String, mid: Schema.optional(Schema.Unknown), start: Schema.optional(Schema.Finite), end: Schema.optional(Schema.Finite) });
const ToolItem = Schema.Struct({
	k: Schema.Literal('tool'), id: Schema.String, kind: Schema.String, title: Schema.String, status: Schema.String, diffs: Schema.Array(FileDiff),
	locations: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String, line: Schema.optional(Schema.Unknown) }))),
	command: Schema.optional(Schema.String), about: Schema.optional(Schema.String), output: Schema.optional(Schema.String),
	/** A subagent's: how many steps it took, and the latest. */
	steps: Schema.optional(Schema.Finite), step: Schema.optional(Schema.String),
	ask: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, kind: Schema.String }))),
	rejected: Schema.optional(Schema.Boolean),
});
const PlanItem = Schema.Struct({ k: Schema.Literal('plan'), entries: Schema.Array(Schema.Struct({ content: Schema.String, status: maybe(Schema.String) })) });
const NoteItem = Schema.Struct({ k: Schema.Literal('note'), text: Schema.String });
const ErrorItem = Schema.Struct({ k: Schema.Literal('error'), text: Schema.String, reason: Schema.Literals(['missing', 'auth', 'other']) });

export type ToolItem = Mutable<typeof ToolItem.Type>;
export type PlanItem = Mutable<typeof PlanItem.Type>;
type StreamItem = Mutable<typeof TextItem.Type> | Mutable<typeof ThoughtItem.Type>;
export type Item = typeof UserItem.Type | StreamItem | ToolItem | PlanItem | typeof NoteItem.Type | typeof ErrorItem.Type;

/** The text an edit replaced and the one it left, null for no file. `mixed`: something else changed the file in between. */
export interface Change {
	readonly before: string | null;
	after: string | null;
	mixed?: boolean | undefined;
}
const Change = Schema.Struct({ before: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.String), mixed: Schema.optional(Schema.Boolean) });

const decodeItem = Schema.decodeUnknownOption(Schema.Union([UserItem, TextItem, ThoughtItem, ToolItem, PlanItem, NoteItem, ErrorItem]));
const SavedThread = Schema.Struct({
	id: Schema.String, agentId: maybe(Schema.String), sessionId: maybe(Schema.String), title: maybe(Schema.String), updated: maybe(Schema.Finite),
	items: maybe(Schema.Array(Schema.Unknown)), changes: maybe(Schema.Array(Schema.Tuple([Schema.String, Change]))),
});
/** The file of a chat. */
export const decodeSavedThread = Schema.decodeUnknownOption(Schema.fromJsonString(SavedThread));
export type SavedThread = typeof SavedThread.Type;
/** The items of a saved chat. One that cannot be read does not take the others with it. */
export const savedItems = (saved: SavedThread): Array<Item> => (saved.items ?? []).flatMap((item): Array<Item> => Option.toArray(decodeItem(item)));

/** Whether the agent still works on a step. */
export const unfinished = ({ status }: Pick<ToolItem, 'status'>) => status === 'pending' || status === 'in_progress';

/** Ends what a finished or interrupted turn left open. Returns whether the item changed. */
export function settle(item: Item) {
	if (item.k === 'thought' && !item.end) {
		item.end = Date.now();
		return true;
	}
	if (item.k === 'tool' && (item.ask || unfinished(item))) {
		delete item.ask;
		item.status = 'cancelled';
		return true;
	}
	return false;
}

export const cancelled: PermissionOutcome = { outcome: 'cancelled' };
