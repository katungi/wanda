// A step of the agent: an edit, a command or any other tool, and the question whether it may.
import type { ToolItem } from '../../items.ts';
import { h } from '../elements.ts';
import { disclosure, expanded, toggle } from './disclosure.ts';
import { icon } from './icons.ts';
import { post } from './store.ts';
import { baseName, lineCounts, plural } from './text.ts';

const titles: Readonly<Record<string, string>> = { read: 'Read file', search: 'Search', fetch: 'Fetch page', execute: 'Run command', edit: 'Edit file', delete: 'Delete file', think: 'Think' };
export const toolTitle = (tool: ToolItem) => tool.title || (titles[tool.kind] ?? 'Use tool');
export const toolBody = (tool: ToolItem) => h('pre.output', null, tool.output || (tool.status === 'completed' ? 'No output' : 'Waiting for output'));
/** The page's own copy: the one in src/items.ts would bring Effect along. */
export const unfinished = ({ status }: ToolItem) => status === 'pending' || status === 'in_progress';

function outcome({ rejected, status }: ToolItem) {
	if (rejected) { return h('span.dim', null, 'Declined'); }
	if (status === 'cancelled') { return h('span.dim', null, 'Stopped'); }
	return status === 'failed' && h('span.bad', null, 'Failed');
}

/** The agent's answers, the ones that allow it first. One of a kind we do not know comes last. */
const answers = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];
const rank = (kind: string) => answers.includes(kind) ? answers.indexOf(kind) : answers.length;
function permission({ id, ask }: ToolItem) {
	const options = ask?.toSorted((a, b) => rank(a.kind) - rank(b.kind));
	return options && h('div.ask', null, options.map((option, i) => h(i === 0 && option.kind.startsWith('allow') ? 'button.primary' : 'button.secondary', { onclick: () => { post('answer', { id, option: option.id }); } }, option.name)));
}

type Diff = ToolItem['diffs'][number];
const lineClass = { '+': 'add', '-': 'del', ' ': 'same' };
const diffView = ({ lines }: Diff) => h('div.diff', null, h('div.diff-lines', null, lines.map(line => line.t === '@' ? h('div.gap') : h(`div.${lineClass[line.t]}`, null, line.s || ' '))));

function editCard(tool: ToolItem, diff: Diff, key: string, last: boolean) {
	const open = !!tool.ask || !expanded.has(key);
	const review = (event: Event) => { event.stopPropagation(); post('review', { path: diff.path }); };
	const card = h('div.card.edit', null,
		h('div.card-head.clickable', { onclick: () => { toggle(key); card.replaceWith(editCard(tool, diff, key, last)); } },
			icon('file'), h('button.name', { title: diff.path, onclick: review }, baseName(diff.path)), lineCounts(diff), h('span.grow'), outcome(tool), icon(open ? 'down' : 'right')),
		open && diffView(diff), last && permission(tool));
	return card;
}

function commandCard(tool: ToolItem, key: string) {
	const busy = unfinished(tool) && !tool.ask, open = expanded.has(key) || unfinished(tool) || !!tool.ask;
	const card = h('div.card.command', null,
		h('div.card-head.clickable', { onclick: () => { toggle(key); card.replaceWith(commandCard(tool, key)); } },
			icon('terminal'), h(busy ? 'span.command-text.shimmer' : 'span.command-text', { title: tool.command ?? tool.title }, tool.command ?? toolTitle(tool)), outcome(tool), icon(open ? 'down' : 'right')),
		tool.ask && tool.about && h('div.about', null, tool.about),
		open && tool.output && tool.output !== tool.about && h('pre.output', null, tool.output), permission(tool));
	return card;
}

export function drawTool(element: HTMLElement, tool: ToolItem, key: string) {
	if (tool.diffs.length) {
		element.replaceChildren(...tool.diffs.map((diff, i) => editCard(tool, diff, `${key}/${i}`, i === tool.diffs.length - 1)));
	} else if (tool.kind === 'execute' || tool.command) {
		element.replaceChildren(commandCard(tool, key));
	} else {
		const busy = unfinished(tool) && !tool.ask, ended = outcome(tool);
		const steps = tool.steps ? ` · ${plural(tool.steps, 'step')}${busy && tool.step ? ` · ${tool.step}` : ''}` : '';
		element.replaceChildren(disclosure(key, [toolTitle(tool) + steps, ended && ' ', ended], () => toolBody(tool), busy));
		if (tool.ask) { element.append(h('div.card', null, tool.output && h('pre.output', null, tool.output), permission(tool))); }
	}
}
