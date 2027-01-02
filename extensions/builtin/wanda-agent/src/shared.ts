import { Effect, Fiber } from 'effect';
import type { Scope } from 'effect';

/** Runs the effect, or joins the one that runs under this key. A caller that is interrupted does not end it for the others. */
export type Shared<A, E> = (key: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;

/** Runs one effect per key at a time, each as long as the scope. */
export function makeShared<A, E>(scope: Scope.Scope): Shared<A, E> {
	const running = new Map<string, Fiber.Fiber<A, E>>();
	return Effect.fnUntraced(function* (key: string, effect: Effect.Effect<A, E>) {
		const existing = running.get(key);
		if (existing) {
			return yield* Fiber.join(existing);
		}
		const own = yield* effect.pipe(Effect.ensuring(Effect.sync(() => running.delete(key))), Effect.forkIn(scope));
		running.set(key, own);
		return yield* Fiber.join(own);
	});
}
