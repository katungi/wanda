import { h } from '../elements.ts';
import type { Child } from '../elements.ts';
import { icon } from './icons.ts';

/** What the user opened, or closed if it starts open. An element that is drawn again keeps it. */
export const expanded = new Set<string>();
export const toggle = (key: string) => { if (!expanded.delete(key)) { expanded.add(key); } };

/** A quiet one-line row that opens to show `body()`. */
export function disclosure(key: string, label: Child | ReadonlyArray<Child>, body: () => Element, busy = false) {
	const head = h('button.line', { onclick: () => { toggle(key); show(); } }, h(busy ? 'span.shimmer' : 'span', null, label), icon('right'));
	const element = h('div.disclosure');
	const show = () => {
		const open = expanded.has(key);
		head.ariaExpanded = String(open);
		element.classList.toggle('open', open);
		element.replaceChildren(head, ...(open ? [body()] : []));
	};
	show();
	return element;
}
