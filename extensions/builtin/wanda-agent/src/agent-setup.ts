import os from 'node:os';
import { Cause, Data, Effect, Option, PubSub } from 'effect';
import { Uri, env, window, workspace } from 'vscode';
import { Agents, listAgents } from './agents.ts';
import type { Agent } from './agents.ts';
import { editor, execute, makeRun, showError } from './editor.ts';
import type { EditorError } from './errors.ts';
import type { AgentChoice, SignInMessage } from './messages.ts';
import { output } from './processes.ts';
import type { AgentSettings } from './settings.ts';
import { canSignIn, makeSignIn } from './signin.ts';
import type { SignInState } from './signin.ts';
import { findSource, isNewer, makeLatest, versionIn } from './updates.ts';
import type { Update } from './updates.ts';

/** What the setup of the agents tells the chats. */
export type AgentEvent = Data.TaggedEnum<{
	/** The agents, or which of them to offer. */
	AgentsChanged: object;
	SignInChanged: { readonly signIn: SignInState };
	/** The user wants to chat with this one. */
	Chosen: { readonly id: string };
	/** Comes before the page hears of it: a message sent again then needs a process that started signed in. */
	SignedIn: { readonly id: string };
	/** Another version of it is installed now, so a process that runs is still the old one. */
	Updated: { readonly id: string };
}>;
const { AgentsChanged, SignInChanged, Chosen, SignedIn, Updated, $match } = Data.taggedEnum<AgentEvent>();
export const matchAgentEvent = $match;

const list = () => listAgents(workspace.getConfiguration('wanda').get('customAgents'));
const agent = (id: string | undefined) => list().find(each => each.id === id);

const runInTerminal = (command: string | undefined) => Effect.sync(() => {
	if (command) {
		const terminal = window.createTerminal({ name: 'Set Up Agent', cwd: os.homedir() });
		terminal.show();
		terminal.sendText(command);
	}
});

/** How a sign-in ended. One that could not begin has no agent. */
type SignInEnd = SignInState | { readonly phase: 'failed'; readonly error: string };

