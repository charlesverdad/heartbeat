// The AI-call logic of the subtitle pipeline (a port of youtube/zh_subs/provider.py's prompt logic, not its HTTP
// providers), as pure async functions. Each takes `complete(system, user, {kind, max_tokens})`, an async function
// returning the model's text; the Worker supplies one that goes through src/llm.mjs. No I/O happens here.
import * as B from './briefs.gen.mjs';

/** What provider.py's WorkerProvider sends per call: min(max_tokens, 16000), and the call kinds of llm.mjs KINDS. */
export const MAX_TOKENS = 16000;
export const KIND_TRANSLATE = 'translate';
export const KIND_RESOLVE = 'resolve';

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
	const x = a.split(/\s+/).filter(Boolean), y = b.split(/\s+/).filter(Boolean);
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
	let i = 0, j = 0, total = 0;
	for (const [ai, bj, size] of blocks) {
		if (i < ai || j < bj) total += Math.max(ai - i, bj - j);
		i = ai + size; j = bj + size;
	}
	return total;
}

/** The runner's rule over the model's answer for one line -> 'keep' | 'fix' | 'ask' | 'note'. See provider.py decide(). */
export function decide(f, text) {
	const conf = String(f.confidence || 'low').toLowerCase();
	const d = String(f.decision || (FIX_CONFIDENCE.includes(conf) ? 'fix' : 'ask')).toLowerCase();
	const en = typeof f.en === 'string' ? f.en.trim() : '';
	const changed = !!en && en !== text.trim();
	const meaning = f.meaning_changes === true;
	if (d === 'keep' && !changed) return 'keep';
	if (d === 'fix' && changed && FIX_CONFIDENCE.includes(conf) && changedWords(text, en) <= FIX_MAX_CHANGED_WORDS) return 'fix';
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
export async function resolve(complete, lines, vocab, { onPart, checked, chunk = RESOLVE_CHUNK, context = RESOLVE_CONTEXT } = {}) {
	const starts = [];
	for (let i = 0; i < lines.length; i += chunk) starts.push(i);
	const out = {};
	let k = 0;
	for (const lo of starts) {
		k++;
		let got;
		try {
			got = await resolvePart(complete, lines, vocab, lo, Math.min(lo + chunk, lines.length), { k, n: starts.length, context });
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
export async function resolvePart(complete, lines, vocab, lo, hi, { k = 1, n = 1, context = RESOLVE_CONTEXT } = {}) {
	const base = B.RESOLVER_BRIEF + (vocab && vocab.length ? '\n\n## Known names (asr_vocab.txt)\n\n' + vocab.join('\n') : '') + RESOLVER_RUNTIME;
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
		const d = decide(f, text);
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
