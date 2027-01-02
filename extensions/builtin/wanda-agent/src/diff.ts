/** The most edits to look for before the two texts count as wholly different. */
const maxEdits = 1500;

export type DiffLine = { t: ' ' | '-' | '+'; s: string };
/** A changed line or one around it, or `@` for a gap between them. */
export type ShownLine = DiffLine | { t: '@' };

const split = (text: string | null | undefined) => text === null || text === undefined || text === '' ? [] : text.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
const removed = (s: string): DiffLine => ({ t: '-', s });
const added = (s: string): DiffLine => ({ t: '+', s });
const same = (s: string): DiffLine => ({ t: ' ', s });

/** Line diff of two texts (Myers), as `{ t: ' ' | '-' | '+', s: line }`. `null` stands for a missing file. */
export function diffLines(before: string | null | undefined, after: string | null | undefined): Array<DiffLine> {
	const a = split(before), b = split(after);
	let start = 0, endA = a.length, endB = b.length;
	while (start < endA && start < endB && a[start] === b[start]) { start++; }
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
	return [...a.slice(0, start).map(same), ...middle(a.slice(start, endA), b.slice(start, endB)), ...a.slice(endA).map(same)];
}

function middle(a: ReadonlyArray<string>, b: ReadonlyArray<string>): Array<DiffLine> {
	const n = a.length, m = b.length;
	if (!n || !m || n + m > 20_000) {
		return [...a.map(removed), ...b.map(added)];
	}
	const max = Math.min(n + m, maxEdits), offset = max + 1;
	const v = new Int32Array(2 * max + 3), trace: Array<Int32Array> = [];
	const at = (k: number) => v[offset + k] ?? 0;
	for (let d = 0; d <= max; d++) {
		trace.push(v.slice(offset - d - 1, offset + d + 2));
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? at(k + 1) : at(k - 1) + 1;
			while (x < n && x - k < m && a[x] === b[x - k]) { x++; }
			v[offset + k] = x;
			if (x >= n && x - k >= m) {
				return walkBack(a, b, trace);
			}
		}
	}
	return [...a.map(removed), ...b.map(added)];
}

const line = (text: ReadonlyArray<string>, index: number) => text[index] ?? '';

function walkBack(a: ReadonlyArray<string>, b: ReadonlyArray<string>, trace: ReadonlyArray<Int32Array>) {
	const lines: Array<DiffLine> = [];
	let x = a.length, y = b.length;
	for (let d = trace.length - 1; d >= 0; d--) {
		const at = (k: number) => trace[d]?.[k + d + 1] ?? 0, k = x - y;
		const previous = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
		const fromX = d ? at(previous) : 0, fromY = fromX - (d ? previous : 0);
		while (x > fromX && y > fromY) { lines.push(same(line(a, --x))); y--; }
		if (d) {
			lines.push(x > fromX ? removed(line(a, --x)) : added(line(b, --y)));
		}
	}
	return lines.reverse();
}

/** The changed lines with `context` lines around them, `{ t: '@' }` for a gap, and the totals. */
export function summarize(before: string | null, after: string | null, context = 3, limit = 400) {
	const lines = diffLines(before, after);
	const add = lines.filter(line => line.t === '+').length, del = lines.filter(line => line.t === '-').length;
	const keep = new Uint8Array(lines.length);
	lines.forEach((line, i) => {
		if (line.t !== ' ') {
			keep.fill(1, Math.max(0, i - context), i + context + 1);
		}
	});
	const shown: Array<ShownLine> = [];
	for (const [i, line] of lines.entries()) {
		if (shown.length >= limit) {
			break;
		}
		if (keep[i]) {
			shown.push(line);
		} else if (shown.length && shown.at(-1)?.t !== '@') {
			shown.push({ t: '@' });
		}
	}
	if (shown.at(-1)?.t === '@') { shown.pop(); }
	return { add, del, lines: shown, truncated: shown.length >= limit };
}
