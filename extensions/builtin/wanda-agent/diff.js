'use strict';

const maxEdits = 1500;

/** Line diff of two texts (Myers), as `{ t: ' ' | '-' | '+', s: line }`. `null` stands for a missing file. */
function diffLines(before, after) {
	const split = text => text === null || text === undefined || text === '' ? [] : text.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
	const a = split(before), b = split(after);
	let start = 0, endA = a.length, endB = b.length;
	while (start < endA && start < endB && a[start] === b[start]) { start++; }
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
	const same = (from, to) => a.slice(from, to).map(s => ({ t: ' ', s }));
	return [...same(0, start), ...middle(a.slice(start, endA), b.slice(start, endB)), ...same(endA, a.length)];
}

function middle(a, b) {
	const removed = s => ({ t: '-', s }), added = s => ({ t: '+', s });
	const n = a.length, m = b.length;
	if (!n || !m || n + m > 20_000) {
		return [...a.map(removed), ...b.map(added)];
	}
	const max = Math.min(n + m, maxEdits), offset = max + 1;
	const v = new Int32Array(2 * max + 3), trace = [];
	for (let d = 0; d <= max; d++) {
		trace.push(v.slice(offset - d - 1, offset + d + 2));
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
			while (x < n && x - k < m && a[x] === b[x - k]) { x++; }
			v[offset + k] = x;
			if (x >= n && x - k >= m) {
				return walkBack(a, b, trace, removed, added);
			}
		}
	}
	return [...a.map(removed), ...b.map(added)];
}

function walkBack(a, b, trace, removed, added) {
	const lines = [];
	let x = a.length, y = b.length;
	for (let d = trace.length - 1; d >= 0; d--) {
		const at = k => trace[d][k + d + 1], k = x - y;
		const previous = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
		const fromX = d ? at(previous) : 0, fromY = fromX - (d ? previous : 0);
		while (x > fromX && y > fromY) { lines.push({ t: ' ', s: a[--x] }); y--; }
		if (d) {
			lines.push(x > fromX ? removed(a[--x]) : added(b[--y]));
		}
	}
	return lines.reverse();
}

/** The changed lines with `context` lines around them, `{ t: '@' }` for a gap, and the totals. */
function summarize(before, after, context = 3, limit = 400) {
	const lines = diffLines(before, after);
	const add = lines.filter(line => line.t === '+').length, del = lines.filter(line => line.t === '-').length;
	const keep = new Uint8Array(lines.length);
	lines.forEach((line, i) => {
		if (line.t !== ' ') {
			keep.fill(1, Math.max(0, i - context), i + context + 1);
		}
	});
	const shown = [];
	for (let i = 0; i < lines.length && shown.length < limit; i++) {
		if (keep[i]) {
			shown.push(lines[i]);
		} else if (shown.length && shown.at(-1).t !== '@') {
			shown.push({ t: '@' });
		}
	}
	if (shown.at(-1)?.t === '@') { shown.pop(); }
	return { add, del, lines: shown, truncated: shown.length >= limit };
}

module.exports = { diffLines, summarize };
