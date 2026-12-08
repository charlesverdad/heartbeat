// YouTube-style caption flow for the FreeShow overlay.
//
// Words fill left-aligned lines greedily. A line is committed (never reflows again) once the
// settled text has filled it; only the tail made of the last settled words plus the sentence still
// being recognised can change. Because greedy wrapping is prefix-stable, a revised interim result
// only re-flows from the first changed word onward, so earlier words never jump around.

/** Split text into tokens: words for spaced scripts, characters for Chinese/Japanese. */
export function tokenize(text, spaced = true) {
	const s = (text || '').replace(/\s+/g, ' ').trim();
	if (!s) return [];
	return spaced ? s.split(' ') : [...s.replace(/ /g, '')];
}

/** Greedy wrap of tokens into lines of at most maxChars (a token longer than maxChars gets its own line). */
export function wrapTokens(tokens, maxChars, spaced = true) {
	const lines = [];
	let cur = [];
	let len = 0;
	for (const t of tokens) {
		const add = cur.length && spaced ? t.length + 1 : t.length;
		if (cur.length && len + add > maxChars) {
			lines.push(cur);
			cur = [t];
			len = t.length;
		} else {
			cur.push(t);
			len += add;
		}
	}
	if (cur.length) lines.push(cur);
	return lines;
}

export class CaptionFlow {
	constructor({ maxChars = 60, spaced = true, keep = 8 } = {}) {
		this.maxChars = maxChars;
		this.spaced = spaced;
		this.keep = keep; // committed lines kept in memory
		this.reset();
	}

	reset() {
		this.committed = []; // array of token arrays, immutable
		this.tail = []; // settled tokens not yet filling a whole line
		this.interim = []; // tokens of the sentence still being recognised
	}

	/** A sentence settled: its words join the settled tail; full lines get committed. */
	addFinal(text) {
		this.interim = [];
		this.tail = this.tail.concat(tokenize(text, this.spaced));
		const lines = wrapTokens(this.tail, this.maxChars, this.spaced);
		// Every line but the last is full: commit it. The last line stays open for more words.
		while (lines.length > 1) this.committed.push(lines.shift());
		this.tail = lines[0] || [];
		if (this.committed.length > this.keep) this.committed.splice(0, this.committed.length - this.keep);
	}

	setInterim(text) {
		this.interim = tokenize(text, this.spaced);
	}

	clearInterim() {
		this.interim = [];
	}

	/** The newest n display lines, each an array of tokens. */
	lines(n) {
		const open = wrapTokens(this.tail.concat(this.interim), this.maxChars, this.spaced);
		return this.committed.concat(open).slice(-n);
	}
}

/**
 * Compare the previous and next display (arrays of token arrays) and mark the tokens to animate:
 * everything from the first position where the flattened token sequence differs. Lines that scrolled
 * off the top are matched by content, so a scroll alone does not re-animate visible words.
 */
export function diffTokens(prev, next) {
	const flat = (lines) => lines.flat();
	const a = flat(prev);
	const b = flat(next);
	// Lines may have scrolled off the top: align the new stream with the position in the old one that
	// shares the longest common run from the start (ties go to the earliest). Everything after that
	// run is new or changed and gets animated.
	let same = 0;
	for (let k = 0; k < a.length; k++) {
		let n = 0;
		while (n < b.length && k + n < a.length && a[k + n] === b[n]) n++;
		if (n > same) same = n;
	}
	// Map back to [line, index] booleans.
	let i = 0;
	return next.map((line) => line.map(() => i++ >= same));
}
