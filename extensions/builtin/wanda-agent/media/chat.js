'use strict';
/**
 * @import { Item, ToolItem } from '../src/items.ts'
 * @import { ChatMessage, ToChatPage } from '../src/messages.ts'
 * @import { Picker } from '../src/pickers.ts'
 * @import { SignInState } from '../src/signin.ts'
 * @import { Attached, H, Post, State } from './page.d.ts'
 */
(() => {
	const { marked, DOMPurify, hljs } = globalThis.vendor;
	const vscode = acquireVsCodeApi();
	/** @type {Post<ChatMessage>} */
	const post = (type, ...[rest]) => vscode.postMessage({ type, ...rest });
	const media = document.body.dataset.media;
	const isMac = /Mac/.test(navigator.platform);

	// Elements

	const paths = {
		up: 'M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2', stop: '', down: 'm4.5 6.5 3.5 3.5 3.5-3.5', right: 'm6.5 4.5 3.5 3.5-3.5 3.5', check: 'm3.5 8.5 3 3 6-7', x: 'm4.5 4.5 7 7m0-7-7 7',
		plus: 'M8 3.5v9M3.5 8h9', undo: 'M6 3.5 3 6.5l3 3M3.3 6.5h6a3.2 3.2 0 0 1 0 6.4H6.5', copy: 'M5.5 5.5v-2h7v7h-2M3.5 5.5h7v7h-7z', image: 'M2.8 3.5h10.4v9H2.8zM3 11l3-3 2.3 2.3 1.9-1.9L13 11M10 6.2h.01',
		terminal: 'm3.5 5 3 3-3 3M8 11.5h4.5', search: 'M7 11.3a4.3 4.3 0 1 0 0-8.6 4.3 4.3 0 0 0 0 8.6Zm3.2-1.1 3 3', globe: 'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11ZM2.7 8h10.6M8 2.6c3.2 3.3 3.2 7.5 0 10.8M8 2.6c-3.2 3.3-3.2 7.5 0 10.8',
		spark: 'M8 2.5 9.4 6.6 13.5 8 9.4 9.4 8 13.5 6.6 9.4 2.5 8l4.1-1.4z', file: 'M4 2.5h5l3 3v8H4zM9 2.7v3h3', trash: 'M3.5 4.5h9M6.5 4.3V3h3v1.3M4.7 4.7l.5 8.3h5.6l.5-8.3', at: 'M10.3 8a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0Zm0 0c0 2.6 3 2.4 3-.2a5.3 5.3 0 1 0-2.4 4.6',
	};
	function icon(name) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('class', 'icon');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS(svg.namespaceURI, name === 'stop' ? 'rect' : 'path');
		if (name === 'stop') {
			Object.entries({ x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.5, fill: 'currentColor' }).forEach(([key, value]) => path.setAttribute(key, String(value)));
		} else {
			path.setAttribute('d', paths[name]);
		}
		svg.append(path);
		return svg;
	}
	/** @type {H} */
	const h = (selector, props, ...children) => {
		const [tag, ...classes] = selector.split('.');
		/** @type {any} Its properties are set by name. */
		const element = document.createElement(tag || 'div');
		if (classes.length) { element.className = classes.join(' '); }
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === false) { continue; }
			if (key.startsWith('on')) { element.addEventListener(key.slice(2), value); } else if (key in element && key !== 'style') { element[key] = value; } else { element.setAttribute(key, value === true ? '' : value); }
		}
		if (tag === 'button') { element.type = 'button'; }
		element.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false));
		return element;
	};
	const agentIcon = id => {
		const custom = !id || id.startsWith('custom:');
		return custom ? icon('spark') : h('span.agent-icon', { style: `--icon: url("${media}/agents/${id}.svg")` });
	};
	const plural = (count, word) => `${count} ${word}${count === 1 ? '' : /(ch|sh|s|x)$/.test(word) ? 'es' : 's'}`;
	const baseName = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

	// Markdown: an agent's HTML shows as text, and the result is sanitized as well

	const escapeHtml = text => text.replaceAll(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
	const highlight = (code, language) => language && hljs.getLanguage(language) ? hljs.highlight(code, { language, ignoreIllegals: true }).value : escapeHtml(code);
	const renderer = new marked.Renderer();
	renderer.html = ({ text }) => escapeHtml(text);
	renderer.image = ({ text, href }) => `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`;
	renderer.code = ({ text, lang }) => {
		const [language, file] = (lang ?? '').split(/[:\s]/).filter(Boolean);
		return `<div class="code"><div class="code-head"><span>${escapeHtml(file ?? language ?? '')}</span><button type="button" class="ghost copy" title="Copy"></button></div><pre><code>${highlight(text, language)}</code></pre></div>`;
	};
	function markdown(element, text) {
		element.innerHTML = DOMPurify.sanitize(marked.parse(text, { renderer, gfm: true, breaks: true, async: false }), { FORBID_TAGS: ['style', 'img', 'form', 'input', 'svg', 'math'], FORBID_ATTR: ['style', 'id'] });
		element.querySelectorAll('.copy').forEach(button => button.append(icon('copy')));
		element.querySelectorAll('code').forEach(code => {
			if (!code.closest('pre') && /^(?:[\w.@~-]*\/)*[\w@-][\w.@-]*\.[a-z]\w{0,7}(?::\d+)?$/i.test(code.textContent)) { code.classList.add('path'); }
		});
	}
	document.addEventListener('click', event => {
		const { target } = event;
		if (!(target instanceof Element)) { return; }
		const link = target.closest('a[href]'), copy = target.closest('.copy');
		if (link) {
			event.preventDefault();
			post('open', { href: decodeURI(link.getAttribute('href') ?? '') });
		} else if (copy) {
			post('copy', { text: copy.closest('.code')?.querySelector('pre')?.textContent ?? '' });
			copy.replaceChildren(icon('check'));
			setTimeout(() => copy.replaceChildren(icon('copy')), 1200);
		} else if (target.matches('code.path')) {
			post('open', { href: target.textContent ?? '' });
		}
	});

	// State

	const saved = vscode.getState() ?? {};
	/** @type {State} */
	let state = { running: false, waiting: false, progress: '', usage: undefined, queue: [], options: [], agent: undefined, agents: [], history: [], open: true, trusted: true };
	/** @type {string | undefined} */
	let thread;
	/** @type {Array<Item>} */
	let items = [];
	/** @type {Extract<ToChatPage, { type: 'changes' }>['changes']} */
	let changes = [];
	/** @type {Extract<ToChatPage, { type: 'commands' }>['commands']} */
	let commands = [];
	/** @type {Extract<ToChatPage, { type: 'activeFile' }>['file']} */
	let activeFile;
	/** Unsent text by chat; one that was never sent keeps the key "new". */
	const drafts = saved.drafts ?? {};
	/** @type {Array<Attached>} */
	let files = [];
	/** @type {Array<{ mimeType: string, data: string }>} */
	let images = [];
	const expanded = new Set();
	const toggle = key => { if (!expanded.delete(key)) { expanded.add(key); } };

	// Layout

	const list = h('div.list', { role: 'log' });
	const empty = h('div.empty');
	const jump = h('button.jump', { title: 'Scroll to Bottom', onclick: () => { stick = true; toBottom(); } }, icon('down'));
	const scroller = h('div.scroller', null, list);
	const changesBar = h('div.changes'), queueBar = h('div.queue'), signInCard = h('div.card.sign-in', { role: 'status' });
	const chips = h('div.chips'), input = h('textarea.input', { rows: 1, spellcheck: false });
	input.setAttribute('aria-label', 'Message');
	const modeButton = h('button.pill.mode', { onclick: () => toggleMenu('mode', modeButton, modeMenu) });
	const modelButton = h('button.ghost.model', { onclick: () => toggleMenu('model', modelButton, modelMenu) });
	const usage = h('span.usage');
	const picker = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { void addImages([...picker.files ?? []]); picker.value = ''; } });
	const imageButton = h('button.ghost.square', { title: 'Attach Image', onclick: () => picker.click() }, icon('image'));
	const sendButton = h('button.send', { onclick: () => state.running && !hasDraft() ? post('stop') : submit() });
	const composer = h('div.composer', null, chips, input, h('div.tools', null, modeButton, modelButton, h('span.grow'), usage, imageButton, picker, sendButton));
	const foot = h('div.foot', null, jump, signInCard, changesBar, queueBar, composer);
	const app = document.getElementById('app') ?? document.body;
	app.append(scroller, foot, empty);

	// Scrolling follows the reply until the user scrolls away

	let stick = true, lastTop = 0;
	const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
	const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
	scroller.addEventListener('scroll', () => {
		// Only scrolling up lets go; the composer growing also moves the end away.
		if (atBottom()) { stick = true; } else if (scroller.scrollTop < lastTop) { stick = false; }
		lastTop = scroller.scrollTop;
		jump.classList.toggle('shown', !stick);
	}, { passive: true });
	new ResizeObserver(() => stick && toBottom()).observe(scroller);

	// Messages. Each item keeps its element, so streaming redraws only what changed.

	/**
	 * Runs of reading and searching fold into one row.
	 * @param {Item | undefined} item
	 */
	const explores = item => item?.k === 'tool' && !item.ask && !item.rejected && ['read', 'search', 'fetch'].includes(item.kind);
	const views = new Map();

	function draw(changed) {
		const running = state.running;
		const rows = [];
		let turn;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (item?.k === 'user') {
				turn = { key: `turn${i}`, turn: true, rows: [] };
				rows.push(turn);
			}
			const into = turn?.rows ?? rows;
			if (explores(item)) {
				const group = [];
				const first = i;
				while (explores(items[i]) || (items[i]?.k === 'thought' && explores(items[i + 1]))) { group.push(i++); }
				i--;
				into.push({ key: `group${first}`, group });
			} else {
				into.push({ key: `item${i}`, index: i });
			}
		}
		const last = rows.at(-1);
		if (running && last && !state.waiting) {
			const active = items.at(-1);
			const speaking = active?.k === 'text' || (active?.k === 'thought' && !active.end) || (active?.k === 'tool' && ['pending', 'in_progress'].includes(active.status));
			if (!speaking) { (last.rows ?? rows).push({ key: 'status', status: state.progress || 'Working' }); }
		}
		const used = new Set();
		const place = (parent, wanted) => {
			wanted.forEach((row, at) => {
				let view = views.get(row.key);
				const stale = !view || row.turn || row.status !== undefined || changed === true || (row.group ?? [row.index]).some(index => changed?.has(index)) || (row.group && row.group.length !== view.size);
				if (!view) {
					view = { element: row.turn ? h('section.turn') : h('div.row') };
					views.set(row.key, view);
				}
				view.size = row.group?.length;
				used.add(row.key);
				if (row.turn) {
					place(view.element, row.rows);
				} else if (stale) {
					if (row.status !== undefined) {
						if (view.text !== row.status) { view.text = row.status; view.element.replaceChildren(h('div.status.shimmer', null, row.status)); }
					} else if (row.group) {
						drawGroup(view.element, row);
					} else {
						const item = items[row.index];
						if (item) { drawItem(view, item, row); }
					}
				}
				if (parent.children[at] !== view.element) { parent.insertBefore(view.element, parent.children[at] ?? null); }
			});
			while (parent.children.length > wanted.length) { parent.lastChild.remove(); }
		};
		place(list, rows);
		for (const key of views.keys()) { if (!used.has(key)) { views.delete(key); } }
		if (stick) { toBottom(); }
	}

	const seconds = item => Math.max(1, Math.round(((item.end ?? Date.now()) - item.start) / 1000));

	/** A quiet one-line row that opens to show `body()`. */
	function disclosure(key, label, body, { busy = false } = {}) {
		const open = expanded.has(key);
		const head = h('button.line', { ariaExpanded: String(open), onclick: () => { toggle(key); wrap.replaceWith(disclosure(key, label, body, { busy })); } }, h(busy ? 'span.shimmer' : 'span', null, ...(Array.isArray(label) ? label.map(part => typeof part === 'string' ? part : part.cloneNode(true)) : [label])), icon('right'));
		const wrap = h(open ? 'div.disclosure.open' : 'div.disclosure', null, head, open && body());
		return wrap;
	}

	function drawGroup(element, { key, group }) {
		const tools = group.map(index => items[index]).filter(item => item.k === 'tool');
		const busy = tools.some(item => item.status === 'pending' || item.status === 'in_progress');
		if (tools.length === 1 && !busy) {
			const [tool] = tools;
			element.replaceChildren(disclosure(key, [h('span.verb', null, toolTitle(tool))], () => toolBody(tool)));
			return;
		}
		const count = kind => tools.filter(item => item.kind === kind).length;
		const files = new Set(tools.filter(item => item.kind === 'read').map(item => item.locations?.[0]?.path ?? item.title)).size;
		const parts = [files && plural(files, 'file'), count('search') && plural(count('search'), 'search'), count('fetch') && plural(count('fetch'), 'page')].filter(Boolean).join(', ');
		const label = busy ? toolTitle(tools.findLast(item => item.status !== 'completed') ?? tools.at(-1)) : `Explored ${parts}`;
		element.replaceChildren(disclosure(key, label, () => h('div.steps', null, tools.map(tool => disclosure(`tool${tool.id}`, toolTitle(tool), () => toolBody(tool)))), { busy }));
	}

	/** @param {ToolItem} */
	function toolTitle(item) {
		const fallback = { read: 'Read file', search: 'Search', fetch: 'Fetch page', execute: 'Run command', edit: 'Edit file', delete: 'Delete file', think: 'Think' };
		return item.title || fallback[item.kind] || 'Use tool';
	}
	/** @param {ToolItem} */
	const toolBody = item => h('pre.output', null, item.output || (item.status === 'completed' ? 'No output' : 'Waiting for output'));

	/**
	 * @param {{ element: HTMLElement, body?: HTMLElement }} view
	 * @param {Item} item
	 * @param {{ key: string }} row
	 */
	function drawItem(view, item, { key }) {
		const { element } = view;
		if (item.k === 'user') {
			element.className = 'row user';
			element.replaceChildren(h('div.bubble', null,
				item.images?.length ? h('div.thumbs', null, item.images.map(image => h('img', { src: `data:${image.mimeType};base64,${image.data}`, alt: 'Attached image' }))) : undefined,
				item.files?.length ? h('div.chips', null, item.files.map(file => h('button.chip', { onclick: () => post('open', { href: file.uri + (file.range ? `#L${file.range}` : '') }) }, icon('file'), chipName(file)))) : undefined,
				h('div.bubble-text', null, item.text)));
		} else if (item.k === 'text') {
			view.body ??= h('div.markdown');
			if (!view.body.isConnected) { element.replaceChildren(view.body); }
			markdown(view.body, item.text);
		} else if (item.k === 'thought') {
			element.replaceChildren(disclosure(key, item.end ? `Thought for ${seconds(item)}s` : 'Thinking', () => { const body = h('div.markdown.thought'); markdown(body, item.text); return body; }, { busy: !item.end }));
		} else if (item.k === 'plan') {
			const done = item.entries.filter(entry => entry.status === 'completed').length;
			element.replaceChildren(h('div.card.plan', null, h('div.card-head', null, h('span', null, 'To-dos'), h('span.dim', null, `${done} of ${item.entries.length}`)),
				h('ul', null, item.entries.map(entry => h(`li.${entry.status}`, null, h('span.tick', null, entry.status === 'completed' && icon('check')), h('span', null, entry.content))))));
		} else if (item.k === 'note') {
			element.replaceChildren(h('div.note', null, item.text));
		} else if (item.k === 'error') {
			drawError(element, item);
		} else if (item.k === 'tool') {
			drawTool(element, item, key);
		}
	}

	/**
	 * @param {HTMLElement} element
	 * @param {Extract<Item, { k: 'error' }>} item
	 */
	function drawError(element, item) {
		const agent = state.agent?.name ?? 'The agent';
		const [first, ...rest] = item.text.split('\n');
		const title = { auth: `${agent} needs you to sign in`, missing: `${agent} is not ready` }[item.reason] ?? `${agent} ran into a problem`;
		element.replaceChildren(h('div.card.error', null, h('div.error-title', null, title), h('div.error-text', null, first), rest.length ? h('pre.output', null, rest.join('\n')) : undefined,
			h('div.actions', null,
				item.reason === 'auth' && state.agent?.login && h('button.primary', { onclick: () => post('login') }, 'Sign In'),
				item.reason === 'missing' && h('button.primary', { onclick: () => post('setup') }, 'Set Up Agents'),
				h('button.secondary', { onclick: retry }, 'Try Again'),
				(item.reason === 'auth' || /\bmodel\b/i.test(item.text)) && h('button.secondary', { onclick: event => { event.stopPropagation(); toggleMenu('model', modelButton, modelMenu); } }, 'Choose Another Model'))));
	}
	function retry() {
		const last = items.findLast(item => item.k === 'user');
		if (last && !state.running) { post('send', { message: { text: last.text, files: last.files ?? [], images: last.images ?? [] } }); }
	}

	/**
	 * The sign-in to an agent, which its own command does: src/signin.ts.
	 * @param {SignInState} signIn
	 */
	function drawSignIn({ phase, agent, account, error }) {
		signInCard.hidden = !agent;
		if (!agent) { return; }
		const action = (label, onclick) => h('button.secondary', { onclick }, label);
		const show = (title, text, ...more) => signInCard.replaceChildren(h('div.error-title', null, title), h('div.error-text', null, text), ...more);
		const [, ...ways] = agent.ways; // The first is the usual one.
		const others = ways.length ? h('div.sign-in-other', null, h('span.dim', null, agent.others), ways.map(({ id, name }) => h('button.link', { onclick: () => post('signIn', { method: id, instead: true }) }, name))) : '';
		if (phase === 'starting' || phase === 'checking') {
			show(`Sign In to ${agent.name}`, phase === 'starting' ? 'Opening your browser…' : 'Checking your sign-in…', h('div.actions', null, action('Cancel', () => post('signInCancel'))));
		} else if (phase === 'waiting') {
			const code = h('input.code-input', { type: 'text', placeholder: 'Paste the code here', autocomplete: 'off', spellcheck: false, 'aria-label': 'Sign-in code' });
			const submit = () => { if (code.value.trim()) { post('signInCode', { code: code.value }); code.value = ''; } };
			code.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); } });
			show('Finish in Your Browser', `${agent.name} keeps the sign-in. Wanda never sees your password.`,
				h('div.actions', null, action('Open Link Again', () => post('signInOpen')), action('Copy Link', () => post('signInCopy')), action('Cancel', () => post('signInCancel'))),
				h('div.sign-in-code', null, h(error ? 'div.bad' : 'div.dim', null, error ?? 'Only if the browser shows you a code:'), h('div.code-row', null, code, h('button.secondary', { onclick: submit }, 'Continue'))),
				others);
		} else if (phase === 'done') {
			const last = items.at(-1), failed = last?.k === 'error' && last.reason === 'auth';
			show(`Signed In to ${agent.name}`, account ? `Your ${account} plan is ready to use.` : 'Your account is ready to use.', h('div.actions', null,
				failed && h('button.primary', { onclick: () => { post('signInCancel'); retry(); } }, 'Send Message Again'), action(failed ? 'Close' : 'Done', () => post('signInCancel'))));
		} else if (phase === 'failed') {
			show('Sign-In Did Not Finish', error ?? '', h('div.actions', null, h('button.primary', { onclick: () => post('signIn') }, 'Try Again'), agent.terminal && action('Use Terminal Instead', () => post('signInTerminal')), action('Close', () => post('signInCancel'))),
				others);
		}
	}

	/** @param {ToolItem['diffs'][number]} diff */
	function diffView(diff) {
		return h('div.diff', null, h('div.diff-lines', null, diff.lines.map(line => line.t === '@' ? h('div.gap') : h(`div.${{ '+': 'add', '-': 'del', ' ': 'same' }[line.t]}`, null, line.s || ' '))));
	}

	/**
	 * @param {ToolItem} item
	 * @param {NonNullable<ToolItem['ask']>} ask
	 */
	function permission(item, ask) {
		const rank = { allow_once: 0, allow_always: 1, reject_once: 2, reject_always: 3 };
		const options = [...ask].sort((a, b) => rank[a.kind] - rank[b.kind]);
		return h('div.ask', null, options.map((option, i) => h(i === 0 && option.kind.startsWith('allow') ? 'button.primary' : 'button.secondary', { onclick: () => post('answer', { id: item.id, option: option.id }) }, option.name)));
	}

	/**
	 * @param {HTMLElement} element
	 * @param {ToolItem} item
	 * @param {string} key
	 */
	function drawTool(element, item, key) {
		const busy = (item.status === 'pending' || item.status === 'in_progress') && !item.ask;
		const outcome = item.rejected ? h('span.dim', null, 'Declined') : item.status === 'cancelled' ? h('span.dim', null, 'Stopped') : item.status === 'failed' ? h('span.bad', null, 'Failed') : undefined;
		if (item.diffs?.length) {
			element.replaceChildren(...item.diffs.map((diff, i) => {
				const name = `${key}/${i}`;
				const open = item.ask || !expanded.has(name);
				const card = h('div.card.edit', null,
					h('div.card-head.clickable', { onclick: () => { toggle(name); drawTool(element, item, key); } }, icon('file'),
						h('button.name', { title: diff.path, onclick: event => { event.stopPropagation(); post('review', { path: diff.path }); } }, baseName(diff.path)),
						h('span.counts', null, diff.add ? h('span.good', null, `+${diff.add}`) : undefined, diff.del ? h('span.bad', null, `−${diff.del}`) : undefined), h('span.grow'), outcome, icon(open ? 'down' : 'right')),
					open && diffView(diff), i === item.diffs.length - 1 && item.ask && permission(item, item.ask));
				return card;
			}));
			return;
		}
		if (item.kind === 'execute' || item.command) {
			const open = expanded.has(key) || busy || item.ask;
			element.replaceChildren(h('div.card.command', null,
				h('div.card-head.clickable', { onclick: () => { toggle(key); drawTool(element, item, key); } }, icon('terminal'),
					h(busy ? 'span.command-text.shimmer' : 'span.command-text', { title: item.command ?? item.title }, item.command ?? toolTitle(item)), outcome, icon(open ? 'down' : 'right')),
				item.ask && item.about && h('div.about', null, item.about),
				open && item.output && item.output !== item.about ? h('pre.output', null, item.output) : undefined, item.ask && permission(item, item.ask)));
			return;
		}
		const label = item.steps ? `${toolTitle(item)} · ${plural(item.steps, 'step')}${busy && item.step ? ` · ${item.step}` : ''}` : toolTitle(item);
		element.replaceChildren(disclosure(key, [label, ...(outcome ? [' ', outcome] : [])], () => toolBody(item), { busy }), ...(item.ask ? [h('div.card', null, item.output && h('pre.output', null, item.output), permission(item, item.ask))] : []));
	}

	// Bars above the composer

	function drawChanges() {
		const total = changes.length;
		changesBar.hidden = !total;
		if (!total) { return; }
		const open = expanded.has('changes');
		changesBar.replaceChildren(
			h('div.changes-head', null,
				h('button.line', { ariaExpanded: String(open), onclick: () => { toggle('changes'); drawChanges(); } }, icon(open ? 'down' : 'right'), h('span', null, plural(total, 'File'))), h('span.grow'),
				h('button.ghost', { disabled: state.running, onclick: () => post('undo') }, 'Undo', h('span.wide', null, ' All')), h('button.ghost', { onclick: () => post('keep') }, 'Keep', h('span.wide', null, ' All')), h('button.secondary.small', { onclick: () => post('review') }, 'Review')),
			open ? h('div.changes-list', null, changes.map(change => h('div.change', { onclick: () => post('review', { path: change.path }), title: change.path }, icon('file'), h('span.name', null, change.name), h('span.dim.folder', null, change.folder), h('span.grow'),
				h('span.counts', null, change.add ? h('span.good', null, `+${change.add}`) : undefined, change.del ? h('span.bad', null, `−${change.del}`) : undefined),
				h('button.ghost.square', { title: 'Undo', disabled: state.running, onclick: event => { event.stopPropagation(); post('undo', { path: change.path }); } }, icon('undo')),
				h('button.ghost.square', { title: 'Keep', onclick: event => { event.stopPropagation(); post('keep', { path: change.path }); } }, icon('check'))))) : '');
	}

	function drawQueue() {
		queueBar.hidden = !state.queue.length;
		queueBar.replaceChildren(...state.queue.map((text, index) => h('div.queued', null, h('span.queued-text', null, text), h('button.ghost.small', { onclick: () => post('sendQueued', { index }) }, 'Send Now'), h('button.ghost.square', { title: 'Remove', onclick: () => post('unqueue', { index }) }, icon('trash')))));
	}

	// Composer

	const key = () => thread && items.length ? thread : 'new';
	const hasDraft = () => !!input.value.trim() || images.length > 0;
	function remember() {
		const text = input.value;
		if (text) { drafts[key()] = text; } else { delete drafts[key()]; }
		vscode.setState({ drafts });
	}
	function grow() {
		input.style.height = 'auto';
		input.style.height = `${Math.min(input.scrollHeight, Math.max(120, innerHeight * 0.4))}px`;
	}
	/** @param {Attached} added */
	function attach(added) {
		files = [...files.filter(file => file.uri !== added.uri || file.range !== added.range), added];
		drawComposer();
	}
	const chipName = file => file.range ? `${file.name}:${file.range}` : file.name;

	function drawComposer() {
		const agent = state.agent;
		const model = state.options.find(option => option.category === 'model');
		const modelName = model?.values.find(value => value.value === model.value)?.name;
		const mode = state.mode?.values.find(value => value.value === state.mode?.value);
		modeButton.hidden = !mode;
		if (mode) { modeButton.replaceChildren(h('span', null, mode.name), icon('down')); modeButton.title = `${mode.description ?? mode.name} (Shift+Tab)`; }
		modelButton.replaceChildren(agentIcon(agent?.id), h('span', null, modelName ? modelName.replace(/ \(recommended\)$/i, '') : agent?.name ?? 'Choose an Agent'), icon('down'));
		modelButton.title = agent ? `${agent.name}${modelName ? `, ${modelName}` : ''}` : 'Choose an agent';
		const context = state.usage, used = context?.used ?? 0;
		const share = context ? Math.min(1, used / context.size) : 0;
		usage.hidden = !share;
		usage.style.setProperty('--share', `${Math.max(2, share * 100)}%`);
		if (context && share) { usage.title = `${Math.round(share * 100)}% of the context used (${Math.round(used / 1000)}K of ${Math.round(context.size / 1000)}K)`; }
		const open = activeFile;
		chips.replaceChildren(...[
			...images.map((image, i) => h('span.chip.image', null, h('img', { src: `data:${image.mimeType};base64,${image.data}`, alt: 'Attached image' }), h('button', { title: 'Remove', onclick: () => { images.splice(i, 1); drawComposer(); } }, icon('x')))),
			...files.map((file, i) => h('span.chip', null, icon('file'), chipName(file), h('button', { title: 'Remove', onclick: () => { files.splice(i, 1); drawComposer(); } }, icon('x')))),
			open && !files.some(file => file.uri === open.uri) && h('button.chip.suggested', { title: 'Add the open file', onclick: () => { files.push(open); drawComposer(); input.focus(); } }, icon('plus'), open.name),
		].filter(chip => !!chip));
		chips.hidden = !chips.children.length;
		const stopping = state.running && !hasDraft();
		sendButton.replaceChildren(icon(stopping ? 'stop' : 'up'));
		sendButton.title = stopping ? 'Stop' : state.running ? 'Add to Queue' : 'Send';
		sendButton.disabled = !stopping && !hasDraft();
		sendButton.classList.toggle('stopping', !!stopping);
		input.placeholder = items.length ? 'Add a follow-up' : 'Plan, build, @ for files, / for commands';
	}

	function submit() {
		if (!hasDraft()) { return; }
		if (!state.agent) { toggleMenu('model', modelButton, modelMenu); return; }
		const text = input.value.trim();
		const mentioned = files.filter(file => !file.mention || text.includes(file.mention));
		post('send', { message: { text, files: mentioned.map(({ uri, name, range, text }) => ({ uri, name, range, text })), images } });
		input.value = '';
		remember();
		files = [];
		images = [];
		stick = true;
		grow();
		closeMenu();
		drawComposer();
	}

	async function addImages(list) {
		for (const file of list.filter(file => /^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size < 8 << 20)) {
			const url = await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsDataURL(file); });
			images.push({ mimeType: file.type, data: url.slice(url.indexOf(',') + 1) });
		}
		drawComposer();
		input.focus();
	}
	input.addEventListener('paste', event => {
		const pasted = [...event.clipboardData?.files ?? []];
		if (pasted.length) { event.preventDefault(); void addImages(pasted); }
	});
	composer.addEventListener('dragover', event => event.preventDefault());
	composer.addEventListener('drop', event => { const dropped = [...event.dataTransfer?.files ?? []]; if (dropped.length) { event.preventDefault(); void addImages(dropped); } });
	composer.addEventListener('mousedown', event => { if (event.target === composer || (event.target instanceof Element && event.target.classList.contains('tools'))) { event.preventDefault(); input.focus(); } });
	input.addEventListener('input', () => { remember(); grow(); drawComposer(); suggest(); });
	input.addEventListener('keydown', event => {
		if (event.isComposing || event.keyCode === 229) { return; }
		if (menu?.suggest && menuKey(event)) { return; }
		if (event.key === 'Enter' && !event.shiftKey && !event.altKey) { event.preventDefault(); submit(); }
		if (event.key === 'Tab' && event.shiftKey && state.mode) {
			event.preventDefault();
			const values = state.mode.values;
			const next = values[(values.findIndex(value => value.value === state.mode?.value) + 1) % values.length];
			if (next) { choose(state.mode, next.value); }
		}
	});
	addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			if (menu) { closeMenu(); input.focus(); } else if (state.running) { post('stop'); }
		}
		if ((isMac ? event.metaKey : event.ctrlKey) && event.key === 'Enter' && state.waiting) {
			const item = items.filter(item => item.k === 'tool').findLast(item => item.ask), allow = item?.ask?.find(option => option.kind === 'allow_once');
			if (item && allow) { event.preventDefault(); event.stopPropagation(); post('answer', { id: item.id, option: allow.id }); }
		}
	}, true);

	// @ files and / commands

	let mention;
	function suggest() {
		const before = input.value.slice(0, input.selectionStart);
		const command = /^\/([\w:-]*)$/.exec(before), at = /(?:^|\s)@([^\s@]*)$/.exec(before);
		if (command && commands.length) {
			const text = (command[1] ?? '').toLowerCase();
			const found = commands.filter(({ name }) => name.toLowerCase().includes(text)).sort((a, b) => a.name.toLowerCase().indexOf(text) - b.name.toLowerCase().indexOf(text)).slice(0, 50);
			showSuggestions(found.map(({ name, description }) => ({ label: `/${name}`, detail: description, run: () => { input.value = `/${name} ${input.value.slice(before.length)}`; input.selectionStart = input.selectionEnd = name.length + 2; } })));
		} else if (at) {
			const query = at[1] ?? '';
			mention = { query, from: before.length - query.length - 1, to: before.length };
			post('search', { query });
		} else if (menu?.suggest) {
			closeMenu();
		}
		if (!at) { mention = undefined; }
	}
	function showSuggestions(rows) {
		if (!rows.length) { if (menu?.suggest) { closeMenu(); } return; }
		openMenu('suggest', composer, () => rows.map((row, i) => menuRow({ ...row, active: i === 0, run: () => { row.run(); closeMenu(); remember(); grow(); drawComposer(); input.focus(); } })), true);
	}
	function showFiles(query, found) {
		if (mention?.query !== query) { return; }
		const { from, to } = mention;
		showSuggestions(found.map(file => ({
			label: file.name, detail: file.path.slice(0, -file.name.length - 1), icon: icon('file'),
			run: () => {
				const text = `@${file.path}`;
				input.value = `${input.value.slice(0, from)}${text} ${input.value.slice(to)}`;
				input.selectionStart = input.selectionEnd = from + text.length + 1;
				if (!files.some(other => other.uri === file.uri)) { files.push({ uri: file.uri, name: file.name, mention: text }); }
			}
		})));
	}

	// Menus

	let menu;
	function closeMenu() {
		menu?.element.remove();
		menu?.anchor.classList.remove('open');
		menu = undefined;
	}
	function openMenu(name, anchor, build, suggest = false) {
		closeMenu();
		const element = h('div.menu', { role: 'menu' }, build());
		app.append(element);
		const box = anchor.getBoundingClientRect(), above = box.top, below = innerHeight - box.bottom;
		const up = above > below;
		element.style.maxHeight = `${Math.min(380, (up ? above : below) - 16)}px`;
		element.style[up ? 'bottom' : 'top'] = `${up ? innerHeight - box.top + 6 : box.bottom + 6}px`;
		if (suggest) { element.style.left = `${box.left}px`; element.style.width = `${box.width}px`; } else { element.style.left = `${Math.max(8, Math.min(box.left, innerWidth - element.offsetWidth - 8))}px`; }
		if (!suggest) { anchor.classList.add('open'); }
		menu = { name, anchor, element, build, suggest };
		element.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
		element.querySelector('input')?.focus();
	}
	function toggleMenu(name, anchor, build) { if (menu?.name === name) { closeMenu(); } else { openMenu(name, anchor, build); } }
	function redrawMenu() {
		if (menu && !menu.suggest && menu.name !== 'history') { const { name, anchor, build } = menu; const top = menu.element.scrollTop; openMenu(name, anchor, build); menu.element.scrollTop = top; }
	}
	addEventListener('mousedown', event => { if (menu && !menu.element.contains(event.target) && !menu.anchor.contains(event.target)) { closeMenu(); } });
	addEventListener('blur', () => { if (!menu?.suggest) { closeMenu(); } });
	addEventListener('resize', () => { closeMenu(); grow(); });
	function menuKey(event) {
		const rows = [...menu.element.querySelectorAll('.menu-row')].filter(row => !row.hidden);
		const at = rows.findIndex(row => row.classList.contains('active'));
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			rows[at]?.classList.remove('active');
			const next = rows[(at + (event.key === 'ArrowDown' ? 1 : rows.length - 1 + (at < 0 ? 1 : 0)) + rows.length) % rows.length];
			next?.classList.add('active');
			next?.scrollIntoView({ block: 'nearest' });
			return true;
		}
		if ((event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) && rows.length) {
			event.preventDefault();
			(rows[at] ?? rows[0]).click();
			return true;
		}
		return false;
	}
	/** @param {{ label: string, run: () => void, detail?: string | undefined, title?: string | undefined, icon?: Element, current?: boolean, active?: boolean, extra?: Element }} row */
	function menuRow({ label, detail, title, icon: mark, current, active, run, extra }) {
		const row = h(`div.menu-row${current ? '.current' : ''}${active ? '.active' : ''}`, {
			role: 'menuitem', title: title ?? detail, onclick: run,
			onmousemove: () => { if (!row.classList.contains('active')) { menu.element.querySelector('.active')?.classList.remove('active'); row.classList.add('active'); } },
		}, mark, h('span.menu-label', null, label), detail && h('span.menu-detail', null, detail), h('span.grow'), extra, current && icon('check'));
		return row;
	}
	/**
	 * @param {Picker} option
	 * @param {string} value
	 */
	function choose(option, value) {
		// Shown at once; the agent's answer follows.
		const chosen = (/** @type {Picker} */ picker) => picker.id === option.id ? { ...picker, value } : picker;
		state = { ...state, options: state.options.map(chosen), mode: state.mode && chosen(state.mode) };
		post('configure', { id: option.id, value });
		drawComposer();
	}
	function filtered(rows, placeholder) {
		const search = h('input.menu-search', {
			placeholder, spellcheck: false,
			oninput: () => { let first = true; rows.forEach(({ element, text }) => { element.hidden = !text.toLowerCase().includes(search.value.trim().toLowerCase()); element.classList.toggle('active', !element.hidden && first); if (!element.hidden) { first = false; } }); },
			onkeydown: event => { menuKey(event); },
		});
		return search;
	}
	function modeMenu() {
		const { mode } = state;
		return !mode ? [] : mode.values.map(value => menuRow({ label: value.name, detail: value.description, current: value.value === mode.value, run: () => { choose(mode, value.value); closeMenu(); input.focus(); } }));
	}
	function modelMenu() {
		const agents = state.agents.filter(agent => agent.installed || agent.id === state.agent?.id);
		/** @type {Array<HTMLElement>} */
		const parts = [h('div.agents', null, agents.map(agent => h(`button.agent${agent.id === state.agent?.id ? '.current' : ''}`, { title: items.length && agent.id !== state.agent?.id ? `Start a new chat with ${agent.name}` : agent.name, onclick: () => { post('agent', { id: agent.id }); closeMenu(); } }, agentIcon(agent.id), h('span', null, agent.name))),
			h('button.agent', { title: 'Set Up Agents', onclick: () => { closeMenu(); post('setup'); } }, icon('plus'), h('span', null, 'Add')))];
		const model = state.options.find(option => option.category === 'model');
		if (model) {
			const rows = model.values.map(value => ({ text: `${value.name} ${value.description ?? ''}`, element: menuRow({ label: value.name, detail: value.description, current: value.value === model.value, run: () => { choose(model, value.value); closeMenu(); input.focus(); } }) }));
			parts.push(h('div.menu-section'));
			if (rows.length > 8) { parts.push(filtered(rows, 'Search models')); }
			parts.push(h('div.menu-models', null, rows.map(row => row.element)));
		} else if (state.agent) {
			parts.push(h('div.menu-empty.shimmer', null, state.progress || 'Models appear once the agent starts'));
		}
		const others = state.options.filter(option => option.category !== 'model' && option.values.length > 1);
		if (others.length) {
			parts.push(h('div.menu-section'), ...others.map(option => {
				const select = h('select', { onchange: () => choose(option, select.value) }, option.values.map(value => h('option', { value: value.value }, value.name)));
				select.value = option.value ?? '';
				return h('label.menu-setting', null, h('span', null, option.name), h('span.grow'), select);
			}));
		}
		return parts;
	}
	function ago(time) {
		const minutes = Math.round((Date.now() - time) / 60_000);
		return minutes < 1 ? 'now' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
	}
	/** @param {State['history'][number]} entry */
	const historyRow = entry => {
		const row = menuRow({
			label: entry.title || 'Untitled', title: entry.title, icon: agentIcon(entry.agentId), current: false, run: () => { closeMenu(); post('openThread', { id: entry.id }); },
			extra: h('span.menu-end', null, h('span.menu-detail', null, ago(entry.updated)), h('button.ghost.square', { title: 'Delete', onclick: event => { event.stopPropagation(); row.remove(); post('deleteThread', { id: entry.id }); } }, icon('trash'))),
		});
		return row;
	};
	function historyMenu() {
		if (!state.history.length) { return [h('div.menu-empty', null, 'Your chats in this folder show up here')]; }
		const rows = state.history.map(entry => ({ text: entry.title, element: historyRow(entry) }));
		return [filtered(rows, 'Search chats'), ...rows.map(row => row.element)];
	}

	// An empty chat: the composer on top, recent chats under it

	function drawEmpty() {
		const isEmpty = !items.length;
		app.classList.toggle('is-empty', isEmpty);
		empty.hidden = !isEmpty;
		if (!isEmpty) { return; }
		if (!state.open || !state.trusted) {
			empty.replaceChildren(h('div.hint', null, h('p', null, state.open ? 'Agents can run commands, so chat needs a folder you trust.' : 'Open a folder to start building with your agent.'),
				state.open ? h('button.primary', { onclick: () => post('trust') }, 'Manage Trust') : h('button.primary', { onclick: () => post('openFolder') }, 'Open Folder')));
			return;
		}
		if (!state.agent) {
			empty.replaceChildren(h('div.hint', null, h('p', null, 'Use the agent you already pay for.'), h('button.primary', { onclick: () => post('setup') }, 'Choose Your Agent')));
			return;
		}
		const recent = state.history.slice(0, 5);
		empty.replaceChildren(...(recent.length ? [h('div.recent-head', null, h('span', null, 'Recent'), h('button.ghost.small', { onclick: showHistory }, 'View All')), ...recent.map(historyRow)] : []));
	}
	function showHistory() {
		openMenu('history', scrollAnchor, historyMenu);
	}
	const scrollAnchor = h('div.menu-anchor');
	app.prepend(scrollAnchor);

	// Messages from the extension

	addEventListener('message', (/** @type {MessageEvent<ToChatPage>} */ { data }) => {
		switch (data.type) {
			case 'thread':
				remember();
				thread = data.id;
				({ changes, commands } = data);
				items = [...data.items];
				views.clear();
				expanded.clear();
				list.replaceChildren();
				input.value = drafts[key()] ?? '';
				files = [];
				images = [];
				stick = true;
				closeMenu();
				draw(true);
				drawChanges();
				drawEmpty();
				drawComposer();
				grow();
				break;
			case 'items': {
				if (data.thread !== thread) { return; }
				const first = !items.length;
				data.items.forEach(([index, item]) => { items[index] = item; });
				draw(new Set(data.items.map(([index]) => index)));
				if (first) { drawEmpty(); drawComposer(); }
				break;
			}
			case 'commands': commands = data.commands; break;
			case 'changes': changes = data.changes; drawChanges(); break;
			case 'state': {
				const before = JSON.stringify([state.options, state.agents, state.agent, state.progress]);
				// Error cards name the agent and offer its sign-in.
				const redraw = state.agent?.id !== data.agent?.id;
				state = data;
				draw(redraw);
				drawQueue();
				drawChanges();
				drawComposer();
				drawEmpty();
				if (menu?.name === 'model' && before !== JSON.stringify([state.options, state.agents, state.agent, state.progress])) { redrawMenu(); }
				break;
			}
			case 'signIn': drawSignIn(data.signIn); break;
			case 'activeFile': activeFile = data.file; drawComposer(); break;
			case 'files': showFiles(data.query, data.files); break;
			case 'history': showHistory(); break;
			case 'focus':
				if (data.file) { attach(data.file); }
				input.focus();
				break;
		}
	});
	drawComposer();
	changesBar.hidden = queueBar.hidden = signInCard.hidden = true;
	post('ready');
})();
