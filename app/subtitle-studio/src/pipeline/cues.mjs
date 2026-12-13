// Port of youtube/zh_subs/build_bilingual.py (build_cues and everything it needs:
// clean_zh, zh_split, split_pair, split_one, build, _in_span, _merge_slivers) plus
// build_srt._enforce_order and SEP. Python's names are kept so the two can be compared.
//
// Cue arrays inside build are [start, end, zh|null, fa|null, en, index] like the Python
// lists; None is null. Sentences are indexed by position (Python's `i`).
import * as cjk from "./cjk.mjs";
import * as fa from "./fa.mjs";
import { convert } from "./traditional.mjs";
import { cpLen, pyRound, pyRoundInt } from "./util.mjs";

export const ZH_MAX = 22;      // Traditional chars per line; ~1400 px at ZH size 90
export const SEP = 0.04;       // build_srt.SEP: gap that must remain between one cue and the next
export const MIN_DUR = 1.0;    // no piece of a split sentence shorter than this

const pySplit = (s) => s.split(/\s+/).filter(Boolean);

export function clean_zh(text) {
	text = text.trim().replace(/\s+/g, " ");
	text = text.replace(/(?<=[0-9A-Za-z]) (?=[0-9A-Za-z])/g, "\x00");
	return text.replaceAll(" ", "").replaceAll("\x00", " ");
}

// Cut Chinese into n pieces of similar width: prefer punctuation near each target, else
// any legal point, never inside a Latin word or before closing punctuation.
export function zh_split(text, n) {
	const ch = Array.from(text);                       // Python indexes code points
	if (n <= 1 || ch.length < 2) return [text];
	const widths = [];
	let acc = 0.0;
	for (const c of ch) { acc += cjk.visual_len(c); widths.push(acc); }
	const total = widths[widths.length - 1];
	const ok = [];
	for (let i = 1; i < ch.length; i++) {
		if (!cjk._midword(ch, i) && !cjk.NO_LINE_START.includes(ch[i]) && !cjk.NO_LINE_END.includes(ch[i - 1])) ok.push(i);
	}
	const cuts = [];
	let last = 0;
	for (let k = 1; k < n; k++) {
		const target = total * k / n, window = total / n * 0.25;
		const cand = ok.filter((i) => i > last && ch.length - i >= n - k);
		if (!cand.length) break;
		const punct = cand.filter((i) => cjk.BREAK_AFTER.includes(ch[i - 1]) && Math.abs(widths[i - 1] - target) <= window);
		const pool = punct.length ? punct : cand;
		let best = pool[0];
		for (const i of pool) if (Math.abs(widths[i - 1] - target) < Math.abs(widths[best - 1] - target)) best = i;
		cuts.push(best);
		last = best;
	}
	const bounds = [0, ...cuts, ch.length], out = [];
	for (let j = 0; j + 1 < bounds.length; j++) {
		if (bounds[j + 1] > bounds[j]) out.push(ch.slice(bounds[j], bounds[j + 1]).join(""));
	}
	return out;
}

// Taiwan and Hong Kong quote with corner brackets (curly quotes leave a hole in Noto CJK).
const QUOTES = { "“": "「", "”": "」", "‘": "『", "’": "』" };
const translateQuotes = (s) => s.replace(/[“”‘’]/g, (c) => QUOTES[c]);

function overflow(zh_parts, fa_parts, zh_max, fa_max) {
	return zh_parts.some((p) => cjk.visual_len(p) > zh_max) || fa_parts.some((p) => cpLen(p) > fa_max);
}

