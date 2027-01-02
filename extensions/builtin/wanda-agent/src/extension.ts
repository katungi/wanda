import { Cause, Effect, FiberSet, Layer, ManagedRuntime, Scope } from 'effect';
import { commands, window } from 'vscode';
import type { ExtensionContext } from 'vscode';
import { makeAgentSetup } from './agent-setup.ts';
import { Agents } from './agents.ts';
import { ChatView } from './chat-view.ts';
import { Connections } from './connections.ts';
import { channelLogger, execute, makeRun } from './editor.ts';
import { decodeAgentChoice, decodeAgentId, decodeSetUp } from './messages.ts';
import { makeOnboarding } from './onboarding.ts';
import { Processes } from './processes.ts';
import { fieldsOf } from './protocol.ts';
import { AgentSettings } from './settings.ts';

/** How long the window waits at its end for what the chats still do, such as a look at an edited file. */
const settleTimeout = '2 seconds';

/** Registers all that the extension offers, until the scope closes. */
const start = Effect.fnUntraced(function* (context: ExtensionContext) {
	const run = yield* makeRun, promise = yield* FiberSet.makeRuntimePromise();
	const connections = yield* Connections, setup = yield* makeAgentSetup(new AgentSettings(context));
	// Closes after the finalizer below, so the last save of a chat still begins, and is waited for.
	const chatScope = yield* Scope.fork(yield* Effect.scope);
	const chat = yield* ChatView.make(context, setup, run).pipe(Effect.provideService(Scope.Scope, chatScope));
	const onboarding = yield* makeOnboarding(context, setup, chat, run);
	/** The caller of the command gets what the effect gives, or its error, which the log has too. */
	const command = <A, E>(id: string, effect: (argument: unknown) => Effect.Effect<A, E>) => {
		context.subscriptions.push(commands.registerCommand(id, (argument: unknown) => promise(effect(argument).pipe(Effect.tapCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(`${id} failed:`, cause))))));
	};
	command('wanda.newChat', () => execute('wanda.chat.focus').pipe(Effect.andThen(chat.newChat)));
	command('wanda.history', () => execute('wanda.chat.focus').pipe(Effect.andThen(Effect.sync(() => { chat.showHistory(); }))));
	command('wanda.addToChat', () => chat.addSelection);
	command('wanda.onboarding', () => onboarding.show);
	command('wanda.restartAgents', () => connections.restart);
	// The editor's own onboarding (native/crates/app/src/onboarding/agents.rs) asks and chooses with these.
	command('wanda.agents.detect', () => setup.refresh);
	command('wanda.agents.choose', choice => decodeAgentChoice(choice).pipe(Effect.flatMap(setup.choose)));
	// It does not wait for the user to sign in.
	command('wanda.agents.run', agent => decodeSetUp(agent).pipe(Effect.flatMap(({ id, login }) => Effect.sync(() => { run(setup.setUp(id, login ?? false)); }))));
	command('wanda.agents.signIn', agent => decodeAgentId(agent).pipe(Effect.flatMap(({ id }) => setup.signInTo(id))));
	command('wanda.agents.cancelSignIn', () => setup.cancelSignIn);
	// Before all else ends, so that a chat hears why its agent did.
	yield* Effect.addFinalizer(() => Effect.all([setup.cancelSignIn, connections.dispose], { concurrency: 'unbounded', discard: true }).pipe(
		Effect.andThen(chat.settled.pipe(Effect.timeoutOption(settleTimeout), Effect.interruptible))));
});

let runtime: ManagedRuntime.ManagedRuntime<never, never> | undefined;

export function activate(context: ExtensionContext) {
	const log = window.createOutputChannel('Wanda Agents');
	context.subscriptions.push(log);
	runtime = ManagedRuntime.make(Layer.effectDiscard(start(context)).pipe(
		Layer.provide(Connections.layer({ version: String(fieldsOf(context.extension.packageJSON)['version']) })),
		Layer.provide(Agents.layer({ storage: context.globalStorageUri.fsPath, extensionDir: context.extensionPath })),
		Layer.provide(Processes.layer),
		Layer.provide(channelLogger(log))));
	runtime.runSync(Effect.void);
}

/** Ends every process Wanda started. The extension host waits for it before it exits. */
export const deactivate = () => runtime?.dispose();
