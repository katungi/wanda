// What an agent lets its user choose, whichever way it offers that.
import { Option } from 'effect';
import { decodeConfigOption, decodeModes } from './protocol.ts';

export interface Choice {
	readonly value: string;
	readonly name?: string | undefined;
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
export function pickersOf({ configOptions, modes }: { readonly configOptions?: unknown; readonly modes?: unknown }, before: ReadonlyArray<Picker>): ReadonlyArray<Picker> {
	const older = Option.match(decodeModes(modes), {
		onNone: () => before.find(picker => picker.id === sessionModes),
		onSome: ({ currentModeId, availableModes }): Picker => ({
			id: sessionModes, name: 'Mode', category: 'mode', value: currentModeId, values: availableModes.map(({ id, name, description }) => ({ value: id, name: name ?? undefined, description: description ?? undefined })),
		}),
	});
	const pickers = Array.isArray(configOptions) ? configOptions.flatMap((given: unknown) => Option.toArray(decodeConfigOption(given))).map((option): Picker => ({
		id: option.id, name: option.name ?? undefined, category: option.category ?? undefined, value: typeof option.currentValue === 'string' ? option.currentValue : undefined,
		values: (option.options ?? []).flatMap(each => ('options' in each ? each.options.map(inner => ({ ...inner, group: each.name ?? undefined })) : [{ ...each, group: undefined }]))
			.map(({ value, name, description, group }) => ({ value, name: name ?? undefined, description: description ?? undefined, group })),
	})) : before.filter(picker => picker.id !== sessionModes);
	// An agent can offer its modes both ways, for older clients.
	return older && !modeOf(pickers) ? [...pickers, older] : pickers;
}
