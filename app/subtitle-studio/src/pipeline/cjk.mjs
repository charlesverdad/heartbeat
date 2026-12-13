// The part of youtube/zh_subs/cjk.py that build_bilingual and qa_bilingual use:
// full-width width counting and the line-breaking character classes.
// (wrap, fits, split_text, cues_for, to_srt belong to the single-language SRT path and are
// not ported; latin.py is only used by the English SRT track, which build_cues never touches.)

export const CHARS_PER_SEC = 9.0;
export const BREAK_AFTER = "，。！？；：、）》」』】…—";    // may end a line
export const NO_LINE_START = "，。！？；：、）》」』】…·";   // may not begin a line
export const NO_LINE_END = "（《「『【";                    // may not end a line

// Full-width chars count 1; ASCII counts half a cell. Per code point, like Python.
export function visual_len(s) {
	let n = 0;
	for (const c of s) n += c.codePointAt(0) < 0x2E80 ? 0.5 : 1.0;
	return n;
}

const WORDCHAR = /[0-9A-Za-z'’.-]/;

// True if breaking before chars[i] would cut a Latin word in half. `chars` is an array of
// code points (Array.from(text)), so indexes match Python's.
export function _midword(chars, i) {
	return 0 < i && i < chars.length && WORDCHAR.test(chars[i - 1]) && WORDCHAR.test(chars[i]);
}
