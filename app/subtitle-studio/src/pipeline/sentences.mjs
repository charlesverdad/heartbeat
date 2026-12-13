// Port of youtube/zh_subs/sentences.py (flatten, sentences), filter_song.py (mark) and
// service.py (text_hash, make_sentences, guess_span). Pure: no I/O.
//
// makeSentences takes the PARSED asr_en.json ({offset, segments}), not a workdir; the Python
// returns early when sentences.json already exists, which the caller (a stored artifact) does.
//
// Floats: Python's round(x, 3) is reproduced by util.pyRound (half to even on exact ties).
import { pyRound } from "./util.mjs";

// ---- sha1 (sync, so makeSentences stays sync; crypto.subtle is async) -------------------
function sha1hex(str) {
	const bytes = new TextEncoder().encode(str);
	const n = bytes.length, words = [];
	for (let i = 0; i < n; i++) words[i >> 2] |= bytes[i] << (24 - (i % 4) * 8);
	words[n >> 2] |= 0x80 << (24 - (n % 4) * 8);
	const len = (((n + 8) >> 6) + 1) * 16;
	for (let i = 0; i < len; i++) words[i] ||= 0;
	words[len - 1] = n * 8;                     // texts are far below 2^32 bits
	let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
	const rol = (x, k) => (x << k) | (x >>> (32 - k));
	for (let b = 0; b < len; b += 16) {
		const w = words.slice(b, b + 16);
		for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
		let [a, bb, c, d, e] = [h0, h1, h2, h3, h4];
		for (let i = 0; i < 80; i++) {
			const [f, k] = i < 20 ? [(bb & c) | (~bb & d), 0x5a827999]
				: i < 40 ? [bb ^ c ^ d, 0x6ed9eba1]
				: i < 60 ? [(bb & c) | (bb & d) | (c & d), 0x8f1bbcdc]
				: [bb ^ c ^ d, 0xca62c1d6];
			const t = (rol(a, 5) + f + e + k + w[i]) | 0;
			e = d; d = c; c = rol(bb, 30); bb = a; a = t;
		}
		h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
	}
	return [h0, h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

export function text_hash(text) { return sha1hex(text).slice(0, 12); }

// Python str.split() with no argument.
const pySplit = (s) => s.split(/\s+/).filter(Boolean);

// ---- sentences.py -----------------------------------------------------------------------
export function flatten(asr) {
	const out = [];
	for (const s of asr.segments) {
		if (s.words && s.words.length) {
			for (const w of s.words) out.push({ w: w.w, s: w.s, e: w.e, ...("p" in w ? { p: w.p } : {}) });
		} else {                                   // segment lacked word timings; use its span
			out.push({ w: s.text, s: s.start, e: s.end });
		}
	}
	return out;
}

const ABBREV = /\b(Mr|Mrs|Ms|Dr|St|vs|etc|e\.g|i\.e|Rev|Fr|Jr|Sr)\.$/i;
export const LOW_P = 0.5;

export function sentences(words, max_gap = 1.6, max_words = 60) {
	const sents = [];
	let cur = [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		cur.push(w);
		const txt = w.w.trim();
		const gap = i + 1 < words.length ? words[i + 1].s - w.e : 99;
		const ends = /[.?!]['")\]]?$/.test(txt) && !ABBREV.test(txt);
		if ((ends && gap > 0.06) || gap >= max_gap || cur.length >= max_words) { sents.push(cur); cur = []; }
	}
	if (cur.length) sents.push(cur);
	const out = [];
	for (const grp of sents) {
		const text = grp.map((w) => w.w).join("").replace(/\s+/g, " ").trim();
		if (!text) continue;
		const sent = { start: grp[0].s, end: grp[grp.length - 1].e, text, n_words: grp.length };
		const ps = grp.filter((w) => "p" in w).map((w) => w.p);
		if (ps.length) {                           // Whisper's confidence, for suspects.mjs
			sent.min_p = pyRound(Math.min(...ps), 3);
			sent.mean_p = pyRound(ps.reduce((a, b) => a + b, 0) / ps.length, 3);
			sent.low = [];
			grp.forEach((w, k) => { if ((w.p ?? 1) < LOW_P) sent.low.push([k, w.w.trim(), w.p]); });
		}
		out.push(sent);
	}
	return out;
}

// ---- filter_song.py: mark ---------------------------------------------------------------
const WPS_MAX = 2.0, DUR_MIN = 8.0, RUN_MIN = 2;
const LOOP_MIN_WORDS = 8, LOOP_UNIQUE_MAX = 0.35, LOOP_TOP_MIN = 0.5;

function wps(s) {
	const d = s.end - s.start;
	return d > 0 ? pySplit(s.text).length / d : 99.0;
}
const stripChars = (x, chars) => {
	let a = 0, b = x.length;
	while (a < b && chars.includes(x[a])) a++;
	while (b > a && chars.includes(x[b - 1])) b--;
	return x.slice(a, b);
};

export function mark(sents, detect_song = true) {
	for (const s of sents) s.kind = "speech";
	// song: contiguous runs of slow, long lines
	const cand = detect_song
		? sents.map((s, i) => i).filter((i) => wps(sents[i]) < WPS_MAX && (sents[i].end - sents[i].start) > DUR_MIN)
		: [];
	const runs = [];
	let run = [];
	for (const i of cand) {
		if (run.length && i - run[run.length - 1] <= 2) run.push(i);
		else { if (run.length >= RUN_MIN) runs.push(run); run = [i]; }
	}
	if (run.length >= RUN_MIN) runs.push(run);
	for (const r of runs) for (let i = r[0]; i <= r[r.length - 1]; i++) sents[i].kind = "song";

	// hallucination: identical short text in adjacent sentences
	const idx = new Map();
	sents.forEach((s, i) => {
		if (pySplit(s.text).length <= 4) {
			const k = s.text.trim();
			if (!idx.has(k)) idx.set(k, []);
			idx.get(k).push(i);
		}
	});
	for (const hits of idx.values()) {
		if (hits.length < 4) continue;
		let adjacent = 0;
		for (let k = 0; k + 1 < hits.length; k++) if (hits[k + 1] - hits[k] <= 2) adjacent++;
		if (adjacent / (hits.length - 1) >= 0.8) for (const i of hits) sents[i].kind = "halluc";
	}

	// hallucination: a long sentence that is mostly one repeated token
	for (const s of sents) {
		if (s.kind !== "speech") continue;
		const w = pySplit(s.text).map((x) => stripChars(x.toLowerCase(), ".,!?;:\"'"));
		if (w.length < LOOP_MIN_WORDS) continue;
		const counts = new Map();
		for (const x of w) counts.set(x, (counts.get(x) || 0) + 1);
		if (counts.size / w.length <= LOOP_UNIQUE_MAX || Math.max(...counts.values()) / w.length >= LOOP_TOP_MIN) s.kind = "halluc";
	}
	return sents;
}

// ---- service.py: make_sentences, guess_span ---------------------------------------------
// Sentences with STABLE ids: sid "s0001"..., hash = sha1(text)[:12]. Returns the array.
export function makeSentences(asr) {
	const sents = mark(sentences(flatten(asr)));
	sents.forEach((s, n) => { s.sid = "s" + String(n + 1).padStart(4, "0"); s.hash = text_hash(s.text); });
	return sents;
}

// The sentences.json document, {offset, sentences}.
export function makeSentencesDoc(asr) {
	return { offset: asr.offset ?? 0.0, sentences: makeSentences(asr) };
}

const SONG_BRIDGE = 60.0, SPEECH_GAP = 120.0;

export function guessSpan(sents) {
	const live = sents.filter((s) => s.kind !== "halluc");
	const speech = live.filter((s) => s.kind === "speech");
	if (!speech.length) return [0.0, sents.reduce((m, s) => Math.max(m, s.end), 0.0)];
	const blocks = [];                                // [kind, first, last, sentences]
	for (const s of live) {
		const last = blocks[blocks.length - 1];
		if (last && last[0] === s.kind) { last[2] = s.end; last[3].push(s); }
		else blocks.push([s.kind, s.start, s.end, [s]]);
	}
	const isSong = (b) => b[0] === "song" && b[2] - b[1] >= SONG_BRIDGE;
	const songs = blocks.filter(isSong);
	const firstSong = songs.length ? songs[0][1] : null;
	const stretches = [];
	let cur = [];
	for (const b of blocks) {
		if (isSong(b)) {
			if (cur.length) stretches.push(cur);
			cur = [];
		} else if (b[0] === "speech") {
			for (const s of b[3]) {
				if (cur.length && s.start - cur[cur.length - 1].end >= SPEECH_GAP) { stretches.push(cur); cur = []; }
				cur.push(s);
			}
		}
	}
	if (cur.length) stretches.push(cur);
	let pool = stretches.filter((c) => firstSong === null || c[0].start >= firstSong);
	if (!pool.length) pool = stretches;
	let best = pool[0], bestLen = best[best.length - 1].end - best[0].start;
	for (const c of pool) {                           // first of equals wins, as Python's max
		const l = c[c.length - 1].end - c[0].start;
		if (l > bestLen) { best = c; bestLen = l; }
	}
	return [best[0].start, best[best.length - 1].end];
}
