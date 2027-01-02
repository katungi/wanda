import crypto from 'node:crypto';
import path from 'node:path';
import { Cause, Effect, Option } from 'effect';
import type { Context, Scope } from 'effect';
import { workspace } from 'vscode';
import type { ExtensionContext } from 'vscode';
import type { AgentSetup } from './agent-setup.ts';
import { makeChats } from './chats.ts';
import type { Chats } from './chats.ts';
import { Connections } from './connections.ts';
import { showError } from './editor.ts';
import type { Picker } from './pickers.ts';
import { Thread } from './thread.ts';
import type { Changed, ThreadHost } from './thread.ts';

const firstFolder = () => workspace.workspaceFolders?.[0]?.uri.fsPath;

/** Who shows the current chat. */
export interface OpenChatsHost {
	/** Something of the current chat changed, or the list of chats, which is part of its `state`. */
	readonly changed: (what: Changed) => void;
	/** Another chat is the current one. */
	readonly switched: () => void;
}

interface Services {
	readonly connections: Context.Service.Shape<typeof Connections>;
	readonly scope: Scope.Scope;
	readonly saved: Chats;
	readonly setup: AgentSetup;
}

/** The chats of the window: the one that shows, and those that go on behind it. */
export class OpenChats implements ThreadHost {
	cwd = firstFolder();
	current: Thread;
	readonly threads = new Map<string, Thread>();

	private readonly host: OpenChatsHost;
	private readonly services: Services;

	private constructor(host: OpenChatsHost, services: Services) {
		this.host = host;
		this.services = services;
		this.current = this.create(services.setup.settings.preferredAgent);
	}

	/** What the chats start lives as long as the scope. */
	static readonly make = Effect.fnUntraced(function* ({ globalStorageUri, workspaceState }: ExtensionContext, setup: AgentSetup, host: OpenChatsHost) {
		// Chats belong to their folder, like the agents' own sessions.
		const folder = path.join(globalStorageUri.fsPath, 'chats', crypto.createHash('sha256').update(firstFolder() ?? '').digest('hex').slice(0, 16));
		return new OpenChats(host, { setup, connections: yield* Connections, scope: yield* Effect.scope, saved: yield* makeChats(folder, workspaceState) });
	});

	/** All that were saved, the latest first. */
	get history() {
		return this.services.saved.entries;
	}

	/** A window that began without a folder has one now. */
	foldersChanged() {
		this.cwd ??= firstFolder();
		this.host.changed('state');
	}

	// What a thread asks for

	trusted() {
		return workspace.isTrusted;
	}
	agent(id: string | undefined) {
		return this.services.setup.agent(id);
	}
	preferences(agentId: string) {
		return this.services.setup.settings.preferences(agentId);
	}
	savePreference(agentId: string, id: string, value: string | undefined, everywhere: boolean) {
		return this.services.setup.settings.savePreference(agentId, id, value, everywhere).pipe(Effect.catch(error => Effect.logWarning('Saving a choice failed:', Cause.fail(error))));
	}
	saveOptions(agentId: string, options: ReadonlyArray<Picker>) {
		return this.services.setup.settings.saveOptions(agentId, options).pipe(Effect.catch(error => Effect.logWarning('Saving what an agent offers failed:', Cause.fail(error))));
	}
	changed(thread: Thread, what: Changed) {
		if (thread === this.current) {
			this.host.changed(what);
		}
	}
	save(thread: Thread) {
		// A deleted chat still ends its turn.
		return this.services.saved.save(thread, () => !thread.empty && this.threads.get(thread.id) === thread, () => { this.host.changed('state'); });
	}

	// Which chats there are

	private create(agentId: string | undefined) {
		const thread = new Thread(this, { id: crypto.randomUUID(), agentId }, this.services);
		this.threads.set(thread.id, thread);
		return thread;
	}

	private readonly show = Effect.fnUntraced({ self: this }, function* (thread: Thread) {
		const previous = this.current;
		this.current = thread;
		this.host.switched();
		if (previous !== thread && previous.empty) {
			this.threads.delete(previous.id);
			yield* previous.close;
		}
	});

	/** Shows an empty chat with the preferred agent. */
	readonly startNew = Effect.suspend(() => this.show(this.create(this.services.setup.settings.preferredAgent)));

	/** Goes on with this agent, in a new chat if the current one has another. */
	readonly useAgent = Effect.fnUntraced({ self: this }, function* (id: string) {
		if (this.current.agentId !== id) {
			yield* this.show(this.create(id));
		}
	});

	readonly open = Effect.fnUntraced({ self: this }, function* (id: string) {
		if (!this.threads.has(id)) {
			const saved = yield* this.services.saved.read(id);
			if (Option.isNone(saved)) {
				return yield* showError('This chat could not be opened.');
			}
			// It can have been opened in the meantime.
			if (!this.threads.has(id)) {
				this.threads.set(id, new Thread(this, saved.value, this.services));
			}
		}
		const thread = this.threads.get(id);
		return yield* thread ? this.show(thread) : Effect.void;
	});

	readonly remove = Effect.fnUntraced({ self: this }, function* (id: string) {
		const thread = this.threads.get(id);
		this.threads.delete(id);
		if (thread) {
			yield* thread === this.current ? this.startNew : Effect.void;
			yield* thread.close;
		}
		yield* this.services.saved.remove(id);
		this.host.changed('state');
	});

	/** Waits for the turns that run with this agent. */
	settledOf(agentId: string) {
		return Effect.suspend(() => Effect.forEach([...this.threads.values()].filter(thread => thread.agentId === agentId), thread => thread.settled, { discard: true }));
	}

	/** Ends the process of an agent unless a chat is using it: one that started signed out would go on saying so. */
	readonly stopIdle = Effect.fnUntraced({ self: this }, function* (agentId: string) {
		yield* [...this.threads.values()].some(thread => thread.agentId === agentId && thread.running) ? Effect.void : this.services.connections.stop(agentId);
	});
}
