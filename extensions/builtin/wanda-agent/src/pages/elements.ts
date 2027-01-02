// Making the elements of a page.

export type Child = Node | string | false | null | undefined;
type Tag<S extends string> = S extends `${infer T}.${string}` ? T : S;
type ElementOf<S extends string> = Tag<S> extends infer T ? T extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[T] : HTMLElement : never;
/** Properties of the element, its handlers among them. `style` and the names with a dash are attributes. */
type Props<E> = { readonly [K in Exclude<keyof E, 'style'>]?: E[K] | undefined } & { readonly style?: string | undefined; readonly [attribute: `${string}-${string}`]: string | undefined };

/** Makes an element: h('div.a.b', { onclick, title }, ...children). */
export function h<const S extends string>(selector: S, props?: Props<ElementOf<S>> | null, ...children: ReadonlyArray<Child | ReadonlyArray<Child>>): ElementOf<S>;
export function h(selector: string, props?: object | null, ...children: ReadonlyArray<Child | ReadonlyArray<Child>>): HTMLElement {
	const [tag = 'div', ...classes] = selector.split('.');
	const element = document.createElement(tag);
	if (classes.length) { element.className = classes.join(' '); }
	if (element instanceof HTMLButtonElement) { element.type = 'button'; }
	for (const [name, value] of Object.entries(props ?? {})) {
		if (value === undefined) { continue; }
		if (name === 'style' || name.includes('-')) { element.setAttribute(name, String(value)); } else { Reflect.set(element, name, value); }
	}
	element.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false));
	return element;
}

export const app = document.getElementById('app') ?? document.body;
/** The address of the folder media/. */
export const media = document.body.dataset['media'] ?? '';
export const isCustom = (agentId: string) => agentId.startsWith('custom:');
/** The mark of an agent, in the color of the text around it. */
export const agentMark = (id: string) => h('span.agent-icon', { style: isCustom(id) ? undefined : `--icon: url("${media}/agents/${id}.svg")` });
