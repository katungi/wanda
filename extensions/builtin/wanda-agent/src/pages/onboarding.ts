// The setup page: choose an agent, then a look.
import type { AgentInfo } from '../agents.ts';
import type { OnboardingMessage, ToOnboardingPage } from '../messages.ts';
import { choiceAfterLook, usable } from './agent-choice.ts';
import { agentMark, app, h, media } from './elements.ts';
import { connect, hear } from './host.ts';

type Look = Extract<OnboardingMessage, { type: 'look' }>['look'];

const { post, saved, save } = connect<OnboardingMessage, { readonly step: number }>();
let step = saved?.step ?? 0, folder = true, looked = false, all = false;
let agents: ReadonlyArray<AgentInfo> = [];
let chosen: string | undefined, look: string | undefined;

function go(to: number) {
	step = to;
	save({ step });
	draw();
}

// The agent

function status(agent: AgentInfo) {
	if (!agent.installed) { return 'Not installed'; }
	if (agent.outdated) { return 'Update needed'; }
	if (agent.signedIn === undefined) { return 'Installed'; }
	return agent.signedIn ? `Signed in${agent.account ? ` · ${agent.account}` : ''}` : 'Sign in needed';
}

function choose(agent: AgentInfo) {
	chosen = agent.id;
	if (usable(agent)) { post('agent', { id: agent.id }); }
}

/** What is left to do before the chosen agent works. */
function setup(agent: AgentInfo | undefined) {
	const login = usable(agent);
	const command = login ? agent?.login : agent?.install;
	if (!agent || !command || (login && agent.signedIn !== false)) { return h('div.setup.none'); }
	const text = login ? `Sign in to ${agent.name} with your own account. Wanda never sees your password.` : agent.outdated ? `${agent.name} is too old to work with Wanda. Update it with:` : `Install ${agent.name} with its own installer:`;
	const start = () => { post('run', { id: agent.id, login }); };
	return h('div.setup', null, h('p', null, text),
		login && agent.signIn ? h('button.secondary', { onclick: start }, `Sign In to ${agent.name}`) : h('div.command', null, h('code', null, command), h('button.secondary', { onclick: start }, 'Run in Terminal')),
		h('button.link', { onclick: () => { post('refresh'); } }, 'Check Again'));
}

function agentRow(agent: AgentInfo) {
	const current = agent.id === chosen;
	return h(`button.agent${current ? '.chosen' : ''}${agent.installed ? '' : '.absent'}`, { role: 'radio', 'aria-checked': String(current), 'data-focus': agent.id, onclick: () => { choose(agent); draw(); } },
		agentMark(agent.id), h('span.agent-text', null, h('span.agent-name', null, agent.name), h('span.agent-plan', null, agent.plan)), h(`span.agent-status${agent.signedIn ? '.ok' : ''}`, null, status(agent)));
}

/** The ready ones first, then what needs the least work. */
function rank(agent: AgentInfo) {
	if (usable(agent)) { return agent.signedIn === false ? 1 : 0; }
	return agent.outdated ? 2 : 3;
}
function agentStep() {
	const sorted = agents.toSorted((a, b) => rank(a) - rank(b));
	const agent = agents.find(({ id }) => id === chosen);
	// The ones that are not installed wait behind a row, unless there is nothing else to pick.
	const shown = all || !agents.some(usable) ? sorted : sorted.filter(entry => entry.installed || entry === agent);
	return [
		h('h1', null, 'Which agent do you use?'),
		h('p.lead', null, 'Wanda works with the subscription you already have. You can switch agents in any chat.'),
		agents.length ? h('div.agents', { role: 'radiogroup' }, shown.map(agentRow), shown.length < sorted.length && h('button.agent.more', { onclick: () => { all = true; draw(); } }, `Show ${sorted.length - shown.length} More`))
			: h('p.lead', null, 'Looking for agents on your computer'),
		setup(agent),
		h('div.buttons', null, h('button.link', { onclick: () => { go(1); } }, 'Skip for Now'), h('button.primary', { onclick: () => { go(1); }, disabled: !usable(agent) }, 'Continue')),
	];
}

// The look

const looks: ReadonlyArray<readonly [Look, string]> = [['dark', 'Dark'], ['light', 'Light'], ['system', 'Match System']];

const lines = (count: number) => Array.from({ length: count }, () => h('b'));
const pane = (side: string) => h(`div.pane.${side}`, null, h('i.side'), h('i.editor', null, lines(4)), h('i.chat', null, lines(2)));
function preview(kind: Look) {
	return h(`div.preview.${kind}`, null, kind === 'system' ? [pane('dark'), pane('light')] : pane(kind));
}

function lookStep() {
	return [
		h('h1', null, 'Make it yours'),
		h('p.lead', null, 'Pick a look, and bring over your settings, shortcuts and extensions.'),
		h('div.looks', { role: 'radiogroup' }, looks.map(([id, name]) => h(`button.look${look === id ? '.chosen' : ''}`, { role: 'radio', 'aria-checked': String(look === id), 'data-focus': id, onclick: () => { look = id; post('look', { look: id }); draw(); } }, preview(id), h('span', null, name)))),
		h('div.import', null, h('div', null, h('div.agent-name', null, 'Coming from another editor?'), h('div.agent-plan', null, 'Import from VS Code, Cursor or VSCodium.')), h('button.secondary', { onclick: () => { post('import'); } }, 'Import Settings')),
		h('div.buttons', null, h('button.link', { onclick: () => { go(0); } }, 'Back'), h('button.primary', { onclick: () => { post('done', { openFolder: !folder }); } }, folder ? 'Start Building' : 'Open a Folder')),
		!folder && h('button.link.later', { onclick: () => { post('done'); } }, 'Finish Without a Folder'),
	];
}

function draw() {
	const focus = document.activeElement instanceof HTMLElement ? document.activeElement.dataset['focus'] : undefined;
	const same = app.querySelector('main')?.dataset['step'] === String(step);
	app.replaceChildren(h(`main${same ? '' : '.enter'}`, { 'data-step': String(step) }, h('img.mark', { src: `${media}/wanda.svg`, alt: '' }), step ? lookStep() : agentStep()));
	if (focus) { app.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)?.focus(); }
}

hear<ToOnboardingPage>(message => {
	if (message.type === 'state') {
		({ look, folder } = message);
		chosen ??= message.agent;
	} else {
		const choice = choiceAfterLook({ chosen, looked, agents }, message.agents);
		if (choice) { choose(choice); }
		looked = true;
	}
	({ agents } = message);
	draw();
});
draw();
post('ready');
