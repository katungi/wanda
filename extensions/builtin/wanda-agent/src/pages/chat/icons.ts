import { agentMark, isCustom } from '../elements.ts';

const paths = {
	up: 'M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2', stop: 'M6 4.5h4A1.5 1.5 0 0 1 11.5 6v4a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 10V6A1.5 1.5 0 0 1 6 4.5Z', down: 'm4.5 6.5 3.5 3.5 3.5-3.5', right: 'm6.5 4.5 3.5 3.5-3.5 3.5', check: 'm3.5 8.5 3 3 6-7', x: 'm4.5 4.5 7 7m0-7-7 7',
	plus: 'M8 3.5v9M3.5 8h9', undo: 'M6 3.5 3 6.5l3 3M3.3 6.5h6a3.2 3.2 0 0 1 0 6.4H6.5', copy: 'M5.5 5.5v-2h7v7h-2M3.5 5.5h7v7h-7z', image: 'M2.8 3.5h10.4v9H2.8zM3 11l3-3 2.3 2.3 1.9-1.9L13 11M10 6.2h.01',
	skill: 'M13.3 5.1 8 2.2 2.7 5.1v5.8L8 13.8l5.3-2.9zM2.9 5.2 8 8l5.1-2.8M8 8v5.6', terminal: 'm3.5 5 3 3-3 3M8 11.5h4.5', spark: 'M8 2.5 9.4 6.6 13.5 8 9.4 9.4 8 13.5 6.6 9.4 2.5 8l4.1-1.4z', file: 'M4 2.5h5l3 3v8H4zM9 2.7v3h3', trash: 'M3.5 4.5h9M6.5 4.3V3h3v1.3M4.7 4.7l.5 8.3h5.6l.5-8.3',
};

export function icon(name: keyof typeof paths) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('class', 'icon');
	svg.setAttribute('aria-hidden', 'true');
	path.setAttribute('d', paths[name]);
	if (name === 'stop') { path.setAttribute('fill', 'currentColor'); }
	svg.append(path);
	return svg;
}
export const agentIcon = (id: string | null | undefined) => !id || isCustom(id) ? icon('spark') : agentMark(id);
