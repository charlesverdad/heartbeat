// Parity of src/pipeline/*.mjs with the Python in youtube/zh_subs. The fixtures are written
// by test/fixtures/gen_pipeline.py running the Python on real recordings; nothing here
// recomputes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeSentences, makeSentencesDoc, guessSpan, text_hash, flatten, sentences, mark } from "../src/pipeline/sentences.mjs";
import * as sus from "../src/pipeline/suspects.mjs";
import { convert, fix_locative_li } from "../src/pipeline/traditional.mjs";
import { build_cues, zh_split, ZH_MAX, SEP } from "../src/pipeline/cues.mjs";
import * as cjk from "../src/pipeline/cjk.mjs";
import * as fa from "../src/pipeline/fa.mjs";
import { ass, validate_style, esc, ts } from "../src/pipeline/ass.mjs";
import { text_checks } from "../src/pipeline/qa.mjs";
import { pyFixed, pyRound, pyRoundInt } from "../src/pipeline/util.mjs";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const load = (n) => JSON.parse(readFileSync(join(dir, n), "utf8"));
const P = load("pipeline.json");
const T = load("s2tw.json");

// ---- sentences --------------------------------------------------------------------------
test("make_sentences: the same sentences, kinds, sids and hashes as Python", () => {
	const got = makeSentences(structuredClone(P.asr));
	assert.equal(got.length, P.sentences.length);
	assert.ok(got.length >= 100);
	assert.deepEqual(new Set(got.map((s) => s.kind)), new Set(["speech", "song", "halluc"]));
	assert.deepEqual(got, P.sentences);
	assert.deepEqual(makeSentencesDoc(structuredClone(P.asr)), { offset: 0, sentences: P.sentences });
});

test("text_hash is sha1[:12] of the UTF-8 text", () => {
	for (const [t, h] of P.hash_cases) assert.equal(text_hash(t), h, JSON.stringify(t));
	for (const t of ["", "a", "é".repeat(100), "x".repeat(55), "x".repeat(56), "x".repeat(64), "\u{1F600}"]) {
		assert.equal(text_hash(t), createHash("sha1").update(t, "utf8").digest("hex").slice(0, 12));
	}
});

test("guess_span: the same span as Python, including the edge cases", () => {
	for (const c of P.span_cases) assert.deepEqual(guessSpan(c.sentences), c.span, c.name);
	assert.deepEqual(guessSpan(P.sentences), P.span);
});

test("flatten falls back to a segment's span when it has no word timings", () => {
	assert.deepEqual(flatten({ segments: [{ start: 1, end: 2, text: " Hi", words: [] }, { start: 3, end: 4, text: " Yo", words: [{ w: " Yo", s: 3, e: 4, p: 0.5 }] }] }),
		[{ w: " Hi", s: 1, e: 2 }, { w: " Yo", s: 3, e: 4, p: 0.5 }]);
	assert.deepEqual(sentences([]), []);
	assert.deepEqual(mark([]), []);
});

// ---- suspects ---------------------------------------------------------------------------
test("suspect(): thresholds, kinds and missing confidences", () => {
	for (const [s, want] of P.suspects.cases) assert.equal(sus.suspect(s, 0.45, 0.75), want, JSON.stringify(s));
});

test("windows, ids and the merged per-sid result match Python at three sensitivities", () => {
	const dur = P.suspects.dur, vt = P.vocab_txt;
	for (const set of P.suspects.sets) {
		assert.deepEqual(sus.suspectIds(P.sentences, set.low_p, set.mean_p), set.ids);
		assert.deepEqual(sus.windows(P.sentences, set.ids, dur), set.windows);
		const plan = sus.listenPlan(P.sentences, dur, vt, P.vocab_extra, set);
		assert.deepEqual(plan.ids, set.ids);
		assert.deepEqual(plan.windows, set.windows);
		assert.deepEqual(plan.params.windows, set.windows.map((w) => ({ a: w.a, b: w.b })));
		assert.equal(plan.params.prompt, P.prompt);
		assert.deepEqual(sus.mergeAlts(P.sentences, plan, set.asr_alts), set.expected);
		assert.deepEqual(sus.mergeAlts(P.sentences, plan, null), set.expected_no_alts);
	}
	assert.ok(P.suspects.sets.some((s) => s.windows.some((w) => w.ids.length > 1)), "a merged window is covered");
});

