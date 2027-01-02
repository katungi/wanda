import { h } from '../elements.ts';

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : /(?:ch|sh|s|x)$/.test(word) ? 'es' : 's'}`;
export const baseName = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? path;
export const rangeName = ({ name, range }: { readonly name: string; readonly range?: string | undefined }) => range ? `${name}:${range}` : name;
/** How many lines a change added and removed. */
export const lineCounts = ({ add, del }: { readonly add: number; readonly del: number }) => h('span.counts', null, add > 0 && h('span.good', null, `+${add}`), del > 0 && h('span.bad', null, `−${del}`));
export const picture = (image: { readonly mimeType: string; readonly data: string }) => h('img', { src: `data:${image.mimeType};base64,${image.data}`, alt: 'Attached image' });
