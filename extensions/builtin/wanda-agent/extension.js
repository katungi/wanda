'use strict';
const vscode = require('vscode');
const { ChatView } = require('./chat-view.js');
const { Onboarding } = require('./onboarding.js');

function activate(context) {
	const chat = new ChatView(context);
	const onboarding = new Onboarding(context, chat);
	const command = (id, run) => context.subscriptions.push(vscode.commands.registerCommand(id, run));
	command('wanda.newChat', async () => { await vscode.commands.executeCommand('wanda.chat.focus'); chat.newChat(); });
	command('wanda.history', async () => { await vscode.commands.executeCommand('wanda.chat.focus'); chat.post({ type: 'history' }); });
	command('wanda.addToChat', () => chat.addSelection());
	command('wanda.onboarding', () => onboarding.show());
	command('wanda.restartAgents', () => chat.connections.dispose());
	if (!context.globalState.get('onboarded')) {
		onboarding.show();
	}
}

module.exports = { activate };
