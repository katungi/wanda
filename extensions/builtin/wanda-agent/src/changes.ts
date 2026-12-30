import fs from 'node:fs';
import path from 'node:path';
import { Cause, Effect, Fiber } from 'effect';
import type { Scope } from 'effect';
import { summarize } from './diff.ts';
import { file } from './files.ts';
import type { Change } from './items.ts';

const maxTrackedFile = 2 << 20;

/** The text of a file, null if there is none, undefined if it cannot be known. */
type Text = string | null | undefined;

const readText = (name: string) => file(async () => {
	const stat = await fs.promises.stat(name);
	return stat.isFile() && stat.size <= maxTrackedFile ? await fs.promises.readFile(name, 'utf8') : undefined;
}).pipe(Effect.catch((error): Effect.Effect<Text> => error.code === 'ENOENT' ? Effect.succeed(null) : Effect.logWarning('Reading a file that an agent edits failed:', Cause.fail(error)).pipe(Effect.as(undefined))));

/** An edit as the agent tells it: often only the lines around it. */
export interface Edit {
	readonly path: string;
	readonly old: string | null;
	readonly new: string;
}

/** What is known of a step that is not done. It ends with the step, because the file can change by other hands after it. */
interface Step {
	/** The files as they were when the agent said it would change them. */
	readonly early: Map<string, Effect.Effect<Text>>;
	/** The same, from the agent itself. */
	readonly originals: Map<string, string | null>;
	edits: ReadonlyArray<Edit>;
}

/** A changed file, as the panel lists it. */
export interface ChangedFile {
	readonly path: string;
	readonly name: string;
	readonly folder: string;
	readonly add: number;
	readonly del: number;
	readonly created: boolean;
	readonly deleted: boolean;
}

/** What the edits of a chat replaced, so they can be reviewed and undone. Every path is absolute. */
export class Changes {
	private readonly files: Map<string, Change>;
	private readonly steps = new Map<string, Step>();
	private tracking: Fiber.Fiber<void> | undefined;
	private readonly scope: Scope.Scope;
	private readonly changed: () => void;

	constructor(saved: ReadonlyArray<readonly [string, Change]>, scope: Scope.Scope, changed: () => void) {
		this.files = new Map(saved.map(([name, change]) => [name, { ...change }]));
		this.scope = scope;
		this.changed = changed;
	}

	toJSON() {
		return [...this.files];
	}
	get paths() {
		return [...this.files.keys()];
	}
	/** The text of a changed file before the chat's first edit. */
	before(name: string) {
		return this.files.get(name)?.before;
	}
	list(cwd: string) {
		return [...this.files].map(([name, { before, after }]): ChangedFile => {
			const { add, del } = summarize(before, after);
			return { path: name, name: path.basename(name), folder: path.dirname(path.relative(cwd, name)).replace(/^\.$/, ''), add, del, created: before === null, deleted: after === null };
		});
	}

	// The steps of an agent

	private step(id: string) {
		const step: Step = this.steps.get(id) ?? { early: new Map(), originals: new Map(), edits: [] };
		this.steps.set(id, step);
		return step;
	}

	/** The step is about to change these files. */
	readonly expect = Effect.fnUntraced({ self: this }, function* (id: string, files: ReadonlyArray<string>) {
		const { early } = this.step(id);
		for (const name of files) {
			if (!early.has(name)) {
				// Right away: the agent can write it at any moment.
				early.set(name, Fiber.join(yield* readText(name).pipe(Effect.forkIn(this.scope, { startImmediately: true }))));
			}
		}
	});
	/** The agent's own word for what a file was before the step. */
	original(id: string, name: string, text: string | null) {
		this.step(id).originals.set(name, text);
	}
	edits(id: string, edits: ReadonlyArray<Edit>) {
		this.step(id).edits = edits;
	}
	/** The step is done, so its edits are in the files. Does not wait until they are read. */
	readonly completed = Effect.fnUntraced({ self: this }, function* (id: string) {
		// One after the other, because each builds on what the one before found.
		const before = this.tracking;
		this.tracking = yield* (before ? Fiber.await(before) : Effect.void).pipe(
			Effect.andThen(this.track(id)),
			Effect.catchCause(cause => Effect.logWarning('Following an edit failed:', cause)),
			Effect.forkIn(this.scope));
	});
	/** The step ended without its edits. */
	dropped(id: string) {
		this.steps.delete(id);
	}
	/** The turn is over: waits for the edits it made, and drops the steps it left open. */
	readonly settled = Effect.gen({ self: this }, function* () {
		if (this.tracking) {
			yield* Fiber.await(this.tracking);
		}
		this.steps.clear();
	});

	/** Remembers the text an edit replaced. An edit whose old text cannot be known for sure stays out of the list. */
	private readonly track = Effect.fnUntraced({ self: this }, function* (id: string) {
		const step = this.steps.get(id);
		this.steps.delete(id);
		if (!step?.edits.length) {
			return;
		}
		for (const name of new Set(step.edits.map(edit => edit.path))) {
			const after = yield* readText(name), early = yield* step.early.get(name) ?? Effect.undefined;
			for (const other of this.steps.values()) {
				other.early.delete(name); // It was read before this edit.
			}
			if (after === undefined) {
				continue;
			}
			const before = replaced(step.edits.filter(edit => edit.path === name), after, early, step.originals.get(name));
			const change = this.files.get(name);
			if (!change) {
				if (before !== undefined && before !== after) {
					this.files.set(name, { before, after });
				}
			} else if (change.before === after) {
				this.files.delete(name);
			} else {
				change.mixed ||= before !== undefined && before !== change.after;
				change.after = after;
			}
		}
		this.changed();
	});

	// The user's word on them

	keep(files: ReadonlyArray<string>) {
		for (const name of files) {
			this.files.delete(name);
		}
		this.changed();
	}

	/** The files that also changed outside this chat, so undoing would lose that work. */
	readonly conflicts = Effect.fn('Changes.conflicts')({ self: this }, function* (files: ReadonlyArray<string>) {
		return yield* Effect.filter(files, name => {
			const change = this.files.get(name);
			return change ? (change.mixed ? Effect.succeed(true) : readText(name).pipe(Effect.map(text => text !== change.after))) : Effect.succeed(false);
		});
	});

	/** Puts the files back. Those before one that cannot be written stay undone. */
	readonly undo = Effect.fn('Changes.undo')({ self: this }, function* (files: ReadonlyArray<string>) {
		for (const name of files) {
			const before = this.before(name);
			if (before === undefined) {
				continue;
			}
			yield* file(async () => {
				if (before === null) {
					await fs.promises.rm(name, { force: true });
				} else {
					await fs.promises.mkdir(path.dirname(name), { recursive: true });
					await fs.promises.writeFile(name, before);
				}
			});
			this.files.delete(name);
		}
	}, Effect.ensuring(Effect.sync(() => { this.changed(); })));
}

/** The text of a file before these edits left it as `after`, by the first of the ways that knows. */
function replaced(edits: ReadonlyArray<Edit>, after: string | null, early: Text, original: Text) {
	if (original !== undefined) {
		return original;
	}
	const [only] = edits;
	if (only && edits.length === 1 && only.new === after) {
		return only.old;
	}
	if (early !== undefined && early !== after) {
		return early;
	}
	return after === null ? undefined : edits.reduceRight<string | undefined>((text, edit) => {
		const parts = edit.new ? text?.split(edit.new) : undefined;
		return parts?.length === 2 && edit.old !== null ? parts.join(edit.old) : undefined;
	}, after);
}
