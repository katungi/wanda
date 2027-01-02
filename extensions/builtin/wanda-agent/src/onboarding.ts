import { Effect, Option } from 'effect';
import { ConfigurationTarget, Uri, ViewColumn, window, workspace } from 'vscode';
import type { ExtensionContext, WebviewPanel } from 'vscode';
import type { AgentSetup } from './agent-setup.ts';
import type { ChatView } from './chat-view.ts';
import { editor, execute } from './editor.ts';
import type { Run } from './editor.ts';
import type { EditorError } from './errors.ts';
import { decodeOnboardingMessage } from './messages.ts';
import type { OnboardingMessage, ToOnboardingPage } from './messages.ts';
import { page } from './page.ts';
import { fieldsOf } from './protocol.ts';
import { makeShared } from './shared.ts';

const looks = new Map<unknown, string>([['Wanda Dark', 'dark'], ['Wanda Light', 'light']]);

/** The first-run setup: choose an agent, choose a look, bring settings over. */
export const makeOnboarding = Effect.fnUntraced(function* ({ extensionUri }: ExtensionContext, setup: AgentSetup, chat: ChatView, run: Run) {
	const { settings } = setup;
	const shared = makeShared<void, EditorError>(yield* Effect.scope);
	let panel: WebviewPanel | undefined;

	const post = (message: ToOnboardingPage) => { void panel?.webview.postMessage(message); };
	const refresh = shared('agents', setup.refresh.pipe(Effect.flatMap(agents => Effect.sync(() => { post({ type: 'agents', agents }); }))));

	const receive = Effect.fnUntraced(function* (message: OnboardingMessage) {
		switch (message.type) {
			case 'ready':
				post({
					type: 'state', agent: settings.preferredAgent, agents: settings.detected, folder: !!workspace.workspaceFolders?.length,
					look: workspace.getConfiguration('window').get('autoDetectColorScheme') ? 'system' : looks.get(workspace.getConfiguration('workbench').get('colorTheme')),
				});
				return yield* refresh;
			case 'agent': return yield* setup.prefer(message.id);
			case 'refresh': return yield* refresh;
			case 'run': return yield* setup.setUp(message.id, message.login ?? false);
			case 'look': {
				const { look } = message;
				yield* editor(() => workspace.getConfiguration('window').update('autoDetectColorScheme', look === 'system' || undefined, ConfigurationTarget.Global));
				return yield* look === 'system' ? Effect.void : editor(() => workspace.getConfiguration('workbench').update('colorTheme', look === 'light' ? 'Wanda Light' : 'Wanda Dark', ConfigurationTarget.Global));
			}
			case 'import': return yield* execute('workbench.action.importSettings');
			case 'done':
				yield* settings.finishSetup;
				panel?.dispose();
				if (message.openFolder) {
					return yield* execute('workbench.action.files.openFolder');
				}
				yield* execute('wanda.chat.focus');
				return chat.warm();
		}
	});

	const show = Effect.sync(() => {
		if (panel) {
			panel.reveal();
			return;
		}
		const media = Uri.joinPath(extensionUri, 'media');
		const opened = window.createWebviewPanel('wanda.onboarding', 'Welcome to Wanda', ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
		panel = opened;
		opened.iconPath = Uri.joinPath(media, 'wanda.svg');
		const listeners = [
			opened.webview.onDidReceiveMessage((given: unknown) => {
				const message = decodeOnboardingMessage(given);
				run(Option.isSome(message) ? receive(message.value) : Effect.logWarning(`Skipped a message of the setup page: ${String(fieldsOf(given)['type'])}`));
			}),
			// Signing in and installing happen elsewhere, so look again when the user comes back.
			window.onDidChangeWindowState(({ focused }) => {
				if (focused) {
					run(refresh);
				}
			}),
			window.onDidEndTerminalShellExecution(() => { run(refresh); }),
			window.onDidCloseTerminal(() => { run(refresh); }),
		];
		opened.onDidDispose(() => {
			panel = undefined;
			for (const listener of listeners) {
				listener.dispose();
			}
		});
		opened.webview.html = page(opened.webview, extensionUri, 'onboarding', ['onboarding.js']);
	});
	return { show };
});
