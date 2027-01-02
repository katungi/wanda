// The one menu that can be open, its rows, and the keys that move in it.
import { app, h } from '../elements.ts';
import { icon } from './icons.ts';

type Name = 'suggestions' | 'mode' | 'model' | 'history';
type Build = () => ReadonlyArray<HTMLElement>;
let menu: { readonly name: Name; readonly anchor: HTMLElement; readonly element: HTMLElement; readonly build: Build } | undefined;

export const openedMenu = () => menu?.name;

export function closeMenu() {
	menu?.element.remove();
	menu?.anchor.classList.remove('open');
	menu = undefined;
}

export function openMenu(name: Name, anchor: HTMLElement, build: Build) {
	closeMenu();
	const element = h('div.menu', { role: 'menu' }, build());
	app.append(element);
	menu = { name, anchor, element, build };
	const box = anchor.getBoundingClientRect(), above = box.top, below = innerHeight - box.bottom;
	const { style } = element;
	style.maxHeight = `${Math.min(380, Math.max(above, below) - 16)}px`;
	if (above > below) { style.bottom = `${innerHeight - box.top + 6}px`; } else { style.top = `${box.bottom + 6}px`; }
	if (name === 'suggestions') {
		style.left = `${box.left}px`;
		style.width = `${box.width}px`;
		style.maxWidth = 'none';
	} else {
		style.left = `${Math.max(8, Math.min(box.left, innerWidth - element.offsetWidth - 8))}px`;
		anchor.classList.add('open');
	}
	element.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
	element.querySelector('input')?.focus();
}
export function toggleMenu(name: Name, anchor: HTMLElement, build: Build) {
	if (menu?.name === name) { closeMenu(); } else { openMenu(name, anchor, build); }
}
/** Builds the open menu again, at the place it was scrolled to. */
export function redrawMenu() {
	if (!menu) { return; }
	const { name, anchor, element: { scrollTop }, build } = menu;
	openMenu(name, anchor, build);
	menu.element.scrollTop = scrollTop;
}

addEventListener('mousedown', ({ target }) => { if (menu && target instanceof Node && !menu.element.contains(target) && !menu.anchor.contains(target)) { closeMenu(); } });
addEventListener('blur', () => { if (menu?.name !== 'suggestions') { closeMenu(); } });
addEventListener('resize', closeMenu);

/** Moves in the open menu or picks its row. Returns whether the key was for it. */
export function menuKey(event: KeyboardEvent) {
	const rows = [...menu?.element.querySelectorAll<HTMLElement>('.menu-row') ?? []].filter(row => !row.hidden);
	const active = rows.find(row => row.classList.contains('active'));
	if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
		event.preventDefault();
		const at = active ? rows.indexOf(active) : -1;
		const next = event.key === 'ArrowDown' ? rows[at + 1] ?? rows[0] : rows[at - 1] ?? rows.at(-1);
		active?.classList.remove('active');
		next?.classList.add('active');
		next?.scrollIntoView({ block: 'nearest' });
		return true;
	}
	const picked = active ?? rows[0];
	if (picked && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
		event.preventDefault();
		picked.click();
		return true;
	}
	return false;
}

interface MenuRow {
	readonly label: string;
	readonly run: () => void;
	readonly detail?: string | undefined;
	readonly title?: string;
	readonly icon?: Element;
	readonly current?: boolean;
	readonly active?: boolean;
	readonly extra?: Element;
}
export function menuRow({ label, detail, title, icon: mark, current, active, run, extra }: MenuRow) {
	const row = h(`div.menu-row${current ? '.current' : ''}${active ? '.active' : ''}`, {
		role: 'menuitem', title: title ?? detail, onclick: run,
		onmousemove: () => {
			// A recent chat is such a row outside a menu. It has no keys, so nothing to follow the pointer.
			const own = row.closest('.menu');
			if (own && !row.classList.contains('active')) {
				own.querySelector('.active')?.classList.remove('active');
				row.classList.add('active');
			}
		},
	}, mark, h('span.menu-label', null, label), detail && h('span.menu-detail', null, detail), h('span.grow'), extra, current && icon('check'));
	return row;
}

/** What a menu says in the place of rows, or above some. */
export const menuHeading = (text: string) => h('div.menu-heading', null, text);

/** A field that hides the rows without its text. */
export function menuSearch(rows: ReadonlyArray<{ readonly element: HTMLElement; readonly text: string }>, placeholder: string) {
	const search = h('input.menu-search', {
		placeholder, spellcheck: false,
		oninput: () => {
			const query = search.value.trim().toLowerCase();
			for (const { element, text } of rows) { element.hidden = !text.toLowerCase().includes(query); }
			const first = rows.find(({ element }) => !element.hidden);
			for (const row of rows) { row.element.classList.toggle('active', row === first); }
		},
		// Gives nothing back: a handler that returns false keeps the key from the field.
		onkeydown: event => { menuKey(event); },
	});
	return search;
}
