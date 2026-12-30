import fs from 'node:fs';
import path from 'node:path';
import { Cause, Effect, Option, Schema, Semaphore } from 'effect';
import type { Memento } from 'vscode';
import { editor, showError, stored } from './editor.ts';
import { file } from './files.ts';
import { decodeSavedThread } from './items.ts';
import type { Thread } from './thread.ts';

const maxChats = 100;

const Entry = Schema.Struct({ id: Schema.String, title: Schema.String, agentId: Schema.optional(Schema.NullOr(Schema.String)), updated: Schema.Finite });
export type Entry = typeof Entry.Type;
const decodeEntry = Schema.decodeUnknownOption(Entry);
const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

/** The saved chats of a folder: a file for each, and the list of them in the workspace's state. */
export const makeChats = Effect.fnUntraced(function* (folder: string, state: Memento) {
	const scope = yield* Effect.scope;
	// One change at a time, in the order they were asked for.
	const turn = yield* Semaphore.make(1);
	let entries: ReadonlyArray<Entry> = (stored(state, 'threads', decodeList) ?? []).flatMap(entry => Option.toArray(decodeEntry(entry)));

	/** Whether the user knows that saving fails: each turn saves twice, so telling them once is enough. */
	let told = false;

	const fileOf = (id: string) => path.join(folder, `${path.basename(id)}.json`);
	const removeFile = (id: string) => file(() => fs.promises.rm(fileOf(id), { force: true }));
	const saveList = Effect.suspend(() => editor(() => state.update('threads', entries)));
	const without = (id: string) => entries.filter(entry => entry.id !== id);

	const write = Effect.fnUntraced(function* (thread: Thread) {
		const name = fileOf(thread.id);
		yield* file(async () => {
			await fs.promises.mkdir(folder, { recursive: true });
			await fs.promises.writeFile(`${name}.tmp`, JSON.stringify(thread), { mode: 0o600 });
			await fs.promises.rename(`${name}.tmp`, name);
		});
		const all = [{ id: thread.id, title: thread.title, agentId: thread.agentId, updated: thread.updated }, ...without(thread.id)].toSorted((a, b) => b.updated - a.updated);
		entries = all.slice(0, maxChats);
		yield* saveList;
		// The chat is saved, also if an old one cannot go.
		yield* Effect.forEach(all.slice(maxChats), old => removeFile(old.id).pipe(Effect.catch(error => Effect.logWarning('Removing an old chat failed:', Cause.fail(error)))), { discard: true });
	});

	/** Saves a chat as it is when its turn comes, if it is still `wanted` then. Does not wait for it, and it goes on when the caller, or the window, ends. */
	const save = (thread: Thread, wanted: () => boolean, saved: () => void) => Effect.suspend(() => (wanted() ? write(thread).pipe(Effect.andThen(Effect.sync(() => {
		told = false;
		saved();
	}))) : Effect.void)).pipe(
		Effect.catch(error => Effect.logWarning('Saving a chat failed:', Cause.fail(error)).pipe(Effect.andThen(Effect.suspend(() => {
			const tell = !told;
			told = true;
			return tell ? showError(`Wanda could not save this chat, so it is lost when the window closes. ${error.message}`) : Effect.void;
		})))),
		effect => turn.withPermit(effect), Effect.uninterruptible, Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid);

	const read = Effect.fn('Chats.read')(function* (id: string) {
		const saved = decodeSavedThread(yield* file(() => fs.promises.readFile(fileOf(id), 'utf8')));
		yield* Option.isNone(saved) ? Effect.logWarning(`Opening a chat failed: ${fileOf(id)} is not a chat`) : Effect.void;
		return saved;
	}, Effect.catch(error => Effect.logWarning('Opening a chat failed:', Cause.fail(error)).pipe(Effect.andThen(Effect.succeedNone))));

	const remove = Effect.fn('Chats.remove')(function* (id: string) {
		entries = without(id);
		// A save that had begun would write the file, and the list, again.
		yield* turn.withPermit(Effect.suspend(() => {
			entries = without(id);
			return saveList.pipe(Effect.andThen(removeFile(id)));
		}));
	});

	return { get entries() { return entries; }, save, read, remove };
});
export type Chats = Effect.Success<ReturnType<typeof makeChats>>;
