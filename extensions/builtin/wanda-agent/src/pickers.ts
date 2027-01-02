// What an agent lets its user choose, whichever way it offers that.
import type { Offers } from './protocol.ts';

export interface Choice {
	readonly value: string;
	readonly name: string;
	readonly description?: string | undefined;
	readonly group?: string | undefined;
}

/** A picker of the chat. */
export interface Picker {
	readonly id: string;
	readonly name?: string | undefined;
	readonly category?: string | undefined;
	readonly value?: string | undefined;
	readonly values: ReadonlyArray<Choice>;
}

/** Names the picker made from the protocol's older session modes. Saved choices have it too. */
export const sessionModes = '$mode';

export const modeOf = (pickers: ReadonlyArray<Picker>) => pickers.find(picker => picker.category === 'mode');

export const withValue = (pickers: ReadonlyArray<Picker>, id: string, value: string) => pickers.map(picker => picker.id === id ? { ...picker, value } : picker);

/** The pickers after an agent told about them. What it leaves out stays as it was. */
export function pickersOf({ configOptions, modes }: Offers, before: ReadonlyArray<Picker>): ReadonlyArray<Picker> {
	const older: Picker | undefined = modes ? {
		id: sessionModes, name: 'Mode', category: 'mode', value: modes.currentModeId,
		values: modes.availableModes.map(({ id, name, description }) => ({ value: id, name: name ?? id, description: description ?? undefined })),
	} : before.find(picker => picker.id === sessionModes);
	const pickers = configOptions?.map((option): Picker => ({
		id: option.id, name: option.name ?? undefined, category: option.category ?? undefined, value: typeof option.currentValue === 'string' ? option.currentValue : undefined,
		values: (option.options ?? []).flatMap(each => ('options' in each ? each.options.map(inner => ({ ...inner, group: each.name ?? undefined })) : [{ ...each, group: undefined }]))
			.map(({ value, name, description, group }) => ({ value, name: name ?? value, description: description ?? undefined, group })),
	})) ?? before.filter(picker => picker.id !== sessionModes);
	// An agent can offer its modes both ways, for older clients.
	return older && !modeOf(pickers) ? [...pickers, older] : pickers;
}
