import { Effect, Fiber } from 'effect';

/** Runs one effect per key at a time. A later call joins the one that runs, and a caller that is interrupted does not end it for the others. */
export const makeShared = Effect.fnUntraced(function* <A, E>() {
	const scope = yield* Effect.scope;
	const running = new Map<string, Fiber.Fiber<A, E>>();
	return Effect.fnUntraced(function* (key: string, effect: Effect.Effect<A, E>) {
		let fiber = running.get(key);
		if (!fiber) {
			fiber = yield* effect.pipe(Effect.ensuring(Effect.sync(() => running.delete(key))), Effect.forkIn(scope));
			running.set(key, fiber);
		}
		return yield* Fiber.join(fiber);
	});
});
