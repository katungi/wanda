// What the user chooses for the chat: its mode, its agent and model, and the other options of the agent.
import { withValue } from '../../pickers.ts';
import type { Choice, Picker } from '../../pickers.ts';
import { h } from '../elements.ts';
import { agentIcon, icon } from './icons.ts';
import { closeMenu, menuRow, menuSearch, toggleMenu } from './menu.ts';
import { chat, post } from './store.ts';
import type { State } from './store.ts';

/** The message that is written. It is here because a choice gives the cursor back to it. */
export const input = h('textarea.input', { rows: 1, spellcheck: false, 'aria-label': 'Message' });
export const modeButton = h('button.pill.mode', { onclick: () => { toggleMenu('mode', modeButton, modeMenu); } });
export const modelButton = h('button.ghost.model', { onclick: showModels });
export function showModels() {
	toggleMenu('model', modelButton, modelMenu);
}

const modelPicker = () => chat.state.options.find(option => option.category === 'model');
const current = (picker: Picker | undefined) => picker?.values.find(({ value }) => value === picker.value);

export function drawPickers() {
	const { agent, mode } = chat.state;
	const model = current(modelPicker())?.name, chosen = current(mode);
	modeButton.hidden = !chosen;
	if (chosen) {
		modeButton.replaceChildren(h('span', null, chosen.name), icon('down'));
		modeButton.title = `${chosen.description ?? chosen.name} (Shift+Tab)`;
	}
	modelButton.replaceChildren(agentIcon(agent?.id), h('span', null, model?.replace(/ \(recommended\)$/i, '') ?? agent?.name ?? 'Choose an Agent'), icon('down'));
	modelButton.title = agent ? `${agent.name}${model ? `, ${model}` : ''}${agent.update ? ' (Update Available)' : ''}` : 'Choose an agent';
	modelButton.classList.toggle('behind', !!agent?.update);
}

/** Shown at once; the agent's answer follows. */
function choose({ id }: Picker, value: string) {
	const { options, mode } = chat.state;
	chat.state = { ...chat.state, options: withValue(options, id, value), mode: mode && withValue([mode], id, value)[0] };
	post('configure', { id, value });
	drawPickers();
}
export function nextMode() {
	const { mode } = chat.state;
	const next = mode && (mode.values[mode.values.findIndex(({ value }) => value === mode.value) + 1] ?? mode.values[0]);
	if (next) { choose(mode, next.value); }
}

function choiceRow(picker: Picker, { value, name, description }: Choice) {
	return menuRow({ label: name, detail: description, current: value === picker.value, run: () => { choose(picker, value); closeMenu(); input.focus(); } });
}
function modeMenu() {
	const { mode } = chat.state;
	return mode ? mode.values.map(choice => choiceRow(mode, choice)) : [];
}

function agentButton({ id, name }: State['agents'][number]) {
	const own = id === chat.state.agent?.id;
	return h(`button.agent${own ? '.current' : ''}`, { title: chat.items.length && !own ? `Start a new chat with ${name}` : name, onclick: () => { post('agent', { id }); closeMenu(); } }, agentIcon(id), h('span', null, name));
}
function setting(option: Picker) {
	const select = h('select', { onchange: () => { choose(option, select.value); } }, option.values.map(({ value, name }) => h('option', { value }, name)));
	select.value = option.value ?? '';
	return h('label.menu-setting', null, h('span', null, option.name), h('span.grow'), select);
}
/** An old agent lists only the models it knows, which looks as if there were no others. */
function updateNotice({ name, update }: NonNullable<State['agent']>) {
	return update && h('div.menu-update', null, h('div', null, h('div', null, `${name} ${update.to} is out`), h('div.menu-detail', null, `You have ${update.from}, which can lack the latest models`)), h('span.grow'),
		h('button.secondary.small', { title: update.command, onclick: () => { closeMenu(); post('update'); } }, 'Update'));
}
function modelMenu() {
	const { agent, agents, options, progress } = chat.state;
	const parts: Array<HTMLElement> = [h('div.agents', null, agents.filter(({ installed, id }) => installed || id === agent?.id).map(agentButton),
		h('button.agent', { title: 'Set Up Agents', onclick: () => { closeMenu(); post('setup'); } }, icon('plus'), h('span', null, 'Add')))];
	const notice = agent && updateNotice(agent);
	if (notice) { parts.push(h('div.menu-section'), notice); }
	const model = modelPicker();
	if (model) {
		const rows = model.values.map(choice => ({ text: `${choice.name} ${choice.description ?? ''}`, element: choiceRow(model, choice) }));
		parts.push(h('div.menu-section'));
		if (rows.length > 8) { parts.push(menuSearch(rows, 'Search models')); }
		parts.push(h('div.menu-models', null, rows.map(row => row.element)));
	} else if (agent) {
		parts.push(h('div.menu-empty.shimmer', null, progress || 'Models appear once the agent starts'));
	}
	const others = options.filter(option => option.category !== 'model' && option.values.length > 1);
	return others.length ? [...parts, h('div.menu-section'), ...others.map(setting)] : parts;
}
