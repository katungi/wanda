// Scrolling follows the reply until the user scrolls away.
import { h } from '../elements.ts';
import { icon } from './icons.ts';

export const list = h('div.list', { role: 'log' });
export const scroller = h('div.scroller', null, list);
export const jump = h('button.jump', { title: 'Scroll to Bottom', onclick: () => { follow(); keepUp(); } }, icon('down'));

let following = true, lastTop = 0;
/** Follows again from the next change on. */
export const follow = () => { following = true; };
/** After a change. */
export const keepUp = () => { if (following) { scroller.scrollTop = scroller.scrollHeight; } };

scroller.addEventListener('scroll', () => {
	// Only scrolling up lets go; the composer growing also moves the end away.
	if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40) { following = true; } else if (scroller.scrollTop < lastTop) { following = false; }
	lastTop = scroller.scrollTop;
	jump.classList.toggle('shown', !following);
}, { passive: true });
new ResizeObserver(keepUp).observe(scroller);
