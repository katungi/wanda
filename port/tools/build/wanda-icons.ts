#!/usr/bin/env bun
/**
 * Generates extensions/builtin/wanda-icons from the Catppuccin icon pack (MIT, Catppuccin and thang-nm), which keeps
 * its notice in the extension's LICENSE.txt. The outlines stay; each icon gets a translucent fill behind its first
 * shape and Wanda's palette, and a folder takes the color of its badge.
 *
 *   bun port/tools/build/wanda-icons.ts <unpacked Catppuccin.catppuccin-vsc-icons vsix>/extension
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Catppuccin Mocha color: [on dark, on light]. */
const palette: Record<string, [string, string]> = {
	'#89b4fa': ['#4f8ff7', '#2563eb'],
	'#f9e2af': ['#e9b949', '#b7791f'],
	'#a6e3a1': ['#3fbf7f', '#16874f'],
	'#fab387': ['#f0883e', '#d05a10'],
	'#f38ba8': ['#ef5b78', '#d6284b'],
	'#cba6f7': ['#a377f0', '#7c3aed'],
	'#89dceb': ['#38bdd8', '#0e8aa5'],
	'#74c7ec': ['#2fa8e0', '#0b78b0'],
	'#f5c2e7': ['#e06cc0', '#bd3a98'],
	'#94e2d5': ['#2bb8a3', '#0d8474'],
	'#eba0ac': ['#e8707f', '#c93d50'],
	'#b4befe': ['#7c8cf8', '#4c5fe0'],
	'#f5e0dc': ['#d9b8b0', '#96695f'],
	'#f2cdcd': ['#d9a5a5', '#a05c5c'],
	'#cdd6f4': ['#a9b4c4', '#5b6675'],
	'#7f849c': ['#6f7b8c', '#8592a3'],
};
const neutral = ['#cdd6f4', '#7f849c'];

/** The folder tiles, cut short at the bottom right where a badge sits. */
const tiles = {
	closed: 'M1.5 2.5h5a1 1 0 011 1v1H12A1.5 1.5 0 0113.5 6v7.5H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1z',
	closedBadge: 'M1.5 2.5h5a1 1 0 011 1v1H12A1.5 1.5 0 0113.5 6v1H7a.5.5 0 00-.5.5v6H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1z',
	open: 'M1.5 2.5h5a1 1 0 011 1v1h6.97a1 1 0 01.97 1.24l-1.75 7a1 1 0 01-.97.76H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1z',
	openBadge: 'M1.5 2.5h5a1 1 0 011 1v1h6.97a1 1 0 01.97 1.24L15.12 7H7a.5.5 0 00-.5.5v6H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1z',
};

const attribute = (element: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(element)?.[1];
const shapes = (svg: string) => [...svg.matchAll(/<(?:path|rect|circle|ellipse|polygon)\b[^>]*?\/>/g)];
const isFolder = (name: string) => /^(folder_|_folder|_root)/.test(name);

export function restyle(name: string, source: string, side: 0 | 1): string {
	let svg = source.replace(/[\n\t]+/g, '');
	const found = shapes(svg);
	const groupStroke = /<g [^>]*stroke="(#[0-9a-f]{6})"/i.exec(svg)?.[1];
	const strokeOf = (element: string) => (attribute(element, 'stroke') ?? groupStroke ?? '#cdd6f4').toLowerCase();
	const first = found[0];
	if (first && isFolder(name)) {
		const badge = found.slice(1).map(shape => strokeOf(shape[0])).find(color => !neutral.includes(color));
		if (badge) {
			svg = svg.replace(first[0], first[0].includes('stroke="#') ? first[0].replace(/stroke="#[0-9a-f]{6}"/i, `stroke="${badge}"`) : first[0].replace('/>', ` stroke="${badge}"/>`));
		}
		const open = name.endsWith('_open');
		const tile = found.length > 1 ? (open ? tiles.openBadge : tiles.closedBadge) : (open ? tiles.open : tiles.closed);
		svg = svg.replace(/(<svg[^>]*>)/, `$1<path fill="${badge ?? '#cdd6f4'}" fill-opacity=".34" d="${tile}"/>`);
	} else if (first && !/fill="#/.test(first[0])) {
		const soft = first[0].replace(/\s(?:stroke|fill)[\w-]*="[^"]*"/g, '').replace(/\s*\/>$/, ` fill="${strokeOf(first[0])}" fill-opacity=".34" stroke="none"/>`);
		svg = svg.slice(0, first.index) + soft + svg.slice(first.index);
	}
	return svg.replace(/#[0-9a-f]{6}/gi, color => palette[color.toLowerCase()]?.[side] ?? color) + '\n';
}

if (import.meta.main) {
	const from = process.argv[2];
	if (!from) throw new Error('usage: bun port/tools/build/wanda-icons.ts <unpacked catppuccin-vsc-icons>/extension');
	const to = join(import.meta.dir, '../../../extensions/builtin/wanda-icons');
	const icons = join(from, 'dist/mocha/icons');
	for (const side of ['dark', 'light'] as const) {
		rmSync(join(to, side), { recursive: true, force: true });
		mkdirSync(join(to, side), { recursive: true });
		for (const file of readdirSync(icons)) {
			writeFileSync(join(to, side, file), restyle(file.replace(/\.svg$/, ''), readFileSync(join(icons, file), 'utf8'), side === 'dark' ? 0 : 1));
		}
	}
	const { iconDefinitions, ...associations } = JSON.parse(readFileSync(join(from, 'dist/mocha/theme.json'), 'utf8'));
	const definitions: Record<string, { iconPath: string }> = {};
	for (const [id, { iconPath }] of Object.entries<{ iconPath: string }>(iconDefinitions)) {
		const file = iconPath.split('/').at(-1);
		definitions[id] = { iconPath: `./dark/${file}` };
		definitions[`${id}_light`] = { iconPath: `./light/${file}` };
	}
	const light: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(associations)) {
		if (typeof value === 'string') light[key] = `${value}_light`;
		else if (value && typeof value === 'object') light[key] = Object.fromEntries(Object.entries(value).map(([name, id]) => [name, `${id}_light`]));
	}
	writeFileSync(join(to, 'theme.json'), JSON.stringify({ ...associations, light, iconDefinitions: definitions }) + '\n');
	copyFileSync(join(from, 'LICENSE.txt'), join(to, 'LICENSE.txt'));
}
