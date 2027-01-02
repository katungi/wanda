// What the scripts of the pages use. They run as they are, so their types stand in comments (tsconfig.json).
import type { Message } from '../src/items.ts';
import type { ToChatPage } from '../src/messages.ts';

type Rest<M, T> = M extends { readonly type: T } ? Omit<M, 'type'> : never;
/** Sends the extension one of the messages `M`: its type, then the rest of it if it needs any. */
export type Post<M extends { readonly type: string }> = <T extends M['type']>(type: T, ...rest: object extends Rest<M, T> ? [rest?: Rest<M, T>] : [rest: Rest<M, T>]) => void;

type Handler<E extends Event> = (event: E) => void;
interface Props {
	readonly onclick?: Handler<MouseEvent>;
	readonly onmousemove?: Handler<MouseEvent>;
	readonly onkeydown?: Handler<KeyboardEvent>;
	readonly [name: string]: string | number | boolean | undefined | Handler<MouseEvent> | Handler<KeyboardEvent> | Handler<Event>;
}
type Child = Node | string | number | false | null | undefined | ReadonlyArray<Child>;
type Tag<S extends string> = S extends `${infer T}.${string}` ? T : S;
type ElementOf<T> = T extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[T] : HTMLElement;
/** Makes an element: h('div.a.b', { onclick, title }, ...children). */
export type H = <const S extends string>(selector: S, props?: Props | null, ...children: ReadonlyArray<Child>) => ElementOf<Tag<S>>;

export type State = Omit<Extract<ToChatPage, { type: 'state' }>, 'type' | 'thread' | 'title'>;
/** A file of the message being written. `mention` is the text that stands for it there. */
export type Attached = Message['files'][number] & { readonly mention?: string };

interface Renderer {
	html: (token: { readonly text: string }) => string;
	image: (token: { readonly text: string; readonly href: string }) => string;
	code: (token: { readonly text: string; readonly lang?: string }) => string;
}

declare global {
	/** What a page saved is its own: the unsent texts of the chat, the step of the onboarding. */
	function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): { drafts?: Record<string, string>; step?: number } | undefined; setState(state: object): void };
	/** What the pages use of vendor.js. */
	var vendor: {
		readonly marked: { readonly Renderer: new () => Renderer; parse(text: string, options: object): string };
		readonly DOMPurify: { sanitize(html: string, options: object): string };
		readonly hljs: { getLanguage(name: string): object | undefined; highlight(code: string, options: object): { readonly value: string } };
	};
}
