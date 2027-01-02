// What the pages (src/pages/) and the editor's own onboarding ask for.
import { Schema } from 'effect';
import type { AgentInfo } from './agents.ts';
import type { ChangedFile } from './changes.ts';
import type { Entry } from './chats.ts';
import { Message } from './items.ts';
import type { Item } from './items.ts';
import type { Picker } from './pickers.ts';
import { maybe } from './protocol.ts';
import type { SignInState } from './signin.ts';
import type { Command } from './skills.ts';
import type { Usage } from './thread.ts';
import type { Update } from './updates.ts';

const id = Schema.String;
const plain = <const T extends string>(type: T) => Schema.Struct({ type: Schema.Literal(type) });

const ChatMessage = Schema.Union([
	plain('ready'),
	Schema.Struct({ type: Schema.Literal('send'), message: Message }),
	plain('stop'),
	Schema.Struct({ type: Schema.Literal('unqueue'), index: Schema.Finite }),
	Schema.Struct({ type: Schema.Literal('sendQueued'), index: Schema.Finite }),
	Schema.Struct({ type: Schema.Literal('configure'), id, value: Schema.String }),
	Schema.Struct({ type: Schema.Literal('agent'), id }),
	Schema.Struct({ type: Schema.Literal('answer'), id, option: maybe(Schema.String) }),
	plain('newChat'),
	Schema.Struct({ type: Schema.Literal('openThread'), id }),
	Schema.Struct({ type: Schema.Literal('deleteThread'), id }),
	// Without a path these are about every changed file.
	Schema.Struct({ type: Schema.Literal('keep'), path: maybe(Schema.String) }),
	Schema.Struct({ type: Schema.Literal('undo'), path: maybe(Schema.String) }),
	Schema.Struct({ type: Schema.Literal('review'), path: maybe(Schema.String) }),
	Schema.Struct({ type: Schema.Literal('open'), href: Schema.String }),
	Schema.Struct({ type: Schema.Literal('copy'), text: Schema.String }),
	Schema.Struct({ type: Schema.Literal('search'), query: Schema.String }),
	// The page lists them, which an agent that does not run yet has to start for.
	plain('commands'),
	plain('login'),
	Schema.Struct({ type: Schema.Literal('signIn'), method: maybe(Schema.String), instead: maybe(Schema.Boolean) }),
	Schema.Struct({ type: Schema.Literal('signInCode'), code: Schema.String }),
	plain('signInOpen'),
	plain('signInCopy'),
	plain('signInCancel'),
	plain('signInTerminal'),
	plain('setup'),
	plain('update'),
	plain('openFolder'),
	plain('trust'),
]);
export type ChatMessage = typeof ChatMessage.Type;
/** What the sign-in card says. */
export type SignInMessage = Extract<ChatMessage, { type: 'login' | `signIn${string}` }>;
export const decodeChatMessage = Schema.decodeUnknownOption(ChatMessage);

const OnboardingMessage = Schema.Union([
	plain('ready'),
	Schema.Struct({ type: Schema.Literal('agent'), id }),
	plain('refresh'),
	Schema.Struct({ type: Schema.Literal('run'), id, login: maybe(Schema.Boolean) }),
	Schema.Struct({ type: Schema.Literal('look'), look: Schema.Literals(['dark', 'light', 'system']) }),
	plain('import'),
	Schema.Struct({ type: Schema.Literal('done'), openFolder: maybe(Schema.Boolean) }),
]);
export type OnboardingMessage = typeof OnboardingMessage.Type;
export const decodeOnboardingMessage = Schema.decodeUnknownOption(OnboardingMessage);

// The arguments of the commands.

const AgentChoice = Schema.Struct({ selected: maybe(Schema.Array(Schema.String)), default: maybe(Schema.String) });
export type AgentChoice = typeof AgentChoice.Type;
export const decodeAgentChoice = Schema.decodeUnknownEffect(AgentChoice);
export const decodeSetUp = Schema.decodeUnknownEffect(Schema.Struct({ id, login: maybe(Schema.Boolean) }));
export const decodeAgentId = Schema.decodeUnknownEffect(Schema.Struct({ id }));

// What the pages hear.

export interface FileName {
	readonly uri: string;
	readonly name: string;
}
export interface Selection extends FileName {
	readonly range: string;
	readonly text: string;
}
export interface Commands {
	readonly commands: ReadonlyArray<Command>;
	/** The names of the skills on this computer, whichever agent has them. */
	readonly installed: ReadonlyArray<string>;
	/** Whether no commands means that the agent has none. */
	readonly listed: boolean;
}
export type ToChatPage =
	| { readonly type: 'history' }
	| { readonly type: 'focus'; readonly file?: Selection | undefined }
	| { readonly type: 'activeFile'; readonly file: FileName | undefined }
	| { readonly type: 'files'; readonly query: string; readonly files: ReadonlyArray<FileName & { readonly path: string }> }
	| { readonly type: 'signIn'; readonly signIn: SignInState }
	| { readonly type: 'items'; readonly thread: string; readonly items: ReadonlyArray<readonly [number, Item]> }
	| ({ readonly type: 'commands' } & Commands)
	| { readonly type: 'changes'; readonly changes: ReadonlyArray<ChangedFile> }
	| { readonly type: 'thread'; readonly id: string; readonly items: ReadonlyArray<Item>; readonly changes: ReadonlyArray<ChangedFile>; readonly commands: Commands }
	| {
		readonly type: 'state'; readonly thread: string; readonly title: string; readonly running: boolean; readonly waiting: boolean; readonly progress: string; readonly usage: Usage | undefined;
		readonly queue: ReadonlyArray<string>; readonly mode?: Picker | undefined; readonly options: ReadonlyArray<Picker>;
		readonly agent: { readonly id: string; readonly name: string; readonly login: boolean; readonly update: Update | undefined } | undefined;
		readonly agents: ReadonlyArray<{ readonly id: string; readonly name: string; readonly installed: boolean }>;
		readonly history: ReadonlyArray<Entry>; readonly open: boolean; readonly trusted: boolean;
	};
export type ToOnboardingPage =
	| { readonly type: 'agents'; readonly agents: ReadonlyArray<AgentInfo> }
	| { readonly type: 'state'; readonly agent: string | undefined; readonly agents: ReadonlyArray<AgentInfo>; readonly folder: boolean; readonly look: string | undefined };
