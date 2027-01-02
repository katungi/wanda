// What the composer suggests: files after an @, and the agent's skills and commands after a / or a $.
import type { ToChatPage } from '../../messages.ts';
import { commandGroups, signFor } from '../../skills.ts';
import { h } from '../elements.ts';
import { attach, composer, insert, isAttached } from './composer.ts';
import { icon } from './icons.ts';
import { closeMenu, menuHeading, menuRow, openMenu, openedMenu } from './menu.ts';
import { input } from './pickers.ts';
import { chat, post } from './store.ts';

/** The @ text the cursor is in, while its files are looked up. */
let mention: { readonly query: string; readonly from: number; readonly to: number } | undefined;

type Row = Omit<Parameters<typeof menuRow>[0], 'active'>;
/** The rows can have headings between them. */
function show(rows: ReadonlyArray<Row | HTMLElement>) {
	if (rows.length) {
		const first = rows.find(row => !(row instanceof HTMLElement));
		openMenu('suggestions', composer, () => rows.map(row => row instanceof HTMLElement ? row : menuRow({ ...row, active: row === first, run: () => { row.run(); closeMenu(); } })));
	} else if (openedMenu() === 'suggestions') {
		closeMenu();
	}
}

/** Whether the text before the cursor names a command. The extension hears of the first letter only. */
let naming = false;

/** What the agent has for a / at the start, or for a $ anywhere, which means only its skills. */
function suggestCommands(before: string, sign: '/' | '$', query: string) {
	const { commands, listed } = chat.commands, { agent } = chat.state;
	if (!naming) { post('commands'); }
	if (!commands.length) {
		const text = agent ? `${agent.name} has no skills or commands` : 'Choose an agent to see its skills';
		show(query ? [] : [listed || !agent ? h('div.menu-empty', null, text) : h('div.menu-empty.shimmer', null, 'Loading skills and commands')]);
		return;
	}
	const from = before.length - query.length - 1;
	show(commandGroups(commands, query, sign === '$').flatMap(group => [menuHeading(group.name), ...group.commands.map((command): Row => ({
		label: command.name, detail: command.description, icon: icon(command.skill ? 'skill' : 'terminal'),
		...command.source && { extra: h('span.menu-source', null, command.source) },
		run: () => { insert(from, before.length, signFor(command, sign, commands)); },
	}))]));
}

function suggest() {
	const before = input.value.slice(0, input.selectionStart);
	const [, slash, dollar] = /^\/\$?([\w.:-]*)$|(?:^|\s)\$([\w.:-]*)$/.exec(before) ?? [], query = /(?:^|\s)@([^\s@]*)$/.exec(before)?.[1];
	mention = query === undefined ? undefined : { query, from: before.length - query.length - 1, to: before.length };
	if (query !== undefined) {
		post('search', { query });
	} else if (slash !== undefined) {
		suggestCommands(before, '/', slash);
	} else if (dollar === undefined) {
		show([]);
	} else {
		suggestCommands(before, '$', dollar);
	}
	naming = (slash ?? dollar) !== undefined;
}
/** Lists the commands again if they are being listed. */
export function refreshSuggestions() {
	if (naming && openedMenu() === 'suggestions') { suggest(); }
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
