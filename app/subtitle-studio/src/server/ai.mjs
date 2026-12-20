// The AI-call logic of the subtitle pipeline (a port of youtube/zh_subs/provider.py's prompt logic, not its HTTP
// providers), as pure async functions. Each takes `complete(system, user, {kind, max_tokens})`, an async function
// returning the model's text; the Worker supplies one that goes through src/llm.mjs. No I/O happens here.
import * as B from './briefs.gen.mjs';
import { COMMON, FUNCTION_WORDS } from '../../public/video/commonwords.js';

/** What provider.py's WorkerProvider sends per call: min(max_tokens, 16000), and the call kinds of llm.mjs KINDS. */
export const MAX_TOKENS = 16000;
export const KIND_TRANSLATE = 'translate';
export const KIND_RESOLVE = 'resolve';
export const KIND_NAMES = 'names';

/** Lines missing after the first answer are asked for one by one when there are at most this many. */
export const ALONE_MAX = 10;
export const ONE_LINE = 'Translate this one sentence. It is short, but it still needs a translation: an interjection or a '
	+ 'tag question such as "Right?", "Amen." or "Isn\'t it?" is translated too. Reply with the same JSON '
	+ 'object, with exactly this one item in translations.';

export const RESOLVE_CHUNK = 250; // speech lines asked about per call
export const RESOLVE_CONTEXT = 6; // lines either side, shown as context only
// The AI check decides (decided by Charles 2026-12-13): whatever the model says, these rules are enforced.
export const FIX_CONFIDENCE = ['high'];
export const FIX_MAX_CHANGED_WORDS = 6;
export const ASK_NEEDS_MEANING_CHANGE = true;
export const MAX_OPTIONS = 3;

/** {brief, glossary} texts for 'zh' or 'fa', verbatim from the skill's files (via briefs.gen.mjs). */
export function loadBrief(lang) {
	if (lang === 'zh') return { brief: B.BRIEF_ZH, glossary: B.GLOSSARY_ZH };
	if (lang === 'fa') return { brief: B.BRIEF_FA, glossary: B.GLOSSARY_FA };
	throw new Error(`no brief for language ${JSON.stringify(lang)}; use zh or fa`);
}

const runtime = (lang) => `

---
# How this request differs from the brief above

There is no file system here. Ignore every instruction above about reading or
writing files. The user message is one JSON batch: \`context_before\` (and maybe
\`context_after\`) are untranslated neighbours for continuity only, and
\`sentences\` is a list of {"id", "start", "end", "en"}. Each \`id\` is a string:
copy it exactly. Reply with ONLY this JSON, no prose and no code fence:

{"translations": [{"id": "<id>", "en_head": "<first 3 words of that sentence's en>", "${lang}": "<translation>"}]}

One entry per sentence you were given, same ids. Never merge, split, drop or
invent ids. \`en_head\` is the first three words of the \`en\` you translated for
that id, copied exactly: it is checked, and an entry whose words belong to a
different sentence is thrown away.`;

const RESOLVER_RUNTIME = `

---
# How this request differs from the brief above

There is no file system here. The user message is the transcript (\`asr_review.md\`
style) with ids that are strings like \`s0042\`. Reply with ONLY the JSON object
described under Output, no prose and no code fence; \`id\` is the string id exactly
as given. Give a \`decision\` for every line marked \`**\`, and list any other line
only if you fix or doubt it.`;

const resolverPart = (i, n) => `

This is part ${i} of ${n} of the sermon. Lines under "Context only" are there so you can read
across the cut: do not list fixes for them.`;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** Strict JSON object, tolerating only a wrapping code fence. Throws on anything else. */
export function jsonObject(text) {
	const t = String(text ?? '').trim();
	const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
	const obj = JSON.parse(m ? m[1] : t);
	if (!isObj(obj)) throw new Error('not a JSON object');
	return obj;
}
const tryJson = (text) => { try { return jsonObject(text); } catch { return null; } };

const words = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];

