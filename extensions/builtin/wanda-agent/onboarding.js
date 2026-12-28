'use strict';
const vscode = require('vscode');
const { page } = require('./page.js');

/** The first-run setup: choose an agent, choose a look, bring settings over. */
class Onboarding {
	constructor(context, chat) {
		this.context = context;
		this.chat = chat;
	}

	async show() {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		this.panel = vscode.window.createWebviewPanel('wanda.onboarding', 'Welcome to Wanda', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] });
		this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'wanda.svg');
		const listeners = [
			this.panel.webview.onDidReceiveMessage(message => this.receive(message)),
			// Signing in and installing happen elsewhere, so look again when the user comes back.
			vscode.window.onDidChangeWindowState(state => state.focused && this.refresh()),
			vscode.window.onDidEndTerminalShellExecution?.(() => this.refresh()),
			vscode.window.onDidCloseTerminal(() => this.refresh()),
		];
		this.panel.onDidDispose(() => {
			this.panel = undefined;
			listeners.forEach(listener => listener?.dispose());
		});
		this.panel.webview.html = page(this.panel.webview, this.context.extensionUri, 'onboarding', ['onboarding.js']);
	}

	refresh() {
		return this.refreshing ??= this.chat.refreshAgents().then(agents => this.panel?.webview.postMessage({ type: 'agents', agents })).finally(() => { this.refreshing = undefined; });
	}

	async receive(message) {
		switch (message.type) {
			case 'ready': {
				const window = vscode.workspace.getConfiguration('window'), workbench = vscode.workspace.getConfiguration('workbench');
				this.panel.webview.postMessage({
					type: 'state', agent: this.context.globalState.get('agent'), agents: this.chat.detected, folder: !!this.chat.cwd,
					look: window.get('autoDetectColorScheme') ? 'system' : { 'Wanda Dark': 'dark', 'Wanda Light': 'light' }[workbench.get('colorTheme')],
				});
				return this.refresh();
			}
			case 'agent': return this.chat.setAgent(message.id);
			case 'refresh': return this.refresh();
			case 'run': {
				const agent = this.chat.agent(message.id);
				return this.chat.runInTerminal(message.login ? agent?.login : agent?.install);
			}
			case 'look': {
				await vscode.workspace.getConfiguration('window').update('autoDetectColorScheme', message.look === 'system' || undefined, vscode.ConfigurationTarget.Global);
				if (message.look !== 'system') {
					await vscode.workspace.getConfiguration('workbench').update('colorTheme', message.look === 'light' ? 'Wanda Light' : 'Wanda Dark', vscode.ConfigurationTarget.Global);
				}
				return;
			}
			case 'import': return vscode.commands.executeCommand('workbench.action.importSettings');
			case 'done':
				await this.context.globalState.update('onboarded', true);
				this.panel?.dispose();
				if (message.openFolder) {
					return vscode.commands.executeCommand('workbench.action.files.openFolder');
				}
				await vscode.commands.executeCommand('wanda.chat.focus');
				return this.chat.warm();
		}
	}
}

module.exports = { Onboarding };
