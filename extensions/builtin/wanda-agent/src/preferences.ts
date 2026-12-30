// Which of the choices made in a chat carry over to new ones, and how far.

export interface Choice {
	readonly value: string;
	readonly name?: string | undefined;
	readonly description?: string | undefined;
	readonly group?: string | undefined;
}

/** A picker of the chat: what an agent lets its user choose. */
export interface Option {
	readonly id: string;
	readonly name?: string | undefined;
	readonly category?: string | undefined;
	value?: string | undefined;
	readonly values: ReadonlyArray<Choice>;
}

/** The saved choices. `user` still has the modes that earlier versions kept for all folders. */
export interface Preferences {
	readonly user: Readonly<Record<string, string | undefined>>;
	readonly folder: Readonly<Record<string, string | undefined>>;
}

/** Choices about the model follow the user everywhere. Any other can decide what an agent may do, so it stays in its folder. */
export const followsUser = (option: Pick<Option, 'category'>) => option.category === 'model' || option.category === 'thought_level';

/** Whether this value lets the agent work without asking, by the names the agents give it. Such a choice is for one chat. */
export const unrestricted = ({ value, name, description }: Choice) =>
	/bypass|full[-_ ]?access|yolo|dangerous|unrestricted|autopilot|skip[-_ ]?perm|(allow|approve)[-_ ]?all/i.test(`${value} ${name ?? ''}`) || /automatically approves? (all )?tool/i.test(description ?? '');

/** The saved choices a new chat takes, as the option and its value. */
export function carried({ user, folder }: Preferences, options: ReadonlyArray<Option>) {
	return options.flatMap((option): Array<readonly [string, string]> => {
		const value = (followsUser(option) ? user : folder)[option.id];
		const choice = option.values.find(candidate => candidate.value === value);
		return choice && !unrestricted(choice) ? [[option.id, choice.value]] : [];
	});
}
