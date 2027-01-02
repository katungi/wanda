import path from 'node:path';
import { Effect } from 'effect';
import { workspace } from 'vscode';
import { editor } from './editor.ts';

/** How well a file fits, the lower the better. Infinite for one that does not. */
function score(name: string, text: string) {
	const lower = name.toLowerCase(), base = lower.slice(lower.lastIndexOf('/') + 1);
	if (base.startsWith(text)) {
		return base.length;
	}
	if (base.includes(text)) {
		return 200 + base.length;
	}
	if (lower.includes(text)) {
		return 400 + lower.length;
	}
	let at = -1;
	for (const letter of text) {
		at = lower.indexOf(letter, at + 1);
		if (at < 0) {
			return Infinity;
		}
	}
	return 800 + lower.length;
}

/** Finds the files of the workspace that a message can mention. */
export const makeFileSearch = Effect.gen(function* () {
	const files = yield* editor(() => workspace.findFiles('**/*', '**/{node_modules,.git,target,dist,out,build}/**', 20_000)).pipe(
		Effect.map(found => found.map(uri => ({ uri, name: workspace.asRelativePath(uri, false) }))),
		Effect.cachedWithTTL('15 seconds'));
	return Effect.fn('FileSearch.search')(function* (query: string) {
		const text = query.toLowerCase();
		return (yield* files).map(({ uri, name }) => ({ uri, name, score: score(name, text) })).filter(each => each.score < Infinity)
			.toSorted((a, b) => a.score - b.score).slice(0, 12).map(({ uri, name }) => ({ uri: uri.toString(), path: name, name: path.basename(name) }));
	});
});
export type FileSearch = Effect.Success<typeof makeFileSearch>;
