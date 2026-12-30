'use strict';
const vscode = require('vscode');
const { ChatView } = require('./chat-view.js');
const { Onboarding } = require('./onboarding.js');

let chat;

function activate(context) {
	chat = new ChatView(context);
	const onboarding = new Onboarding(context, chat);
	const command = (id, run) => context.subscriptions.push(vscode.commands.registerCommand(id, run));
	command('wanda.newChat', async () => { await vscode.commands.executeCommand('wanda.chat.focus'); chat.newChat(); });
	command('wanda.history', async () => { await vscode.commands.executeCommand('wanda.chat.focus'); chat.post({ type: 'history' }); });
	command('wanda.addToChat', () => chat.addSelection());
	command('wanda.onboarding', () => onboarding.show());
	command('wanda.restartAgents', () => chat.connections.dispose());
	// The editor's own onboarding (native/crates/app/src/onboarding/agents.rs) asks and chooses with these.
	command('wanda.agents.detect', () => chat.refreshAgents());
	command('wanda.agents.choose', choice => chat.choose(choice));
	command('wanda.agents.run', ({ id, login }) => { chat.setUp(id, login); });
	command('wanda.agents.signIn', ({ id }) => chat.signInTo(id));
	command('wanda.agents.cancelSignIn', () => chat.signIn.cancel());
}

module.exports = { activate, deactivate: () => chat?.close() };
