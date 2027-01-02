// The message that is written, with its files and images.
import type { Message } from '../../items.ts';
import { h } from '../elements.ts';
import { drawCalls, field, notice, syncCalls } from './calls.ts';
import { icon } from './icons.ts';
import { closeMenu, menuKey, openedMenu } from './menu.ts';
import { drawPickers, input, modeButton, modelButton, nextMode, showModels } from './pickers.ts';
import { follow } from './scroll.ts';
import { chat, post, save, saved } from './store.ts';
import { picture, rangeName } from './text.ts';

/** `mention` is the text that stands for the file in the message. */
type Attached = Message['files'][number] & { readonly mention?: string };
let files: ReadonlyArray<Attached> = [];
let images: Message['images'] = [];

const chips = h('div.chips'), usage = h('span.usage');
const picker = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { void addImages(picker.files); picker.value = ''; } });
const imageButton = h('button.ghost.square', { title: 'Attach Image', onclick: () => { picker.click(); } }, icon('image'));
const sendButton = h('button.send', { onclick: () => { if (stops()) { post('stop'); } else { submit(); } } });
const tools = h('div.tools', null, modeButton, modelButton, h('span.grow'), usage, imageButton, picker, sendButton);
export const composer = h('div.composer', null, chips, field, notice, tools);

const hasDraft = () => !!input.value.trim() || images.length > 0;
/** Whether the button stops the agent instead of sending. */
const stops = () => chat.state.running && !hasDraft();

// Unsent text, by chat. One that was never sent keeps the key "new".

const drafts = new Map(Object.entries(saved?.drafts ?? {}));
const draftKey = () => chat.thread && chat.items.length ? chat.thread : 'new';
export function saveDraft() {
	if (input.value) { drafts.set(draftKey(), input.value); } else { drafts.delete(draftKey()); }
	save({ drafts: Object.fromEntries(drafts) });
}
/** Starts on what was not sent in this chat. */
export function openDraft() {
	input.value = drafts.get(draftKey()) ?? '';
	files = [];
	images = [];
	drawComposer();
	grow();
}

function grow() {
	input.style.height = 'auto';
	input.style.height = `${Math.min(input.scrollHeight, Math.max(120, innerHeight * 0.4))}px`;
	syncCalls();
}
addEventListener('resize', grow);

function drawUsage() {
	const { usage: context } = chat.state;
	const used = context?.used ?? 0, size = context?.size ?? 0;
	const share = size ? Math.min(1, used / size) : 0;
	usage.hidden = !share;
	usage.style.setProperty('--share', `${Math.max(2, share * 100)}%`);
	usage.title = `${Math.round(share * 100)}% of the context used (${Math.round(used / 1000)}K of ${Math.round(size / 1000)}K)`;
}

const removeButton = (remove: () => void) => h('button', { title: 'Remove', onclick: () => { remove(); drawComposer(); } }, icon('x'));
function drawChips() {
	const { activeFile } = chat;
	chips.replaceChildren(
		...images.map(image => h('span.chip.image', null, picture(image), removeButton(() => { images = images.filter(other => other !== image); }))),
		...files.map(file => h('span.chip', null, icon('file'), rangeName(file), removeButton(() => { files = files.filter(other => other !== file); }))),
	);
	if (activeFile && !isAttached(activeFile.uri)) { chips.append(h('button.chip.suggested', { title: 'Add the open file', onclick: () => { attach(activeFile); input.focus(); } }, icon('plus'), activeFile.name)); }
	chips.hidden = !chips.children.length;
}

export function drawComposer() {
	drawPickers();
	drawUsage();
	drawChips();
	drawCalls();
	const stopping = stops();
	sendButton.replaceChildren(icon(stopping ? 'stop' : 'up'));
	sendButton.title = stopping ? 'Stop' : chat.state.running ? 'Add to Queue' : 'Send';
	sendButton.disabled = !stopping && !hasDraft();
	sendButton.classList.toggle('stopping', stopping);
	input.placeholder = chat.items.length ? 'Add a follow-up' : 'Plan, build, @ for files, / for skills and commands';
}

export const isAttached = (uri: string) => files.some(file => file.uri === uri);
export function attach(added: Attached) {
	files = [...files.filter(file => file.uri !== added.uri || file.range !== added.range), added];
	drawComposer();
}

function edited() {
	saveDraft();
	grow();
	drawComposer();
}
/** Puts text in the place of a part of the message, and the cursor after it. */
export function insert(from: number, to: number, text: string) {
	input.value = `${input.value.slice(0, from)}${text} ${input.value.slice(to)}`;
	input.selectionStart = input.selectionEnd = from + text.length + 1;
	edited();
	input.focus();
}

function submit() {
	if (!hasDraft()) { return; }
	if (!chat.state.agent) {
		showModels();
		return;
	}
	const text = input.value.trim();
	const sent = files.filter(({ mention }) => !mention || text.includes(mention)).map(({ mention: _, ...file }) => file);
	post('send', { message: { text, files: sent, images } });
	input.value = '';
	files = [];
	images = [];
	follow();
	closeMenu();
	edited();
}

const readAsUrl = async (file: File) => new Promise<string>(resolve => {
	const reader = new FileReader();
	reader.addEventListener('load', () => { resolve(String(reader.result)); });
	reader.readAsDataURL(file);
});
async function addImages(list: FileList | null | undefined) {
	const readable = [...list ?? []].filter(file => /^image\/(?:png|jpeg|gif|webp)$/.test(file.type) && file.size < 8 << 20);
	const added = await Promise.all(readable.map(async file => {
		const url = await readAsUrl(file);
		return { mimeType: file.type, data: url.slice(url.indexOf(',') + 1) };
	}));
	images = [...images, ...added];
	drawComposer();
	input.focus();
}
/** Takes the files that were pasted or dropped. */
function take(event: Event, data: DataTransfer | null) {
	if (data?.files.length) {
		event.preventDefault();
		void addImages(data.files);
	}
}

input.addEventListener('paste', event => { take(event, event.clipboardData); });
composer.addEventListener('dragover', event => { event.preventDefault(); });
composer.addEventListener('drop', event => { take(event, event.dataTransfer); });
composer.addEventListener('mousedown', event => {
	if (event.target === composer || event.target === tools) {
		event.preventDefault();
		input.focus();
	}
});
input.addEventListener('input', edited);
input.addEventListener('keydown', event => {
	// 229: the key belongs to an input method, which Safari tells only after the composition.
	if (event.isComposing || event.keyCode === 229 || (openedMenu() === 'suggestions' && menuKey(event))) { return; }
	if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
		event.preventDefault();
		submit();
	} else if (event.key === 'Tab' && event.shiftKey && chat.state.mode) {
		event.preventDefault();
		nextMode();
	}
});
