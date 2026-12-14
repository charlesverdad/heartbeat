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

// For matching words across two versions of a sentence: case and punctuation don't count.
const key = (t) => t.toLowerCase().replace(/[.,!?;:"'“”‘’«»()\[\]…،؛؟。，！？、；：「」『』]/g, '');

/**
 * Where a new version of a sentence carries on after the words already frozen on screen. A translation is
 * re-made each time the speaker adds words, so its early words can change; frozen words stay as shown and the
 * new version continues after the place that matches the end of the frozen words, found near the same
 * position (a few words either way). With no match, it carries on at the same word count.
 */
export function continueAfter(frozen, toks, spaced = true) {
	if (!frozen.length) return toks;
	const at = frozen.length;
	const slack = Math.max(4, Math.round(at * 0.5));
	const tk = toks.map(key);
	for (const n of spaced ? [3, 2] : [4, 3, 2]) {
		if (frozen.length < n) continue;
		const anchor = frozen.slice(-n).map(key);
		let best = -1;
		for (let i = 0; i + n <= tk.length; i++) {
			if (Math.abs(i + n - at) > slack) continue;
			if (anchor.every((a, j) => a === tk[i + j]) && (best < 0 || Math.abs(i + n - at) < Math.abs(best - at))) best = i + n;
		}
		if (best >= 0) return toks.slice(best);
	}
	return toks.slice(Math.min(at, toks.length));
}

export class CaptionFlow {
	// freeze: lines of a sentence still being recognised are frozen once they scroll up off the bottom line,
	// so a re-made translation only changes the bottom line (otherwise every visible line can keep rewriting).
	constructor({ maxChars = 60, spaced = true, keep = 8, freeze = false } = {}) {
		this.maxChars = maxChars;
		this.spaced = spaced;
		this.freeze = freeze;
		this.keep = keep; // committed lines kept in memory
		this.reset();
	}

	reset() {
		this.committed = []; // array of token arrays, immutable
		this.dropped = 0; // committed lines forgotten (past keep), so line numbers carry on
		this.tail = []; // settled tokens not yet filling a whole line
		this.interim = []; // tokens of the sentence still being recognised, after the frozen ones
		this.frozen = []; // its first tokens, frozen in lines that have scrolled up
	}

	/** A sentence settled: its words join the settled tail; full lines get committed. */
	addFinal(text) {
		const toks = tokenize(text, this.spaced);
		this.tail = this.tail.concat(this.frozen, continueAfter(this.frozen, toks, this.spaced));
		this.interim = [];
		this.frozen = [];
		const lines = wrapTokens(this.tail, this.maxChars, this.spaced);
		// Every line but the last is full: commit it. The last line stays open for more words.
		while (lines.length > 1) this.committed.push(lines.shift());
		this.tail = lines[0] || [];
		if (this.committed.length > this.keep) this.dropped += this.committed.splice(0, this.committed.length - this.keep).length;
	}

	setInterim(text) {
		this.interim = continueAfter(this.frozen, tokenize(text, this.spaced), this.spaced);
		if (!this.freeze) return;
		// Every open line but the bottom one is full: freeze the sentence's words in them.
		const open = wrapTokens(this.tail.concat(this.frozen, this.interim), this.maxChars, this.spaced);
		const upto = open.slice(0, -1).flat().length - this.tail.length - this.frozen.length;
		if (upto > 0) {
			this.frozen = this.frozen.concat(this.interim.slice(0, upto));
			this.interim = this.interim.slice(upto);
		}
	}

	clearInterim() {
		this.interim = [];
		this.frozen = [];
	}

	/**
	 * The language changes (two-way: the other side speaks): the words so far keep their line and the new language
	 * starts on a line of its own, so no line mixes the two. A live sentence of the old language is dropped.
	 */
	breakLine() {
		this.clearInterim();
		if (!this.tail.length) return;
		this.committed.push(this.tail);
		this.tail = [];
		if (this.committed.length > this.keep) this.dropped += this.committed.splice(0, this.committed.length - this.keep).length;
	}

	/** The running number of the first of the newest n display lines: when it goes up, the lines scrolled up. */
	first(n) {
		const open = wrapTokens(this.tail.concat(this.frozen, this.interim), this.maxChars, this.spaced).length;
		return this.dropped + Math.max(0, this.committed.length + open - n);
	}

	/** The newest n display lines, each an array of tokens. */
	lines(n) {
		const open = wrapTokens(this.tail.concat(this.frozen, this.interim), this.maxChars, this.spaced);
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
