// The messages. Each row keeps its element, so streaming draws only what changed.
import type { Item, ToolItem } from '../../items.ts';
import { h } from '../elements.ts';
import { withCalls } from './calls.ts';
import { disclosure } from './disclosure.ts';
import { icon } from './icons.ts';
import { markdown } from './markdown.ts';
import { showModels } from './pickers.ts';
import { keepUp, list } from './scroll.ts';
import { chat, post, retry } from './store.ts';
import { picture, plural, rangeName } from './text.ts';
import { drawTool, toolBody, toolTitle, unfinished } from './tool.ts';

/** A message of the user and all that follows it, a run of steps that fold into one, or an item. They name items by index. */
type Row = { readonly key: string } & (
	| { readonly is: 'turn'; readonly rows: Array<Row> }
	| { readonly is: 'group'; readonly items: ReadonlyArray<number> }
	| { readonly is: 'item'; readonly item: number }
	| { readonly is: 'status'; readonly text: string }
);
interface View {
	readonly element: HTMLElement;
	/** What it shows that no item tells: how many items are in the group, or the text of the status. */
	shows?: number | string;
	/** The text of a reply. It stays while the reply grows, so a selection in it does too. */
	markdown?: HTMLElement;
}
const views = new Map<string, View>();
export const forgetViews = () => { views.clear(); list.replaceChildren(); };

/** Reading and searching. Runs of it fold into one row. */
const explores = (item: Item | undefined) => item?.k === 'tool' && !item.ask && !item.rejected && ['read', 'search', 'fetch'].includes(item.kind);

/** Whether the last item already shows that the agent works. */
function showsWork(item: Item | undefined) {
	return item?.k === 'text' || (item?.k === 'thought' && !item.end) || (item?.k === 'tool' && unfinished(item));
}

function layOut() {
	const { items, state } = chat;
	const rows: Array<Row> = [];
	let into = rows;
	for (let i = 0; i < items.length; i++) {
		if (items[i]?.k === 'user') {
			into = [];
			rows.push({ is: 'turn', key: `turn${i}`, rows: into });
		}
		const group: Array<number> = [];
		while (explores(items[i]) || (items[i]?.k === 'thought' && explores(items[i + 1]))) { group.push(i++); }
		if (group.length) {
			into.push({ is: 'group', key: `group${group[0]}`, items: group });
			i--;
		} else {
			into.push({ is: 'item', key: `item${i}`, item: i });
		}
	}
	if (state.running && !state.waiting && items.length && !showsWork(items.at(-1))) { into.push({ is: 'status', key: 'status', text: state.progress || 'Working' }); }
	return rows;
}

/** `changed` names the items that did. */
export function drawTranscript(changed: ReadonlySet<number> | 'all') {
	const used = new Set<string>();
	const isStale = (item: number) => changed === 'all' || changed.has(item);
	const place = (parent: HTMLElement, rows: ReadonlyArray<Row>) => {
		for (const [at, row] of rows.entries()) {
			const known = views.get(row.key), view: View = known ?? { element: h(row.is === 'turn' ? 'section.turn' : 'div.row') };
			views.set(row.key, view);
			used.add(row.key);
			if (row.is === 'turn') {
				place(view.element, row.rows);
			} else if (row.is === 'status') {
				if (view.shows !== row.text) { view.element.replaceChildren(h('div.status.shimmer', null, row.text)); }
				view.shows = row.text;
			} else if (row.is === 'group') {
				if (view.shows !== row.items.length || row.items.some(isStale)) { drawGroup(view.element, row.key, row.items); }
				view.shows = row.items.length;
			} else if (!known || isStale(row.item)) {
				const item = chat.items[row.item];
				if (item) { drawItem(view, item, row.key); }
			}
			if (parent.children[at] !== view.element) { parent.insertBefore(view.element, parent.children[at] ?? null); }
		}
		while (parent.children.length > rows.length) { parent.lastElementChild?.remove(); }
	};
	place(list, layOut());
	for (const key of views.keys()) { if (!used.has(key)) { views.delete(key); } }
	keepUp();
}