test("words_in and vocab_prompt", () => {
	for (const c of P.suspects.words_in) assert.equal(sus.words_in(c.words, c.s, c.e), c.out, JSON.stringify([c.s, c.e]));
	assert.equal(sus.vocab_prompt(P.vocab_txt, P.vocab_extra), P.prompt);
	assert.ok(sus.vocab(P.vocab_txt, P.vocab_extra).slice(0, 3).join() === "Exodus 17,Amalek,Heartbeat Church");
	assert.ok(sus.vocab_prompt("x".repeat(1000)).length === 800);
});

// ---- traditional ------------------------------------------------------------------------
// The Python uses opencc-python-reimplemented, whose dictionaries are older than opencc-js's
// (OpenCC 1.1.x). On 17,214 distinct corpus lines they differ on 63 (0.37%), only in these
// character choices; the JS side is the newer, more correct OpenCC output (and fixes the
// Python's 不斷髮生 for 不斷發生). Anything else is a regression.
const KNOWN = new Set(["象>像", "周>週", "里>裡", "髮>發", "託>托", "只>隻", "黴>霉", "伙>夥"]);
function diffsOf(py, js) {
	const a = Array.from(py), b = Array.from(js);
	if (a.length !== b.length) return null;
	return a.flatMap((c, i) => (c === b[i] ? [] : [c + ">" + b[i]]));
}

test("s2tw: JS equals Python except the known dictionary-version characters", () => {
	let diff = 0;
	for (const [src, py] of T.tw) {
		const js = convert(src);
		if (js === py) continue;
		diff++;
		const d = diffsOf(py, js);
		assert.ok(d && d.every((x) => KNOWN.has(x)), `unexpected difference for ${src}\n py ${py}\n js ${js}`);
	}
	assert.ok(T.tw.length >= 600);
	assert.ok(diff / T.tw.length < 0.15, `${diff} of ${T.tw.length} differ`);   // the sample is enriched with hot characters
	const exact = T.tw.filter(([src, py]) => convert(src) === py).length;
	assert.ok(exact / T.tw.length > 0.85);
});

test("s2hk and finished Traditional text", () => {
	for (const [src, py] of T.hk) {
		const js = convert(src, "hk");
		if (js !== py) {
			const d = diffsOf(py, js);
			assert.ok(d && d.every((x) => KNOWN.has(x) || x === "裏>裡" || x === "裡>裏"), `${src}\n py ${py}\n js ${js}`);
		}
	}
	for (const [src, py] of T.hant_tw) {
		const js = convert(src);
		assert.ok(js === py || diffsOf(py, js)?.every((x) => KNOWN.has(x)), `${src} ${py} ${js}`);
	}
});

test("fix_locative_li repairs 里 after the listed nouns only", () => {
	for (const [src, out] of T.locative) assert.equal(fix_locative_li(src), out);
	assert.equal(fix_locative_li("教會里", "裏"), "教會裏");
	assert.equal(convert("我们在教会里面，头发发生了干净的事"), "我們在教會裡面，頭髮發生了乾淨的事");
	assert.equal(convert("软件和信息"), "軟件和信息");                   // wording untouched: NOT s2twp
	assert.throws(() => convert("x", "twp"));
});

// ---- constants shared with the Python ----------------------------------------------------
test("character classes and limits are the Python's", () => {
	const C = P.constants;
	assert.deepEqual(fa.AVOID, C.fa_avoid);
	assert.equal(fa.BREAK_AFTER, C.fa_break_after);
	assert.equal(fa.RLM, C.fa_rlm);
	assert.equal(fa.MAX_CHARS, C.fa_max);
	assert.equal(fa.CHARS_PER_SEC, C.fa_cps);
	for (const k of ["BREAK_AFTER", "NO_LINE_START", "NO_LINE_END", "CHARS_PER_SEC"]) assert.equal(cjk[k], C.cjk[k], k);
	assert.equal(ZH_MAX, C.zh_max);
	assert.equal(SEP, C.sep);
});

