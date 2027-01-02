// The page's line to the extension.

type Rest<M, T> = M extends { readonly type: T } ? Omit<M, 'type'> : never;
/** Sends one of the messages `M`: its type, then the rest of it if it needs any. */
type Post<M extends { readonly type: string }> = <T extends M['type']>(type: T, ...rest: object extends Rest<M, T> ? [rest?: Rest<M, T>] : [rest: Rest<M, T>]) => void;

/** Called once for each page. `Saved` is what the page keeps for the next time it opens. */
export function connect<M extends { readonly type: string }, Saved>() {
	const vscode = acquireVsCodeApi<Saved>();
	const post: Post<M> = (type, ...[rest]) => { vscode.postMessage({ type, ...rest }); };
	return { post, saved: vscode.getState(), save: (state: Saved) => { vscode.setState(state); } };
}

export function hear<M>(receive: (message: M) => void) {
	addEventListener('message', ({ data }: MessageEvent<M>) => { receive(data); });
}
