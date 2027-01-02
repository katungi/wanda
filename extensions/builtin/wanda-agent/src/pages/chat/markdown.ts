// Markdown: an agent's HTML shows as text, and the result is sanitized as well.
import { icon } from './icons.ts';
import { post } from './store.ts';

const { marked, DOMPurify, hljs } = vendor;

const entities: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (text: string) => text.replaceAll(/[&<>"]/g, char => entities[char] ?? char);
const highlight = (code: string, language: string | undefined) => language && hljs.getLanguage(language) ? hljs.highlight(code, { language, ignoreIllegals: true }).value : escapeHtml(code);

const renderer = new marked.Renderer();
renderer.html = ({ text }) => escapeHtml(text);
renderer.image = ({ text, href }) => `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`;
renderer.code = ({ text, lang }) => {
	const [language, file] = (lang ?? '').split(/[:\s]/).filter(Boolean);
	return `<div class="code"><div class="code-head"><span>${escapeHtml(file ?? language ?? '')}</span><button type="button" class="ghost copy" title="Copy"></button></div><pre><code>${highlight(text, language)}</code></pre></div>`;
};

const filePath = /^(?:[\w.@~-]*\/)*[\w@-][\w.@-]*\.[a-z]\w{0,7}(?::\d+)?$/i;

export function markdown(element: HTMLElement, text: string) {
	element.innerHTML = DOMPurify.sanitize(marked.parse(text, { renderer, gfm: true, breaks: true, async: false }), { FORBID_TAGS: ['style', 'img', 'form', 'input', 'svg', 'math'], FORBID_ATTR: ['style', 'id'] });
	for (const button of element.querySelectorAll('.copy')) { button.append(icon('copy')); }
	for (const code of element.querySelectorAll('code')) {
		if (!code.closest('pre') && filePath.test(code.textContent)) { code.classList.add('path'); }
	}
}

/** A link as it was written. One with a stray % stays as it is. */
function decoded(href: string) {
	try {
		return decodeURI(href);
	} catch {
		return href;
	}
}

document.addEventListener('click', event => {
	const { target } = event;
	if (!(target instanceof Element)) { return; }
	const link = target.closest('a[href]'), copy = target.closest('.copy');
	if (link) {
		event.preventDefault();
		post('open', { href: decoded(link.getAttribute('href') ?? '') });
	} else if (copy) {
		post('copy', { text: copy.closest('.code')?.querySelector('pre')?.textContent ?? '' });
		copy.replaceChildren(icon('check'));
		setTimeout(() => { copy.replaceChildren(icon('copy')); }, 1200);
	} else if (target.matches('code.path')) {
		post('open', { href: target.textContent });
	}
});
