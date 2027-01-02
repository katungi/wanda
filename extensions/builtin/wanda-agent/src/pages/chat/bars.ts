// The bars above the composer: the changed files and the queued messages.
import type { ChangedFile } from '../../changes.ts';
import { h } from '../elements.ts';
import { withCalls } from './calls.ts';
import { expanded, toggle } from './disclosure.ts';
import { icon } from './icons.ts';
import { chat, post } from './store.ts';
import { lineCounts, plural } from './text.ts';

export const changesBar = h('div.changes', { hidden: true }), queueBar = h('div.queue', { hidden: true });

function changeRow(change: ChangedFile) {
	const { path, name, folder } = change;
	const button = (type: 'undo' | 'keep', title: string, disabled: boolean) => h('button.ghost.square', { title, disabled, onclick: event => { event.stopPropagation(); post(type, { path }); } }, icon(type === 'undo' ? 'undo' : 'check'));
	return h('div.change', { onclick: () => { post('review', { path }); }, title: path }, icon('file'), h('span.name', null, name), h('span.dim.folder', null, folder), h('span.grow'), lineCounts(change), button('undo', 'Undo', chat.state.running), button('keep', 'Keep', false));
}

const all = (label: string) => [label, h('span.wide', null, ' All')];
export function drawChanges() {
	const { changes, state } = chat;
	changesBar.hidden = !changes.length;
	if (!changes.length) { return; }
	const open = expanded.has('changes');
	changesBar.replaceChildren(h('div.changes-head', null,
		h('button.line', { ariaExpanded: String(open), onclick: () => { toggle('changes'); drawChanges(); } }, icon(open ? 'down' : 'right'), h('span', null, plural(changes.length, 'File'))), h('span.grow'),
		h('button.ghost', { disabled: state.running, onclick: () => { post('undo'); } }, all('Undo')), h('button.ghost', { onclick: () => { post('keep'); } }, all('Keep')), h('button.secondary.small', { onclick: () => { post('review'); } }, 'Review')));
	if (open) { changesBar.append(h('div.changes-list', null, changes.map(changeRow))); }
}

export function drawQueue() {
	const { queue } = chat.state;
	queueBar.hidden = !queue.length;
	queueBar.replaceChildren(...queue.map((text, index) => h('div.queued', null, h('span.queued-text', null, withCalls(text)), h('button.ghost.small', { onclick: () => { post('sendQueued', { index }); } }, 'Send Now'), h('button.ghost.square', { title: 'Remove', onclick: () => { post('unqueue', { index }); } }, icon('trash')))));
}
