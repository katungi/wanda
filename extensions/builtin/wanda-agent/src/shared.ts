import { Effect, Exit, Fiber } from 'effect';
import type { Scope } from 'effect';

export interface Shared<A, E> {
	/** Runs the effect, or joins the one that runs under this key. A caller that is interrupted does not end it for the others. */
	readonly run: (key: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
	/** The next call starts anew. */
	readonly forget: (key: string) => void;
	/** The same, and ends the one that runs. */
	readonly cancel: (key: string) => Effect.Effect<void>;
}

/** Runs one effect per key at a time, each as long as the scope. `keep`: what succeeded also answers later calls, until it is forgotten. */
export function makeShared<A, E>(scope: Scope.Scope, { keep = false }: { readonly keep?: boolean } = {}): Shared<A, E> {
	const running = new Map<string, Fiber.Fiber<A, E>>();
	const run = Effect.fnUntraced(function* (key: string, effect: Effect.Effect<A, E>) {
		const existing = running.get(key);
		if (existing) {
			return yield* Fiber.join(existing);
		}
		const own: Fiber.Fiber<A, E> = yield* effect.pipe(
			Effect.onExit(exit => Effect.sync(() => {
				if (running.get(key) === own && !(keep && Exit.isSuccess(exit))) {
					running.delete(key);
				}
			})),
			Effect.forkIn(scope));
		running.set(key, own);
		return yield* Fiber.join(own);
	});
	const forget = (key: string) => { running.delete(key); };
	const cancel = (key: string) => Effect.suspend(() => {
		const own = running.get(key);
		forget(key);
		return own ? Fiber.interrupt(own) : Effect.void;
	});
	return { run, forget, cancel };
}