/** Which agents there are, which the user wants, and how each is made ready. For the chat, the setup page and the editor's own onboarding. */
export const makeAgentSetup = Effect.fnUntraced(function* (settings: AgentSettings) {
	const agents = yield* Agents;
	const scope = yield* Effect.scope, run = yield* makeRun;
	const events = yield* PubSub.unbounded<AgentEvent>();
	const tell = (event: AgentEvent) => { PubSub.publishUnsafe(events, event); };

	/** The agents for the picker of a chat. The one the chat has stays listed. */
	const offered = (current: string | undefined) => {
		const { hidden, detected } = settings;
		return list().filter(({ id }) => id === current || !hidden.includes(id)).map(({ id, name }) => ({ id, name, installed: detected.find(info => info.id === id)?.installed ?? true }));
	};

	const latest = makeLatest();
	/** The version of each installed agent at the last look, and the newer one there is. */
	const versions = new Map<string, { readonly version: string; readonly update: Update | undefined }>();
	const lookAtVersion = Effect.fnUntraced(function* (wanted: Agent) {
		const found = Option.getOrUndefined(yield* Effect.option(agents.locate(wanted)));
		const source = found && (yield* findSource(wanted, found.command));
		const version = source && versionIn((yield* output(found.command, ['--version'], found.env)).text);
		if (!version) {
			return;
		}
		const to = yield* latest(source), before = versions.get(wanted.id);
		versions.set(wanted.id, { version, update: to && isNewer(to, version) ? { from: version, to, command: source.command } : undefined });
		if (before && before.version !== version) {
			tell(Updated({ id: wanted.id }));
		}
	});
	const lookForUpdates = Effect.fnUntraced(function* (wanted: ReadonlyArray<Agent>) {
		if (workspace.getConfiguration('wanda').get('checkAgentUpdates') === false) {
			versions.clear();
		} else {
			yield* Effect.forEach(wanted, lookAtVersion, { concurrency: 'unbounded', discard: true });
		}
		tell(AgentsChanged());
	});
	// An update runs elsewhere, so look again when it can be over. Only at the agents that have one.
	const lookAgain = () => {
		const behind = list().filter(({ id }) => versions.get(id)?.update);
		if (behind.length) {
			run(lookForUpdates(behind));
		}
	};
	yield* Effect.acquireRelease(
		Effect.sync(() => [window.onDidChangeWindowState(({ focused }) => { if (focused) { lookAgain(); } }), window.onDidEndTerminalShellExecution(lookAgain), window.onDidCloseTerminal(lookAgain)]),
		listeners => Effect.sync(() => { for (const listener of listeners) { listener.dispose(); } }));

	/** Looks which agents are installed and signed in. Nobody waits for the network, so their updates follow by themselves. */
	const refresh = Effect.gen(function* () {
		const detected = yield* agents.detect(list());
		yield* settings.saveDetected(detected);
		tell(AgentsChanged());
		const { hidden } = settings;
		yield* lookForUpdates(list().filter(({ id, updates }) => updates && !hidden.includes(id) && detected.some(info => info.id === id && info.installed))).pipe(Effect.forkIn(scope));
		return detected;
	});

	const signIn = yield* makeSignIn({
		changed: state => {
			if (state.phase === 'done') {
				tell(SignedIn({ id: state.agent.id }));
			}
			tell(SignInChanged({ signIn: state }));
		},
		done: refresh.pipe(Effect.asVoid, Effect.catch(error => Effect.logWarning('Looking for agents after a sign-in failed:', Cause.fail(error)))),
	});
	/** The agent the sign-in card is about. */
	const signingIn = () => { const { state } = signIn; return state.phase === 'idle' ? undefined : state.agent.id; };

	/** New chats start with this agent. */
	const prefer = Effect.fn('AgentSetup.prefer')(function* (id: string) {
		yield* settings.prefer(id);
		tell(Chosen({ id }));
	});

	/** The agents to offer in chats, and the one that new chats start with. No selection offers all of them. */
	const choose = Effect.fn('AgentSetup.choose')(function* ({ selected, default: id }: AgentChoice) {
		yield* settings.hide(selected?.length ? list().filter(each => !selected.includes(each.id)).map(each => each.id) : []);
		yield* settings.finishSetup;
		if (id && agent(id)) {
			yield* prefer(id);
		}
		tell(AgentsChanged());
	});

	/** Gives how it ended. */
	const signInTo = Effect.fn('AgentSetup.signInTo')(function* (id: string, way?: string) {
		const wanted = agent(id);
		if (!canSignIn(wanted)) {
			const failed: SignInEnd = { phase: 'failed', error: `${wanted?.name ?? 'This agent'} cannot sign in from here.` };
			return failed;
		}
		const state: SignInEnd = yield* signIn.start(wanted, way);
		return state;
	});

	/** Makes an agent ready: the sign-in in the chat where there is one, otherwise its own command in a terminal. */
	const setUp = Effect.fn('AgentSetup.setUp')(function* (id: string, login: boolean) {
		const wanted = agent(id);
		if (login && canSignIn(wanted)) {
			yield* execute('wanda.chat.focus');
			yield* signInTo(id);
		} else {
			yield* runInTerminal(login ? wanted?.login : settings.detected.find(info => info.id === id)?.install ?? wanted?.install);
		}
	});

	const updateOf = (id: string) => versions.get(id)?.update;
	/** Updates an agent with its own command, where the user can follow it. */
	const update = (id: string) => runInTerminal(updateOf(id)?.command);

	const withLink = (use: (link: string) => Effect.Effect<unknown, EditorError>) => Effect.suspend(() => (signIn.link ? use(signIn.link) : Effect.void));

	/** What the sign-in card of the page asks for. `current` is the agent of the chat it is in. */
	const receive = Effect.fnUntraced(function* (message: SignInMessage, current: string | undefined) {
		switch (message.type) {
			case 'login': return yield* current ? setUp(current, true) : Effect.void;
			case 'signIn': {
				const id = signingIn() ?? current;
				yield* message.instead ? signIn.cancel : Effect.void;
				return yield* id ? signInTo(id, message.method ?? undefined) : Effect.void;
			}
			case 'signInCode': return yield* signIn.submit(message.code) ? Effect.void : showError('That is not a sign-in code. Copy the whole code from the browser.');
			case 'signInOpen': return yield* withLink(link => editor(() => env.openExternal(Uri.parse(link))));
			case 'signInCopy': return yield* withLink(link => editor(() => env.clipboard.writeText(link)));
			case 'signInCancel': return yield* signIn.cancel;
			case 'signInTerminal': {
				const command = agent(signingIn())?.login;
				yield* signIn.cancel;
				return yield* runInTerminal(command);
			}
		}
	});

	return {
		settings, agent, offered, refresh, prefer, choose, signInTo, setUp, updateOf, update, receive,
		get signInState() { return signIn.state; },
		cancelSignIn: signIn.cancel,
		/** What happens from a subscription on. */
		events: PubSub.subscribe(events),
	};
});
export type AgentSetup = Effect.Success<ReturnType<typeof makeAgentSetup>>;
