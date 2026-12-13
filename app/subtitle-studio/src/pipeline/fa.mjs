// Port of youtube/zh_subs/fa.py: Persian orthography, register checks and cue splitting.
import { cpLen } from "./util.mjs";

export const MAX_CHARS = 50;         // one line at FA size 94 on a 1920-wide script
export const CHARS_PER_SEC = 17.0;
export const RLM = "‏";         // forces a right-to-left paragraph when a line starts with Latin

// Islamic register a Christian viewer will object to (see glossary_fa.json _avoid).
export const AVOID = {
	"الله": "God is خدا",
	"حضرت عیسی": "write عیسی / عیسی مسیح",
	"عیسی (ع)": "write عیسی / عیسی مسیح",
	"روح‌الله": "Quranic title for Jesus",
	"نماز": "prayer is دعا",
	"مسجد": "mosque, never church",
};

export const BREAK_AFTER = "،؛:.!؟?»)…";

// Persian letter forms, single spaces, no stray directional marks.
export function normalise(text) {
	text = text.replaceAll("ي", "ی").replaceAll("ى", "ی").replaceAll("ك", "ک");
	text = text.replaceAll(RLM, "").replaceAll("‎", "");
	return text.replace(/[ \t\n]+/g, " ").trim();
}

// Register and orthography issues in one line, as short strings.
export function problems(text) {
	const out = [];
	if (/[يك]/.test(text)) out.push("Arabic ي/ك (use Persian ی/ک)");
	for (const [word, why] of Object.entries(AVOID)) if (text.includes(word)) out.push(`${word}: ${why}`);
	return out;
}

// Cut `text` into n pieces of similar length at word boundaries, preferring a boundary
// that follows punctuation. Never splits inside a word.
export function split_text(text, n) {
	const words = text.split(" ");
	if (n <= 1 || words.length < 2) return [text];
	n = Math.min(n, words.length);
	const ends = [];
	let pos = 0;
	for (const w of words) { pos += cpLen(w) + 1; ends.push(pos - 1); }
	const total = cpLen(text), cuts = [];
	let last = 0;
	for (let k = 1; k < n; k++) {
		const target = total * k / n;
		let best = null, bestCost = null;
		for (let i = last; i < words.length - (n - k); i++) {
			const w = words[i];
			const cost = Math.abs(ends[i] - target) - (BREAK_AFTER.includes(Array.from(w).pop()) ? 6 : 0);
			if (bestCost === null || cost < bestCost) { best = i; bestCost = cost; }
		}
		cuts.push(best + 1);
		last = best + 1;
	}
	const bounds = [0, ...cuts, words.length], out = [];
	for (let j = 0; j + 1 < bounds.length; j++) {
		if (bounds[j + 1] > bounds[j]) out.push(words.slice(bounds[j], bounds[j + 1]).join(" "));
	}
	return out;
}