/** Does the echoed en_head start the sentence it is filed under? (catches a reply shifted by a line.) */
export function headMatches(en, head) {
	const h = words(typeof head === 'string' ? head : ''), e = words(en);
	if (!e.length) return true;
	return h.length >= 1 && h.length <= 5 && h.every((w, i) => e[i] === w);
}

/**
 * Translate one batch ({context_before?, context_after?, sentences: [{sid|id, start, end, en}]}).
 * Returns {translations: {sid: text}, missing: [sid]}; a hole is reported, never filled. Errors thrown by
 * `complete` propagate (as in Python, only bad JSON counts as an attempt).
 */
export async function translateBatch(complete, lang, batch, brief, glossary, { maxRetries = 2 } = {}) {
	if (typeof glossary !== 'string') glossary = JSON.stringify(glossary, null, 1);
	const system = brief + '\n\n## Glossary (glossary JSON, verbatim)\n\n' + glossary + runtime(lang);
	const items = batch.sentences.map((s) => ({ id: s.sid ?? s.id, start: s.start, end: s.end, en: s.en }));
	const ask = new Map(items.map((s) => [s.id, s.en]));
	const got = new Map();

	const attempt = async (todo, note) => {
		const payload = {};
		for (const [k, v] of Object.entries(batch)) if (k.startsWith('context_')) payload[k] = v;
		if (note) payload.instruction = note;
		payload.sentences = todo;
		const obj = tryJson(await complete(system, JSON.stringify(payload), { kind: KIND_TRANSLATE, max_tokens: MAX_TOKENS }));
		if (!obj) return; // bad JSON: counts as an attempt, nothing kept
		const list = Array.isArray(obj.translations) ? obj.translations : [];
		for (const t of list) {
			if (!isObj(t)) continue;
			const sid = t.id, text = t[lang];
			if (ask.has(sid) && !got.has(sid) && typeof text === 'string' && text.trim() && headMatches(ask.get(sid), t.en_head)) {
				got.set(sid, text.trim());
			}
		}
	};

	await attempt(items);
	for (let r = 0; r < maxRetries; r++) {
		const todo = items.filter((s) => !got.has(s.id));
		if (!todo.length) break;
		if (todo.length > ALONE_MAX) { await attempt(todo); continue; } // a lost part: ask again as a part
		for (const s of todo) await attempt([s], ONE_LINE); // a few skipped lines: each alone, told plainly
	}
	return { translations: Object.fromEntries(got), missing: items.filter((s) => !got.has(s.id)).map((s) => s.id) };
}

// ---------------------------------------------------------------- names pass (provider.py names())

export const NAMES_MAX_ROWS = 2000;
// Verbatim from provider.py NAMES_SYSTEM (test/names.test.mjs checks the two are the same).
export const NAMES_SYSTEM = `You read the whole transcript of a church service, produced by speech recognition, and list
the NAMES in it that the recogniser got wrong. Names are the commonest and costliest error: people (first
names, full names), places, the church, ministries, Bible people and places, and any unusual proper word.

For every name that is spoken in this service, give its right spelling and EVERY way the transcript
misheard it (each variant exactly as it appears in the lines: "Zorbow", "Zor Bo", "Zorbow's" ...). Use the
whole transcript: a name introduced or spelled out in one place tells you what a garbled copy elsewhere was.
A sound-alike of a known name or of a name in "This service" is a mishearing. Keep the spelling of the
known names and "This service" EXACTLY as written there, case included. Do not list a name the recogniser
spelled right everywhere. Do not list ordinary words used as words.

\`always\` is true ONLY when the heard form can be nothing else in this sermon, so it may be replaced on
every line without looking (a made-up sound-alike such as "Harpik" for "Heartbeat"). It is false when the
heard form might be a real, different word or person ("Justin" might really be Justin), or it depends on
the sentence. When unsure, false. Decide per variant, not per name: put the invented, unlikely spellings
("Zorbow", "Zor Bo", "Zorbooo") in one entry with always true, and the variants that could be a real different
word or person in a second entry for the same name with always false.

Reply with ONLY this JSON, no prose and no code fence:
{"names": [{"right": "<right spelling>", "heard": ["<variant>", "..."], "always": true, "why": "<short>"}]}
If nothing needs fixing: {"names": []}. The user message is the transcript, one line per row: \`<id> <text>\`.`;

