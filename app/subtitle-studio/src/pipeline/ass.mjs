// Port of youtube/zh_subs/bilingual_ass.py: ts, validate_style, esc, _specs and ass().
// (check_fonts, ass_filter and burn stay on the runner: they touch the disk and ffmpeg.)
import * as fa from "./fa.mjs";
import { pyFixed } from "./util.mjs";

export const ZH_FONT = "Noto Sans CJK TC Medium";
export const FA_FONT = "Vazirmatn SemiBold";
export const ZH_SIZE = 90, FA_SIZE = 94;     // libass size = font line height
export const BOTTOM = 22, GAP = -12, TOP = 36;

export const SIZES = { M: 70, L: 90, XL: 112 };          // zh px at 1080p; Farsi gets FA_BONUS more
export const FA_BONUS = FA_SIZE - ZH_SIZE;
export const COLORS = { white: "&H00FFFFFF", yellow: "&H0000FFFF" };   // &HAABBGGRR
export const STYLE_ENUMS = { size: Object.keys(SIZES), pos: ["top", "bottom"],
	look: ["outline", "box"], color: Object.keys(COLORS) };
export const LAYOUTS = ["split", "stacked", "custom"];

// H:MM:SS.cc, Python's f"{h}:{m:02d}:{s:05.2f}" (so 59.999 prints 60.00, as it does there).
export function ts(t) {
	t = Math.max(t, 0);
	const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
	return `${h}:${String(m).padStart(2, "0")}:${pyFixed(s, 2).padStart(5, "0")}`;
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const sameKeys = (o, keys) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => k.includes(x)); };
const list = (a) => "(" + a.map((x) => `'${x}'`).join(", ") + ")";   // Python's tuple repr, for messages

// Strict check of the Studio style JSON. Throws Error (Python's ValueError); returns
// [{lang: sub}, layout].
export function validate_style(style) {
	if (!isObj(style) || !sameKeys(style, ["layout", "subs"])) throw new Error("style must be an object with exactly layout and subs");
	if (!LAYOUTS.includes(style.layout)) throw new Error(`layout must be one of ${list(LAYOUTS)}`);
	const subs = style.subs;
	if (!Array.isArray(subs) || !(subs.length >= 1 && subs.length <= 2)) throw new Error("subs must be a list of 1 or 2 entries");
	const out = {};
	for (const sub of subs) {
		if (!isObj(sub) || !sameKeys(sub, ["lang", ...Object.keys(STYLE_ENUMS)])) throw new Error("each sub needs exactly lang, size, pos, look, color");
		if (sub.lang !== "fa" && sub.lang !== "zh") throw new Error("lang must be fa or zh");
		if (sub.lang in out) throw new Error(`duplicate language ${sub.lang}`);
		for (const [k, allowed] of Object.entries(STYLE_ENUMS)) {
			if (typeof sub[k] !== "string" || !allowed.includes(sub[k])) throw new Error(`${k} must be one of ${list(allowed)}`);
		}
		out[sub.lang] = sub;
	}
	return [out, style.layout];
}

// ASS text is markup: braces get libass's own escape, a backslash becomes the full-width
// one, a newline would end the Dialogue line.
export function esc(text) {
	return text.replaceAll("\\", "＼").replaceAll("{", "\\{").replaceAll("}", "\\}")
		.replaceAll("\r", " ").replaceAll("\n", " ");
}

// Per-language ASS style fields {lang: {...}}. With no style: the house style.
export function _specs(layout, zh_size, fa_size, bottom, style) {
	const base = { colour: "&H00FFFFFF", bs: 1, outline: "3.5", shadow: "3", back: "&H90000000" };
	if (style === null || style === undefined) {
		const [fa_align, fa_margin] = layout === "split" ? [8, TOP] : [2, bottom + Math.trunc(zh_size * 1.15) + GAP];
		return {
			zh: { ...base, font: ZH_FONT, size: zh_size, align: 2, margin: bottom, enc: 1 },
			fa: { ...base, font: FA_FONT, size: fa_size, align: fa_align, margin: fa_margin, enc: -1 },
		};
	}
	const [subs, lay] = validate_style(style);
	const out = {};
	for (const [lang, sub] of Object.entries(subs)) {
		const look = sub.look === "outline" ? base : { ...base, bs: 3, outline: "8", shadow: "0", back: "&H99000000" };
		out[lang] = { ...look, colour: COLORS[sub.color], font: lang === "fa" ? FA_FONT : ZH_FONT,
			size: SIZES[sub.size] + (lang === "fa" ? FA_BONUS : 0), enc: lang === "fa" ? -1 : 1, pos: sub.pos };
	}
	const two = Object.keys(out).length === 2;
	if (two && lay === "split") { out.fa.pos = "top"; out.zh.pos = "bottom"; }
	else if (two && lay === "stacked") { out.fa.pos = out.zh.pos = "bottom"; }
	for (const o of Object.values(out)) {
		const top = o.pos === "top"; delete o.pos;
		[o.align, o.margin] = top ? [8, TOP] : [2, bottom];
	}
	if (two && out.fa.align === out.zh.align) {      // same edge: Farsi on the outer side
		const f = out.fa, z = out.zh;
		if (f.align === 2) f.margin = bottom + Math.trunc(z.size * 1.15) + GAP;
		else z.margin = TOP + Math.trunc(f.size * 1.15) + GAP;
	}
	return out;
}

export function ass(cues, t0 = 0.0, layout = "split", zh_size = ZH_SIZE, fa_size = FA_SIZE, bottom = BOTTOM, style = null) {
	const sp = _specs(layout, zh_size, fa_size, bottom, style);
	const rows = [["ZH", sp.zh], ["FA", sp.fa]].filter(([, o]) => o).map(([n, o]) =>
		`Style: ${n},${o.font},${o.size},${o.colour},${o.colour},&H00000000,${o.back},` +
		`0,0,0,0,100,100,0,0,${o.bs},${o.outline},${o.shadow},${o.align},60,60,${o.margin},${o.enc}`).join("\n");
	// colours are &HAABBGGRR; the drop shadow is drawn in BackColour. Encoding -1 lets libass
	// pick each line's base direction, so Farsi punctuation lands on the correct (left) end.
	const head = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${rows}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
	const lines = [];
	for (const c of cues) {
		if (c.end <= t0) continue;
		const a = ts(c.start - t0), b = ts(c.end - t0);
		if (sp.zh && "zh" in c) lines.push(`Dialogue: 0,${a},${b},ZH,,0,0,0,,${esc(c.zh)}`);
		// RLM: a line opening with a Latin name would otherwise lay out left to right
		if (sp.fa && "fa" in c) lines.push(`Dialogue: 0,${a},${b},FA,,0,0,0,,${fa.RLM}${esc(c.fa)}`);
	}
	return head + lines.join("\n") + "\n";
}
