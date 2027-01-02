// VS Code's calls as effects.
import { Cause, Effect, FiberSet, Logger, Option } from 'effect';
import type { Schema } from 'effect';
import { commands, window } from 'vscode';
import type { Memento, OutputChannel } from 'vscode';
import { EditorError, messageOf } from './errors.ts';

export const editor = <A>(call: () => Thenable<A>) => Effect.tryPromise({ try: async () => await call(), catch: cause => new EditorError({ message: messageOf(cause), cause }) });
export const execute = (command: string, ...args: ReadonlyArray<unknown>) => editor(() => commands.executeCommand(command, ...args));

/** Does not wait until the user closes it. */
export const showError = (text: string) => Effect.sync(() => { void window.showErrorMessage(text); });

/** What a state keeps under a key. A value of the wrong shape counts as none. */
export const stored = <A>(state: Memento, key: string, decode: (value: unknown) => Option.Option<A>) => Option.getOrUndefined(decode(state.get(key)));

/** Starts what an event of VS Code asks for. The log and the user hear why it failed. */
export type Run = (effect: Effect.Effect<unknown, { readonly message: string } | Schema.SchemaError>) => void;
export const makeRun = Effect.gen(function* () {
	const fork = yield* FiberSet.makeRuntime();
	const run: Run = effect => {
		fork(effect.pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause).pipe(Effect.andThen(showError(messageOf(Cause.squash(cause))))))));
	};
	return run;
});

/** Writes what the agents and the extension say to an output channel, in place of the console. */
export const channelLogger = (channel: OutputChannel) => Logger.layer([Logger.make(({ message, cause }) => {
	const words = [message].flat().map(String);
	channel.appendLine([...words, ...cause.reasons.length ? [Cause.pretty(cause)] : []].join(' '));
})]);
