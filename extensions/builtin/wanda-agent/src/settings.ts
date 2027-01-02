// What the extension remembers from one window to the next. Chats keep their own files (chats.ts).
import { Effect, Schema } from 'effect';
import type { ExtensionContext, Memento } from 'vscode';
import { decodeDetected } from './agents.ts';
import type { AgentInfo } from './agents.ts';
import { editor, stored } from './editor.ts';
import type { Picker } from './pickers.ts';
import type { Preferences } from './preferences.ts';

const text = Schema.optional(Schema.String);
const decodeText = Schema.decodeUnknownOption(Schema.String);
const decodeTexts = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const decodeChoices = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String)));
const decodeOptions = Schema.decodeUnknownOption(Schema.Struct({
	options: Schema.Array(Schema.Struct({ id: Schema.String, name: text, category: text, value: text, values: Schema.Array(Schema.Struct({ value: Schema.String, name: Schema.String, description: text, group: text })) })),
}));

const remember = (state: Memento, key: string, value: unknown) => editor(() => state.update(key, value));

export class AgentSettings {
	/** For every folder. */
	private readonly user: Memento;
	private readonly folder: Memento;

	constructor({ globalState, workspaceState }: Pick<ExtensionContext, 'globalState' | 'workspaceState'>) {
		this.user = globalState;
		this.folder = workspaceState;
	}

	/** The agent that new chats start with. */
	get preferredAgent() {
		return stored(this.user, 'agent', decodeText);
	}
	prefer(id: string) {
		return remember(this.user, 'agent', id);
	}

	/** The agents that chats do not offer. */
	get hidden(): ReadonlyArray<string> {
		return stored(this.user, 'hiddenAgents', decodeTexts) ?? [];
	}
	hide(ids: ReadonlyArray<string>) {
		return remember(this.user, 'hiddenAgents', ids);
	}

	/** What the last look for agents found. */
	get detected(): ReadonlyArray<AgentInfo> {
		return stored(this.user, 'detected', decodeDetected) ?? [];
	}
	saveDetected(agents: ReadonlyArray<AgentInfo>) {
		return remember(this.user, 'detected', agents);
	}

	/** The user has been through the setup. */
	readonly finishSetup = Effect.suspend(() => remember(this.user, 'onboarded', true));

	/** What an agent offered last time, for its chats to show until it runs. */
	options(agentId: string): ReadonlyArray<Picker> {
		return stored(this.user, `options.${agentId}`, decodeOptions)?.options ?? [];
	}
	saveOptions(agentId: string, options: ReadonlyArray<Picker>) {
		return Effect.suspend(() => (JSON.stringify(options) === JSON.stringify(this.options(agentId)) ? Effect.void : remember(this.user, `options.${agentId}`, { options })));
	}

	preferences(agentId: string): Preferences {
		const saved = (state: Memento) => stored(state, `preferences.${agentId}`, decodeChoices) ?? {};
		return { user: saved(this.user), folder: saved(this.folder) };
	}
	/** Undefined forgets the choice. */
	savePreference(agentId: string, id: string, value: string | undefined, everywhere: boolean) {
		return Effect.suspend(() => {
			const { user, folder } = this.preferences(agentId);
			return remember(everywhere ? this.user : this.folder, `preferences.${agentId}`, { ...(everywhere ? user : folder), [id]: value });
		});
	}
}
