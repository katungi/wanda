// What the editor and media/vendor.js put in a page.

/** Only one call is allowed for each page. What it saved is its own, and can be missing. */
declare function acquireVsCodeApi<State>(): { postMessage(message: unknown): void; getState(): State | undefined; setState(state: State): void };

interface MarkdownRenderer {
	html: (token: { readonly text: string }) => string;
	image: (token: { readonly text: string; readonly href: string }) => string;
	code: (token: { readonly text: string; readonly lang?: string }) => string;
}
/** What the chat uses of it. */
declare const vendor: {
	readonly marked: { readonly Renderer: new () => MarkdownRenderer; parse(text: string, options: object): string };
	readonly DOMPurify: { sanitize(html: string, options: object): string };
	readonly hljs: { getLanguage(name: string): object | undefined; highlight(code: string, options: object): { readonly value: string } };
};
