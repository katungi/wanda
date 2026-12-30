'use strict';
// Which of the choices made in a chat carry over to new ones, and how far.

/** Choices about the model follow the user everywhere. Any other can decide what an agent may do, so it stays in its folder. */
const followsUser = option => option.category === 'model' || option.category === 'thought_level';

/** Whether this value lets the agent work without asking, by the names the agents give it. Such a choice is for one chat. */
const unrestricted = ({ value, name, description }) =>
	/bypass|full[-_ ]?access|yolo|dangerous|unrestricted|autopilot|skip[-_ ]?perm|(allow|approve)[-_ ]?all/i.test(`${value} ${name ?? ''}`) || /automatically approves? (all )?tool/i.test(description ?? '');

/**
 * The saved choices a new chat takes.
 * @param {{user: Record<string, string>, folder: Record<string, string>}} saved `user` still has the modes that earlier versions kept for all folders
 * @param {{id: string, category?: string, values: {value: string, name?: string, description?: string}[]}[]} options
 */
function carried({ user, folder }, options) {
	return options.flatMap(option => {
		const value = (followsUser(option) ? user : folder)[option.id];
		const choice = option.values.find(candidate => candidate.value === value);
		return choice && !unrestricted(choice) ? [[option.id, value]] : [];
	});
}

module.exports = { carried, followsUser, unrestricted };
