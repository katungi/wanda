// The skills and commands that a message names: as chips once it is sent, and marked in the text while it is written.
import { callsIn, splitCalls } from '../../skills.ts';
import { h } from '../elements.ts';
import { icon } from './icons.ts';
import { input } from './pickers.ts';
import { chat } from './store.ts';

const find = (text: string) => callsIn(text, chat.commands.commands, chat.commands.installed);

/** A text with a chip for each skill or command it names. */
export const withCalls = (text: string) => splitCalls(text, find(text)).map(part => typeof part === 'string' ? part
	: h('span.call-chip', { title: part.command?.description }, icon(part.command && !part.command.skill ? 'terminal' : 'skill'), part.name));

// A text field cannot draw a part of its text in another way. This lies over it with the same text in the same place, and the field hides its own.
const marks = h('div.marks', { hidden: true, 'aria-hidden': 'true' });
export const field = h('div.field', null, input, marks);
/** Names the skills that the agent does not have. */
export const notice = h('div.notice', { hidden: true, role: 'status' });

/** Keeps the marks on the text when the field scrolls or changes its size. */
export function syncCalls() {
	if (marks.hidden) { return; }
	marks.style.width = `${input.clientWidth}px`;
	marks.scrollTop = input.scrollTop;
}
input.addEventListener('scroll', syncCalls);

export function drawCalls() {
	const { commands: { commands }, state: { agent } } = chat;
	const found = find(input.value), isMissing = (command: unknown) => !command && commands.length > 0;
	const missing = [...new Set(found.filter(({ command }) => isMissing(command)).map(({ name }) => name))];
	marks.hidden = !found.length;
	field.classList.toggle('marked', found.length > 0);
	if (found.length) {
		// The sign keeps its place, unseen. The last character holds open a line that is still empty.
		marks.replaceChildren(...splitCalls(input.value, found).map(part => typeof part === 'string' ? part
			: h(`span.call${isMissing(part.command) ? '.missing' : ''}`, null, h('span.call-sign', null, part.sign), part.name)), '​');
		syncCalls();
	}
	const text = missing.length ? `${agent?.name ?? 'The agent'} does not have the ${missing.length === 1 ? 'skill' : 'skills'} ${missing.join(', ')}` : '';
	notice.hidden = !text;
	if (notice.textContent !== text) { notice.textContent = text; }
}