export const RESOLVER_NAMES = `

## Names in this sermon (from the whole transcript)

These names were found by reading the whole sermon. Fix every variant of them on ANY line, marked \`**\` or
not, and list that line. A name-only fix is applied even when it touches many words. "(only where the
sentence fits)" means the heard form is sometimes a real different word: decide by the sentence.

`;

/** The "## This service" text for the prompts (empty when the person told us nothing). */
export function serviceBlock(title, notes) {
	const bits = [];
	if (title && String(title).trim()) bits.push(`Video title (typed by the person, so its names are right): ${String(title).trim().slice(0, 300)}`);
	if (notes && String(notes).trim()) bits.push('Notes from the person (names are spelled right here): ' + String(notes).trim().slice(0, 1000));
	return bits.join('\n');
}

/** The list of names handed to each resolver part. */
export function namesBlock(names) {
	return (names || []).map((n) => `- ${n.right}: heard as ` + n.heard.map((h) => `"${h}"`).join(', ') + (n.always ? '' : ' (only where the sentence fits)')).join('\n');
}

/** A heard form that is already spelled right: a known name (asr_vocab / word list) or in the title / notes. */
function spelledRight(h, vocab, service) {
	if ((vocab || []).includes(h)) return true;
	return !!service && new RegExp('(?<![\\p{L}\\p{N}_])' + h.split(/[\s-]+/).map(escapeRe).join('[\\s-]+') + '(?![\\p{L}\\p{N}_])', 'u').test(service);
}

