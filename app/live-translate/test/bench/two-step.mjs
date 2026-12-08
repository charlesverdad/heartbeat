// Two-step correction for the bench: (1) the AI fixes the English only, (2) the corrected English is translated,
// by the AI (translateAi) or by Azure Translator (translateAzure). Compare with the one-call production prompt.
import { CHURCH_RULES, LANG_RULES, LANG_NAMES, PREV_COUNT, glossaryText, countWordsSafe } from './two-step-util.mjs';

export function fixEnglishMessages({ en, prev = [], names = [], notes = '' }) {
	const system = [
		'You correct live captions for Heartbeat Church, Sydney. Speech recognition gives you English from a live room: a preacher or someone praying, often speaking English as a second language, sometimes over music or other voices. It mishears words, especially names.',
		'For the NEW text only (PREVIOUS is what was already shown; never repeat it), write what the speaker most likely said. Fix clear mishearings using PREVIOUS, the notes and the names list. Keep the speaker\'s words and plain style where they are fine. Never add ideas. Replace a word only with one that SOUNDS like what was heard (a misheard name → the listed name it sounds like is fine; "Star Wars" → "the cross" is not). If a phrase makes no sense and no sound-alike fits, leave it out rather than guessing; a wrong caption that reads naturally is worse than a gap.',
		'Names of people are never turned into ordinary words: when a name from the notes sounds like a word (e.g. a name that sounds like "Christian"), and the sentence is about that person, it is the name. But an ordinary word that is used as that word (e.g. "a Christian" meaning a believer) stays the word.',
		'Punctuation: a question mark only for a real question. Text that stops mid-sentence ends without a full stop.',
		'If NOTHING in NEW is something a speaker plausibly said here (song lyrics, noise, random words such as "Star Wars" in a prayer), reply {"drop": true}. If any part is real, never drop: keep it and leave out only the nonsense.',
		'Split into caption parts at sentence ends, about 12 to 25 words each.',
		'Reply with JSON only: {"parts": ["...", "..."]} or {"drop": true}',
	].join('\n');
	const ctx = [notes && `Notes from the operator: ${notes}`, names.length && `Names and words that may come up: ${names.slice(0, 120).join(', ')}.`].filter(Boolean).join('\n');
	return [
		{ role: 'system', content: system },
		{ role: 'user', content: `${ctx}\nPREVIOUS: ${prev.slice(-PREV_COUNT).join(' ') || '(start)'}\nNEW: ${en}` },
	];
}

export function translateMessages({ parts, prev = [], lang = 'vi', glossary = {}, notes = '' }) {
	const system = [
		`You translate live church captions from English into ${LANG_NAMES[lang]}. The English is already corrected: translate it faithfully and naturally, one translation per caption part, in order. Do not change, add or drop meaning; keep names of people as they are. PREVIOUS is earlier captions, for context only (who "he"/"she" is, prayer or preaching).`,
		CHURCH_RULES,
		LANG_RULES[lang],
		glossaryText(lang, glossary[lang]),
		'Punctuation follows the English.',
		`Reply with JSON only: {"parts": ["...", "..."]} with exactly ${parts.length} item(s).`,
	].join('\n');
	const user = `${notes ? `Notes from the operator: ${notes}\n` : ''}PREVIOUS: ${prev.slice(-PREV_COUNT).join(' ') || '(start)'}\nPARTS: ${JSON.stringify(parts)}`;
	return [
		{ role: 'system', content: system },
		{ role: 'user', content: user },
	];
}

function parseList(content) {
	try {
		const o = JSON.parse(content);
		if (o?.drop === true) return { drop: true };
		if (Array.isArray(o?.parts) && o.parts.length && o.parts.every((p) => typeof p === 'string' && p.trim())) return { parts: o.parts.map((p) => p.trim()) };
	} catch {}
	return null;
}

async function fixStep(ctx, call) {
	const r = await call(fixEnglishMessages(ctx));
	const p = parseList(r.content);
	if (p?.drop) return { drop: countWordsSafe(ctx.en) <= 15 ? true : null, ms: r.ms };
	if (!p) return { parts: null, ms: r.ms };
	const en = p.parts.join(' ');
	if (en.length > ctx.en.length * 1.6 + 40 || en.length < ctx.en.length * 0.4) return { parts: null, ms: r.ms };
	return { parts: p.parts, ms: r.ms };
}

const result = (parts, vi) => ({ en: parts.join(' '), tr: { vi: vi.join(' ') }, parts: parts.map((en, i) => ({ en, tr: { vi: vi[i] } })) });
const DROPPED = { drop: true, en: '', tr: { vi: '' }, parts: [] };

/** AI fixes the English, AI translates it (two calls). */
export function twoStepAi({ glossary }) {
	return async (ctx, call) => {
		const f = await fixStep(ctx, call);
		if (f.drop) return { parsed: DROPPED, ms: f.ms };
		if (!f.parts) return { parsed: null, ms: f.ms };
		const r = await call(translateMessages({ parts: f.parts, prev: ctx.prev, glossary, notes: ctx.notes }));
		const t = parseList(r.content);
		const ok = t?.parts?.length === f.parts.length;
		return { parsed: ok ? result(f.parts, t.parts) : null, ms: f.ms + r.ms, fixMs: f.ms };
	};
}

/** AI fixes the English, Azure Translator translates it. Needs TRANSLATOR_KEY and TRANSLATOR_REGION. */
export function twoStepAzure() {
	return async (ctx, call) => {
		const f = await fixStep(ctx, call);
		if (f.drop) return { parsed: DROPPED, ms: f.ms };
		if (!f.parts) return { parsed: null, ms: f.ms };
		const t0 = performance.now();
		const res = await fetch('https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&from=en&to=vi', {
			method: 'POST',
			headers: { 'Ocp-Apim-Subscription-Key': process.env.TRANSLATOR_KEY, 'Ocp-Apim-Subscription-Region': process.env.TRANSLATOR_REGION, 'Content-Type': 'application/json' },
			body: JSON.stringify(f.parts.map((Text) => ({ Text }))),
		});
		if (!res.ok) throw new Error(`Translator ${res.status}: ${(await res.text()).slice(0, 200)}`);
		const j = await res.json();
		return { parsed: result(f.parts, j.map((x) => x.translations[0].text)), ms: f.ms + Math.round(performance.now() - t0) };
	};
}
