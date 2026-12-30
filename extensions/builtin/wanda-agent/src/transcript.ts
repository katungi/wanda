import { Deferred, Effect } from 'effect';
import { summarize } from './diff.ts';
import { providerErrorIn } from './dialects.ts';
import type { Step } from './dialects.ts';
import { cancelled, savedItems, settle } from './items.ts';
import type { Item, PlanItem, SavedThread, ToolItem } from './items.ts';
import { textOf } from './protocol.ts';
import type { ChunkUpdate, Permission, PermissionOutcome } from './protocol.ts';

/** What the panel draws of a chat, and the questions in it that wait for the user. Tells of every change by itself. */
export class Transcript {
	readonly items: ReadonlyArray<Item>;
	private readonly list: Array<Item>;
	private readonly waiting = new Map<string, Deferred.Deferred<PermissionOutcome>>();
	/** An item by its index, or how many questions wait. */
	private readonly changed: (what: number | 'questions') => void;

	constructor(saved: SavedThread, changed: (what: number | 'questions') => void) {
		this.items = this.list = savedItems(saved);
		this.changed = changed;
		this.list.forEach(settle);
	}

	get questions() {
		return this.waiting.size;
	}

	push(item: Item) {
		const last = this.list.length - 1, before = this.list[last];
		if (before?.k === 'thought' && settle(before)) {
			this.changed(last);
		}
		this.changed(this.list.push(item) - 1);
	}

	/** A piece of a message, or of what the agent thinks. */
	append(k: 'text' | 'thought', { content, messageId: mid }: Pick<ChunkUpdate, 'content' | 'messageId'>) {
		const text = textOf(content), index = this.list.length - 1, last = this.list[index];
		if (last?.k === k && last.mid === mid && !('end' in last && last.end)) {
			last.text += text;
			this.changed(index);
		} else if (text) {
			this.push(k === 'thought' ? { k, text, mid, start: Date.now() } : { k, text, mid });
		}
	}

	/** A new list of to-dos replaces the one in this turn. */
	plan(entries: PlanItem['entries']) {
		const turn = this.list.findLastIndex(item => item.k === 'user');
		const index = this.list.findIndex((item, i) => i > turn && item.k === 'plan'), item = this.list[index];
		if (item?.k === 'plan') {
			item.entries = entries;
			this.changed(index);
		} else if (entries.length) {
			this.push({ k: 'plan', entries });
		}
	}

	/** Takes the provider's error out of the reply, if the agent left it there. */
	takeProviderError() {
		const index = this.list.length - 1, item = this.list[index];
		const found = item?.k === 'text' ? providerErrorIn(item.text) : undefined;
		if (item?.k !== 'text' || !found) {
			return undefined;
		}
		item.text = found.rest;
		this.changed(index);
		return found.message;
	}

	/** Ends what the turn left open. */
	readonly settle = Effect.gen({ self: this }, function* () {
		yield* this.cancelQuestions;
		this.list.forEach((item, i) => {
			if (settle(item)) {
				this.changed(i);
			}
		});
	});

	// Steps

	/** Changes the latest step of that name. Undefined if there is none. */
	private edit(id: string, change: (item: ToolItem) => void) {
		const index = this.list.findLastIndex(item => item.k === 'tool' && item.id === id), item = this.list[index];
		if (item?.k !== 'tool') {
			return undefined;
		}
		change(item);
		this.changed(index);
		return item;
	}

	/** Takes over what the agent says of a step, `started` when it is the first it says. Undefined if the step does not show by itself. */
	step(step: Step, started: boolean): ToolItem | undefined {
		if (step.parent !== undefined) {
			// A subagent's steps show as its latest one, not as steps of the chat.
			this.edit(step.parent, item => {
				item.steps = (item.steps ?? 0) + (started ? 1 : 0);
				item.step = step.title ?? item.step;
			});
		}
		const merge = (item: ToolItem) => {
			item.kind = step.edits.length ? 'edit' : step.kind ?? item.kind;
			item.title = step.title ?? item.title;
			item.status = step.status ?? item.status;
			item.locations = step.locations ?? item.locations;
			item.command = step.command ?? item.command;
			item.about = step.about ?? item.about;
			item.output = step.output ?? (item.output || step.rawOutput);
			if (step.edits.length) {
				item.diffs = step.edits.map(({ path, old, new: text }) => ({ path, ...summarize(old, text) }));
			}
		};
		const known = this.edit(step.id, merge);
		if (known || (step.parent !== undefined && !step.edits.length)) {
			return known;
		}
		const item: ToolItem = { k: 'tool', id: step.id, kind: 'other', title: '', status: 'pending', diffs: [] };
		merge(item);
		this.push(item);
		return item;
	}

	// Questions

	/** Asks the user about a step, and waits for the answer. */
	readonly ask = Effect.fnUntraced({ self: this }, function* (id: string, options: Permission['options']) {
		yield* this.answer(id, undefined); // An agent that asks twice about one step waits for the last question only.
		const question = yield* Deferred.make<PermissionOutcome>();
		this.edit(id, item => { item.ask = options.map(({ optionId, name, kind }) => ({ id: optionId, name, kind })); });
		this.waiting.set(id, question);
		this.changed('questions');
		return yield* Deferred.await(question);
	});

	/** Answers what the agent asked about a step. No option means no answer. */
	readonly answer = Effect.fnUntraced({ self: this }, function* (id: string, optionId: string | undefined) {
		const question = this.waiting.get(id);
		if (!question) {
			return;
		}
		this.waiting.delete(id);
		let outcome: PermissionOutcome = cancelled;
		this.edit(id, item => {
			const option = item.ask?.find(each => each.id === optionId);
			delete item.ask;
			if (option) {
				outcome = { outcome: 'selected', optionId: option.id };
				item.rejected = option.kind.startsWith('reject') || item.rejected;
			}
		});
		this.changed('questions');
		yield* Deferred.succeed(question, outcome);
	});

	readonly cancelQuestions = Effect.suspend(() => Effect.forEach([...this.waiting.keys()], id => this.answer(id, undefined), { discard: true }));
}
