'use strict';
// An agent for the tests. Its flags name what it does wrong.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const flags = new Set(process.argv.slice(2));
const send = (...messages) => process.stdout.write(messages.map(message => `${typeof message === 'string' ? message : JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });

if (flags.has('stubborn')) { process.on('SIGTERM', () => { }); }
const endless = 'process.on("SIGTERM", () => { }); setInterval(() => { }, 1000); console.log("up")';
const launch = detached => {
	const child = spawn(process.execPath, ['-e', endless], { stdio: ['ignore', 'pipe', 'inherit'], detached });
	return new Promise(resolve => { child.stdout.once('data', () => resolve(child.pid)); });
};
const child = flags.has('child') ? launch(false) : undefined, stray = flags.has('stray') ? launch(true) : undefined;
if (flags.has('flood')) { setInterval(() => process.stdout.write('x'.repeat(1 << 18)), 1); }

const options = { model: ['small', 'large'], mode: ['default', 'plan', 'bypassPermissions'] };
/** Tells its session modes the way of older agents. */
const older = flags.has('older'), modes = options.mode.map(id => ({ id, name: id }));
if (older) { delete options.mode; }
/** What it does not answer the first time. */
const ignored = new Set([...flags].flatMap(flag => flag.startsWith('ignore:') ? [flag.slice(7)] : []));
/** For a test that waits until a method arrived. */
const arrived = new Map();
const arrival = method => { if (!arrived.has(method)) { arrived.set(method, Promise.withResolvers()); } return arrived.get(method); };
/** What it lists, each in the way of an agent the chat knows. */
const lists = {
	claude: [{ name: 'compact', description: 'Clear the history' }, { name: 'tidy', description: 'Tidies code (user)' }],
	codex: [{ name: 'review', description: 'Reviews changes' }, { name: '$review', description: 'A review of your own' }, { name: '$tidy', description: 'Tidies code' }],
};
const listed = [...flags].flatMap(flag => flag.startsWith('lists:') ? lists[flag.slice(6)] : []);
const sessions = new Map(), turns = new Map();
const configOptions = id => Object.entries(options).map(([name, values]) => ({ id: name, name, category: name, type: 'select', currentValue: sessions.get(id)[name], options: values.map(value => ({ value, name: value })) }));

async function receive({ id, method, params, result, error }) {
	const reply = result => send({ id, result });
	arrival(method).resolve(params);
	if (ignored.delete(method)) { return; }
	switch (method) {
		case undefined:
			if (id === 'late') { return arrival('late answer').resolve(result); }
			if (id === 'question') {
				update(receive.asking, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result.outcome) } });
				return send({ id: turns.get(receive.asking), result: { stopReason: 'end_turn' } });
			}
			return send({ id: receive.waiting, result: { result, error } });
		case 'initialize': return flags.has('mute') ? undefined : reply({ protocolVersion: flags.has('version2') ? 2 : 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
		case 'session/resume':
		case 'session/new': {
			if (method === 'session/resume' && flags.has('forgetful')) { return send({ id, error: { code: -32603, message: 'No such session' } }); }
			if (method === 'session/resume' && flags.delete('busy')) { return send({ id, error: { code: -32603, message: 'Overloaded' } }); }
			if (flags.has('held')) { await arrival('release').promise; }
			const sessionId = params.sessionId ?? `s${sessions.size}`;
			sessions.set(sessionId, { model: 'small', mode: 'default' });
			const opened = { id, result: { sessionId, configOptions: configOptions(sessionId), ...older && { modes: { currentModeId: 'default', availableModes: modes } } } };
			if (listed.length) { setTimeout(() => update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: listed }), 50); }
			if (!flags.has('eager')) { return send(opened); }
			sessions.get(sessionId).mode = 'plan';
			// In one piece, so that both are there before the chat is.
			return send(opened, { method: 'session/update', params: { sessionId, update: older ? { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } : { sessionUpdate: 'config_option_update', configOptions: configOptions(sessionId) } } });
		}
		case 'session/set_config_option': if (flags.has('strict')) { return send({ id, error: { code: -32603, message: 'Not on your plan' } }); } sessions.get(params.sessionId)[params.configId] = params.value; return reply({ configOptions: configOptions(params.sessionId) });
		case 'session/set_mode': case 'session/close': return reply({});
		case 'arrived': return reply(await arrival(params.method).promise);
		case 'session/cancel': if (flags.has('rude')) { return send({ id: turns.get(params.sessionId), error: { code: -32603, message: 'Interrupted' } }); }
			if (!flags.has('deaf')) { send({ id: turns.get(params.sessionId), result: { stopReason: 'cancelled' } }); } return;
		case 'session/prompt':
			if (params.prompt[0].text === 'hang') {
				turns.set(params.sessionId, id);
				return update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
			}
			if (params.prompt[0].text.startsWith('edit ')) {
				const tool = { toolCallId: 'e', kind: 'edit', title: 'Edit', locations: [{ path: params.prompt[0].text.slice(5) }] }, file = tool.locations[0].path;
				update(params.sessionId, { sessionUpdate: 'tool_call', ...tool, status: 'pending' });
				fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('two', 'three'));
				update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed', content: [{ type: 'diff', path: file, oldText: 'two', newText: 'three' }] });
				return reply({ stopReason: 'end_turn' });
			}
			if (params.prompt[0].text === 'ask late') {
				reply({ stopReason: 'end_turn' });
				return setTimeout(() => send({ id: 'late', method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 'late', title: 'Run' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] } }), 50);
			}
			if (params.prompt[0].text === 'ask') {
				turns.set(params.sessionId, id);
				receive.asking = params.sessionId;
				return send({ id: 'question', method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 'q', title: 'Run' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
			}
			if (flags.has('invalid')) { update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 7 }); }
			update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } });
			return reply({ stopReason: 'end_turn' });
		case 'pids': return reply({ pid: process.pid, child: await child, stray: await stray });
		case 'long': return reply({ text: 'é'.repeat(params.length) });
		case 'noise': ['', 'banner', '[]', 'null', '7', '{"id":99,"result":{}}'].forEach(line => send(line)); return reply({ fine: true });
		case 'callback': receive.waiting = id; send({ method: 'note', params: null }); return send({ id: 'back', method: 'ask', params: 'odd' });
		case 'exit': return process.exit(0);
	}
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => { void receive(JSON.parse(line)); });
