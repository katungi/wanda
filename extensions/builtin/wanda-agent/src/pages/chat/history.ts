// The chats of this folder, in their menu and in an empty chat.
import { app, h } from '../elements.ts';
import { agentIcon, icon } from './icons.ts';
import { closeMenu, menuRow, menuSearch, openMenu } from './menu.ts';
import { chat, post } from './store.ts';
import type { State } from './store.ts';

/** The menu hangs from the top of the panel. */
export const historyAnchor = h('div.menu-anchor');
export const empty = h('div.empty');

function ago(time: number) {
	const minutes = Math.round((Date.now() - time) / 60_000);
	if (minutes < 1) { return 'now'; }
	if (minutes < 60) { return `${minutes}m`; }
	return minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function historyRow({ id, title, agentId, updated }: State['history'][number]) {
	const remove = h('button.ghost.square', { title: 'Delete', onclick: event => { event.stopPropagation(); row.remove(); post('deleteThread', { id }); } }, icon('trash'));
	const row = menuRow({ label: title || 'Untitled', title, icon: agentIcon(agentId), run: () => { closeMenu(); post('openThread', { id }); }, extra: h('span.menu-end', null, h('span.menu-detail', null, ago(updated)), remove) });
	return row;
}

export function showHistory() {
	openMenu('history', historyAnchor, () => {
		const rows = chat.state.history.map(entry => ({ text: entry.title, element: historyRow(entry) }));
		return rows.length ? [menuSearch(rows, 'Search chats'), ...rows.map(row => row.element)] : [h('div.menu-empty', null, 'Your chats in this folder show up here')];
	});
}

/** An empty chat has the composer on top. Under it is what it needs first, or the recent chats. */
export function drawEmpty() {
	const { items, state: { open, trusted, agent, history } } = chat;
	const isEmpty = !items.length;
	app.classList.toggle('is-empty', isEmpty);
	empty.hidden = !isEmpty;
	if (!isEmpty) { return; }
	const hint = (text: string, label: string, type: 'openFolder' | 'trust' | 'setup') => { empty.replaceChildren(h('div.hint', null, h('p', null, text), h('button.primary', { onclick: () => { post(type); } }, label))); };
	if (!open) {
		hint('Open a folder to start building with your agent.', 'Open Folder', 'openFolder');
	} else if (!trusted) {
		hint('Agents can run commands, so chat needs a folder you trust.', 'Manage Trust', 'trust');
	} else if (!agent) {
		hint('Use the agent you already pay for.', 'Choose Your Agent', 'setup');
	} else if (history.length) {
		empty.replaceChildren(h('div.recent-head', null, h('span', null, 'Recent'), h('button.ghost.small', { onclick: showHistory }, 'View All')), ...history.slice(0, 5).map(historyRow));
	} else {
		empty.replaceChildren();
	}
}