// Cut one sentence into n [zh, fa, weight] pieces that each fit one line.
export function split_pair(zh, fat, dur, zh_max = ZH_MAX, fa_max = fa.MAX_CHARS) {
	let n = Math.max(1, Math.ceil(cjk.visual_len(zh) / zh_max), Math.ceil(cpLen(fat) / fa_max));
	// Avoid slivers, but a line too wide for the frame is worse: width wins over duration.
	const cap = Math.max(n, Math.trunc(dur / MIN_DUR)) + 2;
	let zp, fp;
	for (;;) {
		zp = zh_split(zh, n); fp = fa.split_text(fat, n);
		const k = Math.min(zp.length, fp.length);      // a short side can't split further
		if (k < n) { zp = zh_split(zh, k); fp = fa.split_text(fat, k); }
		if (!overflow(zp, fp, zh_max, fa_max) || n >= cap || k < n) break;
		n += 1;
	}
	const m = Math.min(zp.length, fp.length);
	zp = [...zp.slice(0, m - 1), zp.slice(m - 1).join("")];
	fp = [...fp.slice(0, m - 1), fp.slice(m - 1).join(" ")];
	const zt = zp.reduce((a, p) => a + cjk.visual_len(p), 0) || 1;
	const ft = fp.reduce((a, p) => a + cpLen(p), 0) || 1;
	return zp.map((z, j) => [z, fp[j], (cjk.visual_len(z) / zt + cpLen(fp[j]) / ft) / 2]);
}

// A one-language job: cut one sentence into [text, weight] pieces that fit a line.
export function split_one(text, dur, is_zh, zh_max = ZH_MAX, fa_max = fa.MAX_CHARS) {
	const wid = is_zh ? cjk.visual_len : cpLen;
	const n = Math.max(1, Math.ceil(wid(text) / (is_zh ? zh_max : fa_max)));
	const parts = is_zh ? zh_split(text, n) : fa.split_text(text, n);
	const tot = parts.reduce((a, p) => a + wid(p), 0) || 1;
	return parts.map((p) => [p, wid(p) / tot]);
}

// No cue may still be on screen when the next begins (build_srt._enforce_order).
export function _enforce_order(cues, sep = SEP) {
	for (let k = 0; k < cues.length - 1; k++) {
		const limit = cues[k + 1][0] - sep;
		if (cues[k][1] > limit) cues[k][1] = Math.max(cues[k][0] + 0.05, limit);
	}
	return cues;
}

// Join a cue too short to read to a neighbour when both lines still fit.
export function _merge_slivers(cues, min_dur = 0.7, max_gap = 0.45, zh_max = ZH_MAX, fa_max = fa.MAX_CHARS) {
	let k = 0;
	while (k < cues.length) {
		const c = cues[k];
		if (c[1] - c[0] >= min_dur) { k++; continue; }
		let merged = false;
		for (const j of [k + 1, k - 1]) {              // prefer merging forward
			if (!(0 <= j && j < cues.length)) continue;
			const [a, b] = k < j ? [k, j] : [j, k];
			const zh = cues[a][2] === null ? null : cues[a][2] + cues[b][2];
			const fat = cues[a][3] === null ? null : cues[a][3] + " " + cues[b][3];
			if (cues[b][0] - cues[a][1] <= max_gap && cjk.visual_len(zh || "") <= zh_max && cpLen(fat || "") <= fa_max) {
				cues[a] = [cues[a][0], cues[b][1], zh, fat, (cues[a][4] + " " + cues[b][4]).trim(), cues[a][5]];
				cues.splice(b, 1);
				k = Math.max(a - 1, 0);
				merged = true;
				break;
			}
		}
		if (!merged) k++;
	}
	return cues;
}

