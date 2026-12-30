import { Effect } from 'effect';
import { FileError, messageOf } from './errors.ts';

/** Runs a call of `node:fs/promises`. */
export const file = <A>(run: () => Promise<A>) => Effect.tryPromise({
	try: run,
	catch: cause => new FileError({ message: messageOf(cause), code: cause instanceof Error && 'code' in cause ? String(cause.code) : undefined, cause }),
});
