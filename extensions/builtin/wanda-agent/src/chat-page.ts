import { Uri } from 'vscode';
import type { WebviewView } from 'vscode';
import type { Selection, ToChatPage } from './messages.ts';
import { page } from './page.ts';

/** The page of the chat panel. The editor can close it and open a new one at any time. */
export class ChatPage {
	/** `listening`: the page said it is ready. It goes with its view, so a new page starts without it. */
	private opened: { readonly view: WebviewView; listening: boolean } | undefined;
	/** What to focus once a page listens. */
	private pending: { readonly file: Selection | undefined } | undefined;

	open(view: WebviewView, extension: Uri, receive: (message: unknown) => void) {
		const opened = { view, listening: false };
		this.opened = opened;
		view.webview.options = { enableScripts: true, localResourceRoots: [Uri.joinPath(extension, 'media')] };
		view.webview.onDidReceiveMessage(receive);
		view.onDidDispose(() => {
			if (this.opened === opened) {
				this.opened = undefined;
			}
		});
		view.webview.html = page(view.webview, extension, 'chat', ['vendor.js', 'chat.js']);
	}

	get isOpen() {
		return this.opened !== undefined;
	}
	get visible() {
		return this.opened?.view.visible ?? false;
	}

	post(message: ToChatPage) {
		void this.opened?.view.webview.postMessage(message);
	}

	/** How many questions wait for an answer. */
	badge(waiting: number) {
		if (this.opened) {
			this.opened.view.badge = waiting ? { value: waiting, tooltip: 'Waiting for your answer' } : undefined;
		}
	}

	listens() {
		if (this.opened) {
			this.opened.listening = true;
			this.sendPending();
		}
	}

	/** Puts the cursor in the message, and the selection beside it. */
	focus(file?: Selection) {
		this.pending = { file };
		this.sendPending();
	}

	private sendPending() {
		if (this.pending && this.opened?.listening) {
			this.post({ type: 'focus', ...this.pending });
			this.pending = undefined;
		}
	}
}
