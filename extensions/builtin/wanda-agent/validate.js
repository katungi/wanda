'use strict';
// Checks what an agent sends before the chat uses it. A field left out or null is fine; one of the wrong type is not.

const object = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = value => typeof value === 'string';
const missing = value => value === undefined || value === null;
const maybe = check => value => missing(value) || check(value);
const list = check => value => Array.isArray(value) && value.every(check);
const shape = fields => value => object(value) && Object.entries(fields).every(([name, check]) => check(value[name]));

const block = value => object(value) && (value.type !== 'text' || text(value.text));
const part = value => object(value) && (value.type === 'diff' ? text(value.path) && maybe(text)(value.oldText) && maybe(text)(value.newText) : value.type === 'content' ? maybe(block)(value.content) : true);
const tool = shape({ toolCallId: text, title: maybe(text), kind: maybe(text), status: maybe(text), content: maybe(list(part)), locations: maybe(list(shape({ path: text }))) });
const value = shape({ value: text, name: maybe(text), description: maybe(text) });
const option = shape({ id: text, name: maybe(text), category: maybe(text), options: maybe(list(each => object(each) && (each.options ? list(value)(each.options) : value(each)))) });

const updates = {
	agent_message_chunk: shape({ content: block }),
	agent_thought_chunk: shape({ content: block }),
	tool_call: tool,
	tool_call_update: tool,
	plan: shape({ entries: maybe(list(shape({ content: text, status: maybe(text) }))) }),
	available_commands_update: shape({ availableCommands: maybe(list(shape({ name: text, description: maybe(text) }))) }),
	config_option_update: shape({ configOptions: maybe(list(object)) }),
	current_mode_update: shape({ currentModeId: text }),
	usage_update: shape({ used: maybe(Number.isFinite), size: maybe(Number.isFinite) }),
	session_info_update: shape({ title: maybe(text) }),
};

/** Whether the params of a `session/update` can be used. A kind Wanda does not know is fine: the chat skips it. */
const validUpdate = params => shape({ sessionId: text, update: shape({ sessionUpdate: text }) })(params) && (!Object.hasOwn(updates, params.update.sessionUpdate) || updates[params.update.sessionUpdate](params.update));

/** Whether the params of a `session/request_permission` can be used. */
const validPermission = params => shape({ sessionId: text, toolCall: tool, options: list(shape({ optionId: text, name: text, kind: text })) })(params) && params.options.length > 0;

const validOption = option;
const validModes = shape({ currentModeId: text, availableModes: list(shape({ id: text, name: maybe(text), description: maybe(text) })) });

module.exports = { validUpdate, validPermission, validOption, validModes };
