import os from 'node:os';
import { Effect } from 'effect';
import { Uri, env, window, workspace } from 'vscode';
import { Agents, listAgents } from './agents.ts';
import { editor, execute, showError } from './editor.ts';
import type { EditorError } from './errors.ts';
import type { AgentChoice, SignInMessage } from './messages.ts';
import type { AgentSettings } from './settings.ts';
import { canSignIn, makeSignIn } from './signin.ts';
import type { SignInState } from './signin.ts';

/** Who shows the agents, the chat panel, and what it has to do about them. */
export interface AgentSetupHost {
	/** The agents, or which of them to offer. */
	readonly agentsChanged: () => void;
	readonly signInChanged: (state: SignInState) => void;
	/** The user wants to chat with this one. */
	readonly chosen: (id: string) => Effect.Effect<void>;
	readonly signedIn: (id: string) => Effect.Effect<void>;
}

const list = () => listAgents(workspace.getConfiguration('wanda').get('customAgents'));
const agent = (id: string | undefined) => list().find(each => each.id === id);

const runInTerminal = (command: string | undefined) => Effect.sync(() => {
	if (command) {
		const terminal = window.createTerminal({ name: 'Set Up Agent', cwd: os.homedir() });
		terminal.show();
		terminal.sendText(command);
	}
});

/** Which agents there are, which the user wants, and how each is made ready. For the chat, the setup page and the editor's own onboarding. */
export const makeAgentSetup = Effect.fnUntraced(function* (settings: AgentSettings) {
	const agents = yield* Agents;
	let host: AgentSetupHost | undefined;
	const signIn = yield* makeSignIn({ changed: state => { host?.signInChanged(state); } });

	/** The agents for the picker of a chat. The one the chat has stays listed. */
	const offered = (current: string | undefined) => {
		const { hidden, detected } = settings;
		return list().filter(({ id }) => id === current || !hidden.includes(id)).map(({ id, name }) => ({ id, name, installed: detected.find(info => info.id === id)?.installed ?? true }));
	};

	/** Looks which agents are installed and signed in. */
	const refresh = Effect.gen(function* () {
		const detected = yield* agents.detect(list());
		yield* settings.saveDetected(detected);
		host?.agentsChanged();
		return detected;
	});

	/** New chats start with this agent. */
	const prefer = Effect.fn('AgentSetup.prefer')(function* (id: string) {
		yield* settings.prefer(id);
		yield* host?.chosen(id) ?? Effect.void;
	});

	/** The agents to offer in chats, and the one that new chats start with. No selection offers all of them. */
	const choose = Effect.fn('AgentSetup.choose')(function* ({ selected, default: id }: AgentChoice) {
		yield* settings.hide(selected?.length ? list().filter(each => !selected.includes(each.id)).map(each => each.id) : []);
		yield* settings.finishSetup;
		if (id && agent(id)) {
			yield* prefer(id);
		}
		host?.agentsChanged();
	});

	/** Gives how it ended. */
	const signInTo = Effect.fn('AgentSetup.signInTo')(function* (id: string, way?: string) {
		const wanted = agent(id);
		if (!canSignIn(wanted)) {
			const failed: SignInState = { phase: 'failed', error: `${wanted?.name ?? 'This agent'} cannot sign in from here.` };
			return failed;
		}
		const state = yield* signIn.start(wanted, way);
		if (state.phase === 'done') {
			yield* refresh;
			yield* host?.signedIn(id) ?? Effect.void;
		}
		return state;
	});

	/** Makes an agent ready: the sign-in in the chat where there is one, otherwise its own command in a terminal. */
	const setUp = Effect.fn('AgentSetup.setUp')(function* (id: string, login: boolean) {
		const wanted = agent(id);
		if (login && canSignIn(wanted)) {
			yield* execute('wanda.chat.focus');
			yield* signInTo(id);
		} else {
			yield* runInTerminal(login ? wanted?.login : wanted?.install);
		}
	});

	const withLink = (use: (link: string) => Effect.Effect<unknown, EditorError>) => Effect.suspend(() => (signIn.link ? use(signIn.link) : Effect.void));

	/** What the sign-in card of the page asks for. `current` is the agent of the chat it is in. */
	const receive = Effect.fnUntraced(function* (message: SignInMessage, current: string | undefined) {
		switch (message.type) {
			case 'login': return yield* current ? setUp(current, true) : Effect.void;
			case 'signIn': {
				const id = signIn.state.agent?.id ?? current;
				yield* message.instead ? signIn.cancel : Effect.void;
				return yield* id ? signInTo(id, message.method ?? undefined) : Effect.void;
			}
			case 'signInCode': return yield* signIn.submit(message.code) ? Effect.void : showError('That is not a sign-in code. Copy the whole code from the browser.');
			case 'signInOpen': return yield* withLink(link => editor(() => env.openExternal(Uri.parse(link))));
			case 'signInCopy': return yield* withLink(link => editor(() => env.clipboard.writeText(link)));
			case 'signInCancel': return yield* signIn.cancel;
			case 'signInTerminal': {
				const command = agent(signIn.state.agent?.id)?.login;
				yield* signIn.cancel;
				return yield* runInTerminal(command);
			}
		}
	});

	return {
		settings, agent, offered, refresh, prefer, choose, signInTo, setUp, receive,
		get signInState() { return signIn.state; },
		cancelSignIn: signIn.cancel,
		/** From now on this host hears of changes. */
		serve: (next: AgentSetupHost) => { host = next; },
	};
});
export type AgentSetup = Effect.Success<ReturnType<typeof makeAgentSetup>>;
