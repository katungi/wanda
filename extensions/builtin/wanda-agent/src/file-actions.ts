// What the chat does with files and links in the editor.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Option, Schema } from 'effect';
import { Position, Range, Uri, env, window } from 'vscode';
import { editor, execute } from './editor.ts';
import { file } from './files.ts';
import type { FileName, Selection } from './messages.ts';
import type { Thread } from './thread.ts';

const decodeOriginal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ thread: Schema.String, file: Schema.String })));
/** The scheme of a file as it was before a chat edited it. */
export const originalScheme = 'wanda-original';

/** The text of a file before the chat's first edit, for the diff. */
export const originalText = (uri: Uri, threads: ReadonlyMap<string, Thread>) =>
	Option.getOrUndefined(Option.map(decodeOriginal(uri.query), ({ thread, file: name }) => threads.get(thread)?.changes.before(name))) ?? '';

/** Opens a link of the chat: a page, or a file with or without a line. */
export const openLink = Effect.fnUntraced(function* (href: string, cwd: string | undefined) {
	if (/^(https?|mailto):/i.test(href)) {
		yield* editor(() => env.openExternal(Uri.parse(href)));
		return;
	}
	const [, name = '', line] = /^(.*?)(?:[:#]L?(\d+)(?:[-:].*)?)?$/s.exec(href.startsWith('file:') ? Uri.parse(href).fsPath + (/#.*/.exec(href)?.[0] ?? '') : href) ?? [];
	const target = path.resolve(cwd ?? '/', name.replace(/^~(?=\/)/, os.homedir()));
	const stat = yield* file(() => fs.promises.stat(target)).pipe(Effect.option);
	if (Option.isNone(stat)) {
		return;
	}
	if (stat.value.isFile()) {
		const position = new Position(Math.max(0, (Number(line) || 1) - 1), 0);
		yield* editor(() => window.showTextDocument(Uri.file(target), { preview: true, ...(line && { selection: new Range(position, position) }) }));
	} else if (cwd && !path.relative(cwd, target).startsWith('..')) {
		yield* execute('revealInExplorer', Uri.file(target));
	}
});

/** Shows what the chat changed in each file. */
export const review = Effect.fnUntraced(function* ({ id, changes }: Thread, files: ReadonlyArray<string>, cwd: string | undefined) {
	for (const each of files) {
		if (changes.before(each) !== undefined) {
			const original = Uri.from({ scheme: originalScheme, path: each, query: JSON.stringify({ thread: id, file: each, n: Date.now() }) });
			yield* execute('vscode.diff', original, Uri.file(each), `${path.basename(each)} (Chat Changes)`, { preview: files.length === 1 });
		} else {
			yield* openLink(each, cwd);
		}
	}
});

/** Asks first if that would also undo what someone else changed. */
export const undo = Effect.fnUntraced(function* (thread: Thread, files: ReadonlyArray<string>) {
	const conflicts = yield* thread.changes.conflicts(files);
	if (conflicts.length) {
		const names = conflicts.map(conflict => path.basename(conflict)).join(', ');
		const answer = yield* editor(() => window.showWarningMessage(`${names} also changed outside this chat.`, { modal: true, detail: 'Undoing restores the text from before the agent’s first edit, so those other changes are lost.' }, 'Undo Anyway'));
		if (answer !== 'Undo Anyway') {
			return;
		}
	}
	yield* thread.undo(files);
});

/** The file in front, unless it is not one on disk. */
export function activeFile(): FileName | undefined {
	const uri = window.activeTextEditor?.document.uri;
	return uri?.scheme === 'file' ? { uri: uri.toString(), name: path.basename(uri.fsPath) } : undefined;
}

/** The selected lines of that file. */
export function activeSelection(): Selection | undefined {
	const active = window.activeTextEditor, name = activeFile();
	if (!active || !name || active.selection.isEmpty) {
		return undefined;
	}
	const { document, selection: { start, end } } = active;
	const last = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
	const lines = new Range(start.line, 0, last - 1, document.lineAt(last - 1).text.length);
	return { ...name, range: `${start.line + 1}-${last}`, text: document.getText(lines) };
}