// zh / fat: {index: text} or null for a one-language job. marked = {sentences}.
export function build(marked, zh, fat, offset, variant = "tw", zh_max = ZH_MAX, fa_max = fa.MAX_CHARS, linger = 0.0) {
	const sents = marked.sentences;
	const keep = [];
	sents.forEach((s, i) => {
		if (s.kind === "speech" && (zh === null || i in zh) && (fat === null || i in fat)) keep.push(i);
	});
	let cues = [];
	keep.forEach((i, n) => {
		const s = sents[i];
		let t1 = s.end;
		if (n + 1 < keep.length) t1 = Math.min(t1, sents[keep[n + 1]].start - SEP);   // never run into the next
		const t0 = s.start;
		t1 = Math.max(t1, s.start + 0.01);
		const words = pySplit(s.text ?? "");
		const z = zh === null ? null : translateQuotes(convert(clean_zh(zh[i]), variant));
		const f = fat === null ? null : fa.normalise(fat[i]);
		let pieces;
		if (z !== null && f !== null) pieces = split_pair(z, f, t1 - t0, zh_max, fa_max);
		else if (z !== null) pieces = split_one(z, t1 - t0, true, zh_max, fa_max).map(([p, w]) => [p, null, w]);
		else pieces = split_one(f, t1 - t0, false, zh_max, fa_max).map(([p, w]) => [null, p, w]);
		let t = t0, w0 = 0, acc = 0.0;
		pieces.forEach(([zp, fp, weight], k) => {
			acc += weight;
			const last = k === pieces.length - 1;
			const end = last ? t1 : t0 + (t1 - t0) * acc;
			const w1 = last ? words.length : pyRoundInt(words.length * acc);
			cues.push([t + offset, end + offset, zp, fp, words.slice(w0, w1).join(" "), i]);
			t = end; w0 = w1;
		});
	});
	cues.sort((a, b) => a[0] - b[0]);                  // stable, by start only
	// hold a short cue long enough to read either line, borrowing silence only
	cues.forEach((c, k) => {
		const need = Math.max(1.0, cjk.visual_len(c[2] || "") / cjk.CHARS_PER_SEC, cpLen(c[3] || "") / fa.CHARS_PER_SEC);
		if (c[1] - c[0] >= need) return;
		const ceiling = k + 1 < cues.length ? cues[k + 1][0] - SEP : c[1] + need;
		c[1] = Math.max(c[1], Math.min(c[0] + need, ceiling));
	});
	// linger: keep each cue up a little into the pause after it (never into the next cue)
	if (linger > 0) {
		cues.forEach((c, k) => {
			const nxt = k + 1 < cues.length ? cues[k + 1][0] - SEP : c[1] + linger;
			c[1] = Math.max(c[1], Math.min(c[1] + linger, nxt));
		});
	}
	cues = _merge_slivers(_enforce_order(cues), 0.7, 0.45, zh_max, fa_max);
	return cues.map((c) => ({
		start: pyRound(c[0], 3), end: pyRound(c[1], 3),
		...(c[2] !== null ? { zh: c[2] } : {}),
		...(c[3] !== null ? { fa: c[3] } : {}),
		en: c[4], id: c[5],
	}));
}

// Sentences overlapping span, with times clipped to it.
export function _in_span(sentences, span) {
	if (!span) return [...sentences];
	const out = [];
	for (let s of sentences) {
		if (s.end <= span[0] + 1e-6 || s.start >= span[1]) continue;
		if (s.start < span[0] || s.end > span[1]) s = { ...s, start: Math.max(s.start, span[0]), end: Math.min(s.end, span[1]) };
		out.push(s);
	}
	return out;
}

// Cues for the service. sentences carry a stable `sid`; translations = {fa: {sid: text},
// zh: {sid: text}}; langs a non-empty subset of ["fa", "zh"]; span = [start, end] or null.
// Cue times are full-recording time. Each cue's `id` is the sid.
export function build_cues(sentences, translations, langs, span = null, variant = "tw",
	zh_max = ZH_MAX, fa_max = fa.MAX_CHARS, linger = 0.0) {
	langs = [...new Set(langs)];
	if (!langs.length || langs.some((l) => l !== "fa" && l !== "zh")) {
		throw new Error(`langs must be a non-empty subset of fa, zh: ${JSON.stringify(langs)}`);
	}
	const sents = _in_span(sentences, span);
	const pick = (lang) => {
		if (!langs.includes(lang)) return null;
		const out = {};
		sents.forEach((s, i) => {
			const v = (translations[lang] || {})[s.sid];
			if (v !== undefined && v !== null && String(v).trim()) out[i] = v;
		});
		return out;
	};
	const cues = build({ sentences: sents }, pick("zh"), pick("fa"), 0.0, variant, zh_max, fa_max, linger);
	for (const c of cues) c.id = sents[c.id].sid;
	return cues;
}