function cleanNames(obj, vocab, service) {
	const out = [];
	for (const n of Array.isArray(obj.names) ? obj.names : []) {
		if (!isObj(n) || typeof n.right !== 'string' || !n.right.trim()) continue;
		const right = n.right.trim().slice(0, 60);
		const heard = uniq((Array.isArray(n.heard) ? n.heard : []).filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim().replace(/['’]s$/, '').slice(0, 60)).filter((h) => h && h !== right && !spelledRight(h, vocab, service))); // a possessive form is its stem plus the possessive; a form already spelled right is not a mishearing
		if (heard.length) out.push({ right, heard, always: n.always === true, why: String(n.why ?? '').slice(0, 200) });
	}
	return out;
}

/**
 * One call over the WHOLE transcript -> [{right, heard: [...], always, why}] (possibly empty). `lines` are
 * {sid, text} for every speech line; `service` is serviceBlock(); `vocab` the known names. An error thrown by
 * `complete` propagates (the caller skips the pass); an unusable reply yields [].
 */
export async function names(complete, lines, vocab, service) {
	let system = NAMES_SYSTEM;
	if (vocab && vocab.length) system += '\n\n## Known names (asr_vocab.txt)\n\n' + vocab.join('\n');
	if (service) system += '\n\n## This service\n\n' + service;
	const user = lines.slice(0, NAMES_MAX_ROWS).map((ln) => `${ln.sid} ${ln.text}`).join('\n');
	const obj = tryJson(await complete(system, user, { kind: KIND_NAMES, max_tokens: MAX_TOKENS }));
	return obj ? cleanNames(obj, vocab, service) : [];
}

function escapeRe(w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** An ordinary English word (never replaced by `always`): the same list the word-list check uses. */
const isCommonWord = (h) => { const w = h.toLowerCase().replace(/’/g, "'"); return COMMON.has(w) || FUNCTION_WORDS.has(w); };

/**
 * Replace every `always` heard form in `text` with its right spelling: whole words only (a possessive 's is
 * kept), multi-word forms allowed ("Zor Bo"), the form exactly as given or in ALL CAPS ("ZORBOW" -> "ZORBO").
 * Longest forms first across all names. A single-word form that is an ordinary English word is never
 * replaced, nor one that is itself the right spelling of a name. A plural without apostrophe ("Zorbows")
 * whose stem is also a heard form keeps its s ("Zorbos"). Mirrors provider.py apply_names().
 */
export function applyNames(text, names) {
	const rights = new Set((names || []).map((n) => n.right.toLowerCase()));
	const pairs = [];
	for (const n of names || []) {
		if (!n.always) continue;
		for (const heard of n.heard) {
			const h = heard.trim();
			const words = h.split(/[\s-]+/).filter(Boolean);
			if (h.length < 3 || !words.length || rights.has(h.toLowerCase()) || (words.length === 1 && isCommonWord(h))) continue;
			const plural = h.endsWith('s') && !n.right.endsWith('s') && n.heard.includes(h.slice(0, -1));
			pairs.push({ h, words, right: plural ? n.right + 's' : n.right });
		}
	}
	pairs.sort((a, b) => b.h.length - a.h.length);
	for (const { h, words, right } of pairs) {
		const esc = words.map(escapeRe);
		const form = (ws) => ws.join('[\\s-]+');
		const rx = new RegExp('(?<![\\p{L}\\p{N}_])(?:' + form(esc) + '|' + form(words.map((w) => escapeRe(w.toUpperCase()))) + ')(?![\\p{L}\\p{N}_])', 'gu');
		text = text.replace(rx, (got) => (got.length > 1 && got === got.toUpperCase() && got !== got.toLowerCase() && right !== right.toUpperCase() ? right.toUpperCase() : right));
	}
	return text;
}

/**
 * Fold the deterministic `always` replacements into the resolver's answer `res` (in place, returned).
 * - a line the resolver fixed keeps its fix with the replacements applied (options too); when that makes it
 *   the line as heard, the entry is dropped (a fix equal to its line would be refused by the Worker);
 * - a line the resolver asked about stays an ask (the unrelated doubt is not lost): suggest and options get the
 *   replacements, and the first option is the line as heard with only the name fixed;
 * - a line it only noted, or did not list, gets the plain name fix (decision fix, shown under "Fixed by AI").
 */
export function mergeNameFixes(res, lines, names) {
	const apply = (t) => (typeof t === 'string' ? applyNames(t, names) : t);
	for (const ln of lines) {
		const neu = applyNames(ln.text, names);
		const cur = res[ln.sid];
		if (cur && cur.decision === 'fix' && cur.suggest) {
			const sug = apply(cur.suggest);
			if (sug.trim() === ln.text.trim()) delete res[ln.sid];
			else { cur.suggest = sug; if (Array.isArray(cur.options)) cur.options = uniq(cur.options.map(apply)).filter((o) => o.trim() !== ln.text.trim()); }
		} else if (cur && cur.decision === 'ask') {
			const sug = apply(cur.suggest);
			cur.suggest = sug && sug.trim() !== ln.text.trim() ? sug : null;
			const opts = uniq([...(neu !== ln.text ? [neu] : []), ...(Array.isArray(cur.options) ? cur.options.map(apply) : []), ...(cur.suggest ? [cur.suggest] : [])]);
			cur.options = opts.slice(0, MAX_OPTIONS);
		} else if (neu !== ln.text) {
			const why = 'a name heard wrong (names pass)';
			res[ln.sid] = { suggest: neu, why, reason: why, confidence: 'high', options: [], decision: 'fix', meaning_changes: false };
		}
	}
	return res;
}

// ---------------------------------------------------------------- ASR resolver

export function mmss(t) {
	t = Math.trunc(Number(t) || 0);
	const p = (n) => String(n).padStart(2, '0');
	return t >= 3600 ? `${Math.floor(t / 3600)}:${p(Math.floor(t / 60) % 60)}:${p(t % 60)}` : `${Math.floor(t / 60)}:${p(t % 60)}`;
}

function resolverRows(lines) {
	const rows = [];
	for (const ln of lines) {
		const toks = String(ln.text).split(/\s+/).filter(Boolean);
		const low = ln.low || [];
		for (const [k] of low) if (k < toks.length) toks[k] = `{?${toks[k]}?}`;
		const alts = ln.alts || {};
		rows.push(`${ln.sid} [${mmss(ln.start)}] ` + (low.length || Object.keys(alts).length ? '** ' : '') + toks.join(' '));
		const norm = (x) => x.toLowerCase().replace(/^[ .,]+|[ .,]+$/g, '');
		for (const [name, t] of Object.entries(alts)) {
			if (t && norm(t) !== norm(ln.text)) rows.push(`    alt ${name}: ${t}`);
		}
	}
	return rows;
}

/**
 * How many words a rewrite touches (the larger side of every changed span), as Python's
 * difflib.SequenceMatcher(autojunk=False) counts them: recursive longest-matching-block, not a true LCS.
 */
export function changedWords(a, b) {
	return diffSpans(a.split(/\s+/).filter(Boolean), b.split(/\s+/).filter(Boolean)).reduce((t, [i1, i2, j1, j2]) => t + Math.max(i2 - i1, j2 - j1), 0);
}

/** The changed spans [i1, i2, j1, j2] between word lists x and y (the gaps between difflib's matching blocks). */
function diffSpans(x, y) {
	const b2j = new Map();
	y.forEach((w, j) => { if (!b2j.has(w)) b2j.set(w, []); b2j.get(w).push(j); });
	const longest = (alo, ahi, blo, bhi) => {
		let besti = alo, bestj = blo, bestsize = 0, j2len = new Map();
		for (let i = alo; i < ahi; i++) {
			const next = new Map();
			for (const j of b2j.get(x[i]) || []) {
				if (j < blo) continue;
				if (j >= bhi) break;
				const k = (j2len.get(j - 1) || 0) + 1;
				next.set(j, k);
				if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
			}
			j2len = next;
		}
		return [besti, bestj, bestsize];
	};
	const blocks = [], queue = [[0, x.length, 0, y.length]];
	while (queue.length) {
		const [alo, ahi, blo, bhi] = queue.pop();
		const [i, j, k] = longest(alo, ahi, blo, bhi);
		if (!k) continue;
		blocks.push([i, j, k]);
		if (alo < i && blo < j) queue.push([alo, i, blo, j]);
		if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
	}
	blocks.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
	blocks.push([x.length, y.length, 0]);
	let i = 0, j = 0;
	const spans = [];
	for (const [ai, bj, size] of blocks) {
		if (i < ai || j < bj) spans.push([i, ai, j, bj]);
		i = ai + size; j = bj + size;
	}
	return spans;
}

const nwords = (t) => String(t).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const stripPoss = (t) => t.replace(/['’]s\b/gi, '');
const hasRun = (big, small) => small.length > 0 && big.some((_, i) => small.every((w, k) => big[i + k] === w));

/**
 * True when every changed span of a -> b swaps old words for (the words of) ONE right spelling from `names`,
 * and the old words are (within one word of) a way that name was heard: such a fix is not held to
 * FIX_MAX_CHANGED_WORDS. A long deletion plus a name word is not name-only. Mirrors provider.py name_only_change().
 */
export function nameOnlyChange(a, b, names) {
	const list = (names || []).map((n) => ({ right: new Set(nwords(n.right ?? '')), heard: (n.heard || []).map(nwords).filter((w) => w.length) })).filter((n) => n.right.size);
	if (!list.length) return false;
	const x = a.split(/\s+/).filter(Boolean), y = b.split(/\s+/).filter(Boolean);
	let seen = false;
	for (const [i1, i2, j1, j2] of diffSpans(x, y)) {
		if (i1 === i2 || j1 === j2) return false; // a pure insert or delete is not a replacement
		const neu = y.slice(j1, j2).flatMap((t) => nwords(stripPoss(t)));
		const old = x.slice(i1, i2).flatMap((t) => nwords(stripPoss(t)));
		const ok = neu.length && list.some((n) => neu.every((w) => n.right.has(w) || (w.endsWith('s') && n.right.has(w.slice(0, -1))))
			&& n.heard.some((hw) => old.length <= hw.length + 1 && (hasRun(old, hw) || hasRun(hw, old)) && Math.abs(old.length - hw.length) <= 1));
		if (!ok) return false;
		seen = true;
	}
	return seen;
}

/** The runner's rule over the model's answer for one line -> 'keep' | 'fix' | 'ask' | 'note'. See provider.py decide(). */
export function decide(f, text, names) {
	const conf = String(f.confidence || 'low').toLowerCase();
	const d = String(f.decision || (FIX_CONFIDENCE.includes(conf) ? 'fix' : 'ask')).toLowerCase();
	const en = typeof f.en === 'string' ? f.en.trim() : '';
	const changed = !!en && en !== text.trim();
	const meaning = f.meaning_changes === true;
	if (d === 'keep' && !changed) return 'keep';
	if (d === 'fix' && changed && FIX_CONFIDENCE.includes(conf) && (changedWords(text, en) <= FIX_MAX_CHANGED_WORDS || nameOnlyChange(text, en, names))) return 'fix';
	if ((d === 'fix' || d === 'ask') && (meaning || !ASK_NEEDS_MEANING_CHANGE) && (!FIX_CONFIDENCE.includes(conf) || changed)) return 'ask';
	return changed || f.options ? 'note' : 'keep';
}

const uniq = (list) => [...new Set(list)];

/**
 * Ask the model to fix mishearings. `lines`: every speech line in order, {sid, start, text, low?: [[k, word, p]],
 * alts?: {decoder: text}}. The sermon goes in parts of RESOLVE_CHUNK lines, one call at a time. A part whose
 * call throws is skipped and reported through onPart(i, n, error); an error with `fatal: true` (a lost lease)
 * is rethrown and stops the stage. `checked`, a Set if given, gets the sid of every line in an answered part.
 *
 * Returns {sid: {suggest, why, reason, confidence, options, decision, meaning_changes}} where decision is
 * fix | ask | note (keep is left out). `reason` is `why` (<= 200 chars). Every `ask`, and every non-high
 * confidence item, carries `options`: 2-3 complete candidate lines (the suggestion first; the line as
 * heard is added when the model gave fewer than 2).
 */
export async function resolve(complete, lines, vocab, { onPart, checked, chunk = RESOLVE_CHUNK, context = RESOLVE_CONTEXT, names, service } = {}) {
	const starts = [];
	for (let i = 0; i < lines.length; i += chunk) starts.push(i);
	const out = {};
	let k = 0;
	for (const lo of starts) {
		k++;
		let got;
		try {
			got = await resolvePart(complete, lines, vocab, lo, Math.min(lo + chunk, lines.length), { k, n: starts.length, context, names, service });
		} catch (e) {
			if (e && e.fatal) throw e;
			if (onPart) onPart(k, starts.length, e);
			continue;
		}
		if (checked) for (const sid of got.checked) checked.add(sid);
		Object.assign(out, got.out);
		if (onPart) onPart(k, starts.length, null);
	}
	return out;
}

/**
 * One part of the AI check: asks about lines[lo, hi) with `context` lines either side shown as
 * context only. k of n numbers the part in the prompt. Returns {out, checked}; a failed call throws
 * (the server runs each part as its own step, so parts run side by side and retry on their own).
 */
export async function resolvePart(complete, lines, vocab, lo, hi, { k = 1, n = 1, context = RESOLVE_CONTEXT, names: nm, service } = {}) {
	const base = B.RESOLVER_BRIEF + (vocab && vocab.length ? '\n\n## Known names (asr_vocab.txt)\n\n' + vocab.join('\n') : '')
		+ (service ? '\n\n## This service\n\n' + service : '') + (nm && nm.length ? RESOLVER_NAMES + namesBlock(nm) : '') + RESOLVER_RUNTIME;
	const part = lines.slice(lo, hi);
	const bySid = new Map(part.map((ln) => [ln.sid, ln.text]));
	const before = lines.slice(Math.max(0, lo - context), lo), after = lines.slice(hi, hi + context);
	let user = resolverRows(part).join('\n');
	if (before.length) user = 'Context only (before):\n' + resolverRows(before).join('\n') + '\n\nLines to check:\n' + user;
	if (after.length) user += '\n\nContext only (after):\n' + resolverRows(after).join('\n');
	const system = base + (n > 1 ? resolverPart(k, n) : '');
	const obj = tryJson(await complete(system, user, { kind: KIND_RESOLVE, max_tokens: MAX_TOKENS })) || {};
	const out = {};
	for (const f of Array.isArray(obj.fixes) ? obj.fixes : []) {
		const sid = isObj(f) ? f.id : null;
		if (typeof sid !== 'string' || !bySid.has(sid)) continue;
		const text = bySid.get(sid);
		const d = decide(f, text, nm);
		if (d === 'keep') continue;
		let en = typeof f.en === 'string' ? f.en.trim() : '';
		let opts = (Array.isArray(f.options) ? f.options : []).filter((o) => typeof o === 'string' && o.trim()).map((o) => o.trim());
		if (en === text.trim()) en = '';
		if (!en && !opts.length) continue;
		const confidence = f.confidence ?? 'low';
		if (d === 'ask' || !FIX_CONFIDENCE.includes(String(confidence).toLowerCase())) {
			opts = uniq([...(en ? [en] : []), ...opts]);
			if (opts.length < 2 && !opts.includes(text.trim())) opts.push(text.trim());
		}
		const why = String(f.why ?? '').slice(0, 200);
		out[sid] = { suggest: en || null, why, reason: why, confidence, options: uniq(opts).slice(0, MAX_OPTIONS),
			decision: d, meaning_changes: f.meaning_changes === true };
	}
	return { out, checked: [...bySid.keys()] };
}

// ---------------------------------------------------------------- translation choices

const choicesRuntime = (lang) => `

---
# How this request differs from the brief above

There is no file system here, and no batch. A reviewer opened one subtitle line that was flagged "needs a look",
and asks you for 2 or 3 different complete ${lang} translations of it to pick from. The user message is one JSON
object: \`line\` is the English sentence, \`context_before\` and \`context_after\` are its untranslated neighbours (for
continuity only), \`current\` is the translation it has now (an empty string if it has none), and \`problem\` is
what was flagged (for example a QA warning, or "no translation"). Follow the brief and the glossary above.

Each option is a complete replacement for \`current\`, in the brief's style, and differs from the others in a way a
person can choose between (a different reading, a different term from the glossary, a different level of
literalness), not in punctuation alone. If \`problem\` names a fault in \`current\`, no option repeats that fault.
Never return \`current\` itself as an option. \`reason\` is one short line (under 20 words, in English) that says
what the options differ in, or what was wrong. Reply with ONLY this JSON, no prose and no code fence:

{"options": ["<translation 1>", "<translation 2>", "<translation 3>"], "reason": "<one line>"}`;

/**
 * Candidate translations for a line a person opened on the translation check (a QA flag, or no translation).
 * `ctx` = {prev, line, next, current, problem}. Returns {options: [<= 3 distinct non-empty strings, none equal to
 * `current`], reason}. One retry on unusable JSON; after that, {options: [], reason: ''} (the caller says so).
 */
export async function translationChoices(complete, lang, ctx, brief, glossary) {
	if (typeof glossary !== 'string') glossary = JSON.stringify(glossary, null, 1);
	const system = brief + '\n\n## Glossary (glossary JSON, verbatim)\n\n' + glossary + choicesRuntime(lang);
	const current = typeof ctx.current === 'string' ? ctx.current.trim() : '';
	const payload = { context_before: ctx.prev == null ? [] : [].concat(ctx.prev), line: ctx.line,
		context_after: ctx.next == null ? [] : [].concat(ctx.next), current: ctx.current ?? '', problem: ctx.problem ?? '' };
	const user = JSON.stringify(payload);
	for (let attempt = 0; attempt < 2; attempt++) {
		const obj = tryJson(await complete(system, user, { kind: KIND_TRANSLATE, max_tokens: MAX_TOKENS }));
		if (!obj) continue;
		const options = uniq((Array.isArray(obj.options) ? obj.options : [])
			.filter((o) => typeof o === 'string' && o.trim()).map((o) => o.trim()))
			.filter((o) => o !== current).slice(0, MAX_OPTIONS);
		if (!options.length) continue;
		return { options, reason: typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 200) : '' };
	}
	return { options: [], reason: '' };
}