function drawGroup(element: HTMLElement, key: string, group: ReadonlyArray<number>) {
	const tools = group.values().map(index => chat.items[index]).filter(item => item?.k === 'tool').toArray();
	const working = tools.findLast(unfinished), [first] = tools;
	if (working) {
		element.replaceChildren(disclosure(key, toolTitle(working), () => steps(tools), true));
	} else if (first && tools.length === 1) {
		element.replaceChildren(disclosure(key, h('span.verb', null, toolTitle(first)), () => toolBody(first)));
	} else {
		element.replaceChildren(disclosure(key, `Explored ${explored(tools)}`, () => steps(tools)));
	}
}
const steps = (tools: ReadonlyArray<ToolItem>) => h('div.steps', null, tools.map(tool => disclosure(`tool${tool.id}`, toolTitle(tool), () => toolBody(tool))));
function explored(tools: ReadonlyArray<ToolItem>) {
	const of = (kind: string) => tools.filter(tool => tool.kind === kind);
	const files = new Set(of('read').map(tool => tool.locations?.[0]?.path ?? tool.title));
	const counts: ReadonlyArray<readonly [number, string]> = [[files.size, 'file'], [of('search').length, 'search'], [of('fetch').length, 'page']];
	return counts.flatMap(([count, word]) => count ? [plural(count, word)] : []).join(', ');
}

function drawItem(view: View, item: Item, key: string) {
	const { element } = view;
	switch (item.k) {
		case 'user':
			element.className = 'row user';
			element.replaceChildren(h('div.bubble', null,
				item.images.length > 0 && h('div.thumbs', null, item.images.map(picture)),
				item.files.length > 0 && h('div.chips', null, item.files.map(file => h('button.chip', { onclick: () => { post('open', { href: file.uri + (file.range ? `#L${file.range}` : '') }); } }, icon('file'), rangeName(file)))),
				h('div.bubble-text', null, withCalls(item.text))));
			break;
		case 'text':
			if (!view.markdown) {
				view.markdown = h('div.markdown');
				element.append(view.markdown);
			}
			markdown(view.markdown, item.text);
			break;
		case 'thought':
			element.replaceChildren(disclosure(key, item.end ? `Thought for ${Math.max(1, Math.round((item.end - (item.start ?? item.end)) / 1000))}s` : 'Thinking', () => {
				const body = h('div.markdown.thought');
				markdown(body, item.text);
				return body;
			}, !item.end));
			break;
		case 'plan': {
			const done = item.entries.filter(entry => entry.status === 'completed').length;
			element.replaceChildren(h('div.card.plan', null, h('div.card-head', null, h('span', null, 'To-dos'), h('span.dim', null, `${done} of ${item.entries.length}`)),
				h('ul', null, item.entries.map(entry => h(`li.${entry.status ?? 'pending'}`, null, h('span.tick', null, entry.status === 'completed' && icon('check')), h('span', null, entry.content))))));
			break;
		}
		case 'note':
			element.replaceChildren(h('div.note', null, item.text));
			break;
		case 'error':
			element.replaceChildren(errorCard(item));
			break;
		case 'tool':
			drawTool(element, item, key);
			break;
	}
}

function errorCard({ text, reason }: Extract<Item, { k: 'error' }>) {
	const { agent } = chat.state;
	const name = agent?.name ?? 'The agent';
	const [first, ...rest] = text.split('\n');
	const title = { auth: `${name} needs you to sign in`, missing: `${name} is not ready`, other: `${name} ran into a problem` }[reason];
	const aboutModel = /\bmodel\b/i.test(text);
	return h('div.card.error', null, h('div.error-title', null, title), h('div.error-text', null, first), rest.length > 0 && h('pre.output', null, rest.join('\n')),
		h('div.actions', null,
			reason === 'auth' && agent?.login && h('button.primary', { onclick: () => { post('login'); } }, 'Sign In'),
			reason === 'missing' && h('button.primary', { onclick: () => { post('setup'); } }, 'Set Up Agents'),
			reason === 'other' && aboutModel && agent?.update && h('button.primary', { title: agent.update.command, onclick: () => { post('update'); } }, `Update ${name}`),
			h('button.secondary', { onclick: retry }, 'Try Again'),
			(reason === 'auth' || aboutModel) && h('button.secondary', { onclick: showModels }, 'Choose Another Model')));
}
