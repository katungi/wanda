'use strict';
(() => {
	const vscode = acquireVsCodeApi();
	const post = (type, rest) => vscode.postMessage({ type, ...rest });
	const media = document.body.dataset.media;
	const saved = vscode.getState() ?? {};
	let step = saved.step ?? 0, agents = [], chosen, look, folder = true, looked = false, all = false;
	const app = document.getElementById('app');

	function h(selector, props, ...children) {
		const [tag, ...classes] = selector.split('.');
		const element = document.createElement(tag || 'div');
		if (classes.length) { element.className = classes.join(' '); }
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === false) { continue; }
			if (key.startsWith('on')) { element.addEventListener(key.slice(2), value); } else { element.setAttribute(key, value === true ? '' : value); }
		}
		element.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false));
		return element;
	}
	const mark = id => h('span.agent-icon', { style: id.startsWith('custom:') ? undefined : `--icon: url("${media}/agents/${id}.svg")` });
	const status = agent => !agent.installed ? 'Not installed' : agent.outdated ? 'Update needed' : agent.signedIn === false ? 'Sign in needed' : agent.signedIn ? `Signed in${agent.account ? ` · ${agent.account}` : ''}` : 'Installed';
	const usable = agent => agent?.installed && !agent.outdated;
	const go = to => { step = to; vscode.setState({ step }); draw(); };

	function choose(agent) {
		chosen = agent.id;
		if (usable(agent)) { post('agent', { id: agent.id }); }
		draw();
	}

	function setup(agent) {
		if (!agent || (usable(agent) && agent.signedIn !== false)) { return h('div.setup.none'); }
		const login = usable(agent);
		const command = login ? agent.login : agent.install;
		if (!command) { return h('div.setup.none'); }
		return h('div.setup', null, h('p', null, login ? `Sign in to ${agent.name} with your own account. Wanda never sees your password.` : agent.outdated ? `${agent.name} is too old to work with Wanda. Update it with:` : `Install ${agent.name} with its own installer:`),
			login && agent.signIn ? h('button.secondary', { onclick: () => post('run', { id: agent.id, login }) }, `Sign In to ${agent.name}`)
				: h('div.command', null, h('code', null, command), h('button.secondary', { onclick: () => post('run', { id: agent.id, login }) }, 'Run in Terminal')),
			h('button.link', { onclick: () => post('refresh') }, 'Check Again'));
	}

	function agentStep() {
		const rank = agent => usable(agent) ? agent.signedIn === false ? 1 : 0 : agent.outdated ? 2 : 3;
		const sorted = agents.map((agent, i) => [agent, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([agent]) => agent);
		const agent = agents.find(agent => agent.id === chosen);
		// The ones that are not installed wait behind a row, unless there is nothing else to pick.
		const shown = all || !agents.some(usable) ? sorted : sorted.filter(entry => entry.installed || entry === agent);
		return [
			h('h1', null, 'Which agent do you use?'),
			h('p.lead', null, 'Wanda works with the subscription you already have. You can switch agents in any chat.'),
			agents.length ? h('div.agents', { role: 'radiogroup' }, shown.map(agent => h(`button.agent${agent.id === chosen ? '.chosen' : ''}${agent.installed ? '' : '.absent'}`, { type: 'button', role: 'radio', 'aria-checked': String(agent.id === chosen), 'data-focus': agent.id, onclick: () => choose(agent) },
				mark(agent.id), h('span.agent-text', null, h('span.agent-name', null, agent.name), h('span.agent-plan', null, agent.plan)), h(`span.agent-status${agent.signedIn ? '.ok' : ''}`, null, status(agent)))),
				shown.length < sorted.length && h('button.agent.more', { type: 'button', onclick: () => { all = true; draw(); } }, `Show ${sorted.length - shown.length} More`))
				: h('p.lead', null, 'Looking for agents on your computer'),
			setup(agent),
			h('div.buttons', null, h('button.link', { onclick: () => go(1) }, 'Skip for Now'), h('button.primary', { onclick: () => go(1), disabled: !usable(agent) }, 'Continue')),
		];
	}

	function preview(kind) {
		return h(`div.preview.${kind}`, null, ...(kind === 'system' ? ['dark', 'light'] : [kind]).map(side => h(`div.pane.${side}`, null, h('i.side'), h('i.editor', null, h('b'), h('b'), h('b'), h('b')), h('i.chat', null, h('b'), h('b')))));
	}
	function lookStep() {
		return [
			h('h1', null, 'Make it yours'),
			h('p.lead', null, 'Pick a look, and bring over your settings, shortcuts and extensions.'),
			h('div.looks', { role: 'radiogroup' }, [['dark', 'Dark'], ['light', 'Light'], ['system', 'Match System']].map(([id, name]) => h(`button.look${look === id ? '.chosen' : ''}`, { type: 'button', role: 'radio', 'aria-checked': String(look === id), 'data-focus': id, onclick: () => { look = id; post('look', { look }); draw(); } }, preview(id), h('span', null, name)))),
			h('div.import', null, h('div', null, h('div.agent-name', null, 'Coming from another editor?'), h('div.agent-plan', null, 'Import from VS Code, Cursor or VSCodium.')), h('button.secondary', { onclick: () => post('import') }, 'Import Settings')),
			h('div.buttons', null, h('button.link', { onclick: () => go(0) }, 'Back'), h('button.primary', { onclick: () => post('done', { openFolder: !folder }) }, folder ? 'Start Building' : 'Open a Folder')),
			folder ? undefined : h('button.link.later', { onclick: () => post('done', {}) }, 'Finish Without a Folder'),
		];
	}

	function draw() {
		const focus = document.activeElement?.dataset?.focus;
		const same = app.firstChild?.dataset.step === String(step);
		app.replaceChildren(h(`main${same ? '' : '.enter'}`, { 'data-step': String(step) }, h('img.mark', { src: `${media}/wanda.svg`, alt: '' }), ...(step ? lookStep() : agentStep()).filter(Boolean)));
		if (focus) { app.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus(); }
	}

	addEventListener('message', ({ data }) => {
		if (data.agents) { agents = data.agents; }
		if (data.type === 'state') { ({ look, folder } = data); chosen ??= data.agent; }
		if (data.type === 'agents') {
			// Start on the agent that is ready to use, unless one was chosen before.
			if (!chosen && !looked) {
				const ready = agents.find(agent => usable(agent) && agent.signedIn) ?? agents.find(usable);
				if (ready) { choose(ready); }
			} else if (usable(agents.find(agent => agent.id === chosen))) {
				post('agent', { id: chosen });
			}
			looked = true;
		}
		draw();
	});
	draw();
	post('ready');
})();
