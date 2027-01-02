// The card of the sign-in to an agent, which its own command does (src/signin.ts).
import type { SignInState } from '../../signin.ts';
import { h } from '../elements.ts';
import type { Child } from '../elements.ts';
import { chat, post, retry } from './store.ts';

export const signInCard = h('div.card.sign-in', { role: 'status', hidden: true });

const show = (title: string, text: string, ...more: ReadonlyArray<Node | false>) => {
	signInCard.replaceChildren(h('div.error-title', null, title), h('div.error-text', null, text), ...more.filter(child => child !== false));
};
const actions = (...buttons: ReadonlyArray<Child>) => h('div.actions', null, buttons);
const action = (label: string, onclick: () => void) => h('button.secondary', { onclick }, label);
const close = (label: string) => action(label, () => { post('signInCancel'); });

/** The ways to sign in after the first, which is the usual one. */
function otherWays({ others, ways: [, ...ways] }: Extract<SignInState, { phase: 'waiting' }>['agent']) {
	return ways.length > 0 && h('div.sign-in-other', null, h('span.dim', null, others), ways.map(({ id, name }) => h('button.link', { onclick: () => { post('signIn', { method: id, instead: true }); } }, name)));
}

function codeField(error: string | undefined) {
	const submit = () => {
		if (code.value.trim()) {
			post('signInCode', { code: code.value });
			code.value = '';
		}
	};
	const code = h('input.code-input', {
		type: 'text', placeholder: 'Paste the code here', autocomplete: 'off', spellcheck: false, 'aria-label': 'Sign-in code',
		onkeydown: event => {
			if (event.key === 'Enter' && !event.isComposing) {
				event.preventDefault();
				submit();
			}
		},
	});
	return h('div.sign-in-code', null, h(error ? 'div.bad' : 'div.dim', null, error ?? 'Only if the browser shows you a code:'), h('div.code-row', null, code, h('button.secondary', { onclick: submit }, 'Continue')));
}

export function drawSignIn(signIn: SignInState) {
	signInCard.hidden = signIn.phase === 'idle';
	switch (signIn.phase) {
		case 'idle': break;
		case 'starting':
		case 'checking':
			show(`Sign In to ${signIn.agent.name}`, signIn.phase === 'starting' ? 'Opening your browser…' : 'Checking your sign-in…', actions(close('Cancel')));
			break;
		case 'waiting':
			show('Finish in Your Browser', `${signIn.agent.name} keeps the sign-in. Wanda never sees your password.`,
				actions(action('Open Link Again', () => { post('signInOpen'); }), action('Copy Link', () => { post('signInCopy'); }), close('Cancel')), codeField(signIn.error), otherWays(signIn.agent));
			break;
		case 'done': {
			const last = chat.items.at(-1), failed = last?.k === 'error' && last.reason === 'auth';
			show(`Signed In to ${signIn.agent.name}`, signIn.account ? `Your ${signIn.account} plan is ready to use.` : 'Your account is ready to use.',
				actions(failed && h('button.primary', { onclick: () => { post('signInCancel'); retry(); } }, 'Send Message Again'), close(failed ? 'Close' : 'Done')));
			break;
		}
		case 'failed':
			show('Sign-In Did Not Finish', signIn.error,
				actions(h('button.primary', { onclick: () => { post('signIn'); } }, 'Try Again'), signIn.agent.terminal && action('Use Terminal Instead', () => { post('signInTerminal'); }), close('Close')), otherWays(signIn.agent));
			break;
	}
}
