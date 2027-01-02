// The chat panel's page: its layout, the keys of the whole page, and what the extension tells it.
import type { ToChatPage } from '../messages.ts';
import { changesBar, drawChanges, drawQueue, queueBar } from './chat/bars.ts';
import { attach, composer, drawComposer, openDraft, saveDraft } from './chat/composer.ts';
import { expanded } from './chat/disclosure.ts';
import { drawEmpty, empty, historyAnchor, showHistory } from './chat/history.ts';
import { closeMenu, openedMenu, redrawMenu } from './chat/menu.ts';
import { input } from './chat/pickers.ts';
import { follow, jump, scroller } from './chat/scroll.ts';
import { drawSignIn, signInCard } from './chat/sign-in.ts';
import { chat, post } from './chat/store.ts';
import type { State } from './chat/store.ts';
import { refreshSuggestions, suggestFiles } from './chat/suggestions.ts';
import { drawTranscript, forgetViews } from './chat/transcript.ts';
import { app, h } from './elements.ts';
import { hear } from './host.ts';

app.append(historyAnchor, scroller, h('div.foot', null, jump, signInCard, changesBar, queueBar, composer), empty);

const isMac = navigator.platform.includes('Mac');
addEventListener('keydown', event => {
	if (event.key === 'Escape') {
		if (openedMenu()) {
			closeMenu();
			input.focus();
		} else if (chat.state.running) {
			post('stop');
		}
	}
	if ((isMac ? event.metaKey : event.ctrlKey) && event.key === 'Enter' && chat.state.waiting) {
		const tool = chat.items.filter(item => item.k === 'tool').findLast(item => item.ask), allow = tool?.ask?.find(option => option.kind === 'allow_once');
		if (tool && allow) {
			event.preventDefault();
			event.stopPropagation();
			post('answer', { id: tool.id, option: allow.id });
		}
	}
}, true);

/** What the model menu shows. Drawing it again loses its search, so only a change of these does. */
const modelMenuOf = ({ options, agents, agent, progress }: State) => JSON.stringify([options, agents, agent, progress]);

hear<ToChatPage>(message => {
	switch (message.type) {
		case 'thread':
			saveDraft();
			chat.thread = message.id;
			chat.items = [...message.items];
			chat.changes = message.changes;
			chat.commands = message.commands;
			forgetViews();
			expanded.clear();
			closeMenu();
			follow();
			drawTranscript('all');
			drawChanges();
			drawEmpty();
			openDraft();
			break;
		case 'items': {
			if (message.thread !== chat.thread) { return; }
			const first = !chat.items.length;
			for (const [index, item] of message.items) { chat.items[index] = item; }
			drawTranscript(new Set(message.items.map(([index]) => index)));
			if (first) {
				drawEmpty();
				drawComposer();
			}
			break;
		}
		case 'state': {
			const before = chat.state;
			chat.state = message;
			// Error cards name the agent and offer its sign-in or its update.
			drawTranscript(before.agent?.id === message.agent?.id && before.agent?.update?.to === message.agent?.update?.to ? new Set() : 'all');
			drawQueue();
			drawChanges();
			drawComposer();
			drawEmpty();
			if (openedMenu() === 'model' && modelMenuOf(before) !== modelMenuOf(message)) { redrawMenu(); }
			break;
		}
		case 'commands':
			if (JSON.stringify(chat.commands) !== JSON.stringify({ commands: message.commands, installed: message.installed, listed: message.listed })) {
				chat.commands = { commands: message.commands, installed: message.installed, listed: message.listed || chat.commands.listed };
				// Messages and the draft show the skills they name.
				drawTranscript(new Set(chat.items.flatMap((item, index) => item.k === 'user' ? [index] : [])));
				drawQueue();
				drawComposer();
				refreshSuggestions();
			}
			break;
		case 'changes':
			chat.changes = message.changes;
			drawChanges();
			break;
		case 'activeFile':
			chat.activeFile = message.file;
			drawComposer();
			break;
		case 'signIn':
			drawSignIn(message.signIn);
			break;
		case 'files':
			suggestFiles(message);
			break;
		case 'history':
			showHistory();
			break;
		case 'focus':
			if (message.file) { attach(message.file); }
			input.focus();
			break;
	}
});
drawComposer();
post('ready');
