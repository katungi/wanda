// The chat as the extension last told it. Only chat.ts writes what comes in; choosing in a picker shows at once (pickers.ts).
import type { Item } from '../../items.ts';
import type { ChatMessage, Commands, ToChatPage } from '../../messages.ts';
import { connect } from '../host.ts';

type Told<T extends ToChatPage['type']> = Extract<ToChatPage, { type: T }>;
export type State = Omit<Told<'state'>, 'type' | 'thread' | 'title'>;

/** It keeps the unsent text of each chat. */
export const { post, saved, save } = connect<ChatMessage, { readonly drafts: Readonly<Record<string, string>> }>();

export const chat: {
	state: State;
	thread: string | undefined;
	items: Array<Item>;
	changes: Told<'changes'>['changes'];
	commands: Commands;
	activeFile: Told<'activeFile'>['file'];
} = {
	state: { running: false, waiting: false, progress: '', usage: undefined, queue: [], options: [], agent: undefined, agents: [], history: [], open: true, trusted: true },
	thread: undefined, items: [], changes: [], commands: { commands: [], installed: [], listed: false }, activeFile: undefined,
};

/** Sends the last message again. */
export function retry() {
	const last = chat.items.findLast(item => item.k === 'user');
	if (last && !chat.state.running) { post('send', { message: { text: last.text, files: last.files, images: last.images } }); }
}