test("fa.normalise, fa.split_text and zh_split", () => {
	for (const [t, out] of P.fa_normalise) assert.equal(fa.normalise(t), out);
	for (const [t, n, out] of P.fa_split) assert.deepEqual(fa.split_text(t, n), out, `${t} / ${n}`);
	// zh_split has no conversion in it, so it must be exact
	for (const [t, n, out] of P.zh_split) assert.deepEqual(zh_split(t, n), out, `${t} / ${n}`);
});

// ---- cues -------------------------------------------------------------------------------
test("build_cues: identical cues for every language/span/width combination", () => {
	for (const c of P.cue_cases) {
		const kw = c.kw;
		const got = build_cues(structuredClone(P.sentences), P.translations, c.langs, c.span, kw.variant ?? "tw",
			kw.zh_max ?? ZH_MAX, kw.fa_max ?? fa.MAX_CHARS, kw.linger ?? 0.0);
		assert.ok(got.length > 30, c.name);
		assert.deepEqual(got, c.cues, c.name);
	}
});

test("build_cues rejects bad langs and keeps one language only when asked", () => {
	assert.throws(() => build_cues(P.sentences, P.translations, []), /non-empty subset/);
	assert.throws(() => build_cues(P.sentences, P.translations, ["en"]), /non-empty subset/);
	const zhOnly = build_cues(P.sentences, P.translations, ["zh"]);
	assert.ok(zhOnly.length && zhOnly.every((c) => "zh" in c && !("fa" in c)));
});

// ---- ass --------------------------------------------------------------------------------
test("ass(): the same file as Python for every style, offset and size", () => {
	const cues = (n) => (n === "odd" ? P.odd_cues : P.cue_cases[0].cues);
	assert.ok(P.ass_cases.length > 20);
	for (const c of P.ass_cases) {
		const got = c.layout
			? ass(cues(c.cues), c.t0, c.layout, c.zh_size, c.fa_size, c.bottom)
			: ass(cues(c.cues), c.t0, undefined, undefined, undefined, undefined, c.style);
		assert.equal(got, c.out, JSON.stringify([c.cues, c.style, c.t0, c.layout]));
	}
});

test("validate_style: the same errors as Python", () => {
	for (const c of P.style_errors) {
		if (c.error === null) assert.doesNotThrow(() => validate_style(c.style));
		else assert.throws(() => validate_style(c.style), { message: c.error }, JSON.stringify(c.style));
	}
	assert.ok(P.style_errors.filter((c) => c.error).length >= 10);
});

test("ts and esc", () => {
	for (const [t, out] of P.ts_cases) assert.equal(ts(t), out, String(t));
	for (const [s, out] of P.esc_cases) assert.equal(esc(s), out);
});

// ---- qa ---------------------------------------------------------------------------------
test("text_checks: the same issues and warnings as Python", () => {
	const by = { pipeline: P.cue_cases[0].cues, synthetic: P.qa_cues, odd: P.odd_cues };
	for (const c of P.qa_cases) {
		const got = text_checks(by[c.cues], c.zh_max, c.fa_max);
		assert.deepEqual(got, { issues: c.issues, warn: c.warn }, `${c.cues} ${c.zh_max}`);
	}
	const syn = P.qa_cases.find((c) => c.cues === "synthetic");
	assert.ok(syn.issues.length >= 5 && syn.warn.length >= 3);
});

// ---- number helpers -----------------------------------------------------------------------
test("Python-style rounding and formatting", () => {
	assert.equal(pyFixed(22.5, 0), "22");
	assert.equal(pyFixed(23.5, 0), "24");
	assert.equal(pyFixed(0.25, 1), "0.2");
	assert.equal(pyFixed(0.75, 1), "0.8");
	assert.equal(pyFixed(2.675, 2), "2.67");           // not an exact tie in binary
	assert.equal(pyRoundInt(2.5), 2);
	assert.equal(pyRoundInt(3.5), 4);
	assert.equal(pyRoundInt(2.4), 2);
	assert.equal(pyRound(0.0625, 3), 0.062);
	assert.equal(pyRound(0.1875, 3), 0.188);
	assert.equal(pyRound(1.0005, 3), 1);               // 1.000499999... in binary
});
