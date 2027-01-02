// What the composer suggests: files after an @, and the agent's commands after a / at the start.
import type { ToChatPage } from '../../messages.ts';
import { attach, composer, insert, isAttached } from './composer.ts';
import { icon } from './icons.ts';
import { closeMenu, menuRow, openMenu, openedMenu } from './menu.ts';
import { input } from './pickers.ts';
import { chat, post } from './store.ts';

/** The @ text the cursor is in, while its files are looked up. */
let mention: { readonly query: string; readonly from: number; readonly to: number } | undefined;

function show(rows: ReadonlyArray<Omit<Parameters<typeof menuRow>[0], 'active'>>) {
	if (rows.length) {
		openMenu('suggestions', composer, () => rows.map((row, i) => menuRow({ ...row, active: i === 0, run: () => { row.run(); closeMenu(); } })));
	} else if (openedMenu() === 'suggestions') {
		closeMenu();
	}
}

function suggest() {
	const before = input.value.slice(0, input.selectionStart);
	const command = /^\/([\w:-]*)$/.exec(before)?.[1]?.toLowerCase(), query = /(?:^|\s)@([^\s@]*)$/.exec(before)?.[1];
	mention = query === undefined ? undefined : { query, from: before.length - query.length - 1, to: before.length };
	if (query !== undefined) {
		post('search', { query });
	} else if (command === undefined) {
		show([]);
	} else {
		const at = ({ name }: { readonly name: string }) => name.toLowerCase().indexOf(command);
		show(chat.commands.filter(entry => at(entry) >= 0).toSorted((a, b) => at(a) - at(b)).slice(0, 50)
			.map(({ name, description }) => ({ label: `/${name}`, detail: description, run: () => { insert(0, before.length, `/${name}`); } })));
	}
}
input.addEventListener('input', suggest);

export function suggestFiles({ query, files }: Extract<ToChatPage, { type: 'files' }>) {
	if (mention?.query !== query) { return; }
	const { from, to } = mention;
	show(files.map(({ uri, name, path }) => ({
		label: name, detail: path.slice(0, -name.length - 1), icon: icon('file'),
		run: () => {
			if (!isAttached(uri)) { attach({ uri, name, mention: `@${path}` }); }
			insert(from, to, `@${path}`);
		},
	})));
}
