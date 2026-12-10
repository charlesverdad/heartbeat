// LLM correction pass for one settled sentence: fix ASR mishearings of an ESL preacher using the
// sentences before it, then translate. Pure helpers here; the fetch is in correctSentence().

export const LANG_NAMES = { vi: 'Vietnamese', fa: 'Persian (Farsi)', 'zh-Hant': 'Traditional Chinese' };

// Heartbeat's translation rules, shared with the offline subtitle pipelines (youtube/zh_subs/TRANSLATION_BRIEF*.md,
// ASR_RESOLVER_BRIEF.md and the glossaries). Keep them in step.
export const CHURCH_RULES = [
	'Heartbeat\'s rules for every language:',
	'- "Pastor" is a title only Pastor Josh holds. Anyone else who leads is a shepherd (a lay leader): never call them pastor in any language, and never promote anyone.',
	'- The glossary is binding: use its renderings for Bible books, Bible names, theology and church words, the same every week.',
	'- Quoted or closely paraphrased Scripture uses the wording of that language\'s Bible (named below), not a fresh translation. If unsure of the exact wording, give a faithful plain rendering; never invent scripture-sounding text, references or theology.',
	'- In the translation, drop verbal filler ("um", "you know") and stumbles; keep deliberate repetition, and keep rhetorical questions as questions. Warm, spoken register: a pastor talking to his congregation.',
].join('\n');
export const LANG_RULES = {
	vi: [
		'Vietnamese, for a Vietnamese Protestant congregation:',
		'- God, Jesus and the Holy Spirit: "Đức Chúa Trời", "Chúa Giê-xu", "Đức Thánh Linh"; the pronoun is "Ngài". "Ngài" is ONLY ever for God: a person is "cô"/"chị"/"bà"/"em" (a woman) or "anh"/"ông"/"em" (a man), by context.',
		'- In prayer, the one praying calls God "Cha" or "Chúa" and says "chúng con"/"con". Speaking to the congregation, the preacher says "anh chị em" and "chúng ta".',
		'- "Lord God" is "Lạy Chúa" / "Đức Chúa Trời" (not "Trời ơi", which is an exclamation). "Yes, Lord" is "Vâng, lạy Chúa".',
		'- "Christ" is "Đấng Christ"; "Jesus Christ" is "Chúa Giê-xu Christ" (never "Cơ Đốc" for Christ himself). "Cơ Đốc nhân"/"người Cơ Đốc" is a believer.',
		'- Scripture follows Bản Truyền Thống Hiệu Đính 2010.',
	].join('\n'),
	fa: [
		'Persian, for Iranian Christians:',
		'- Iranian Persian in the standard written register (می‌خواهم, not میخوام), spoken in tone. Not Dari or Tajik, never Arabic.',
		'- Christian vocabulary, never Islamic: God is خدا, the LORD is خداوند, Jesus is عیسی / عیسی مسیح. Never الله, حضرت عیسی, عیسی (ع), پیامبر for Jesus, روح‌الله, نماز (prayer is دعا) or مسجد.',
		'- Scripture follows the New Millennium Version (ترجمهٔ هزارهٔ نو).',
		'- People\'s names in Persian script, not Latin letters. Persian ی and ک (never Arabic ي ك), the zero-width non-joiner where standard spelling has it (می‌کنم), Persian punctuation ، ؛ ؟ « », Persian digits in verse references.',
	].join('\n'),
	'zh-Hant': [
		'Chinese, written in Traditional characters:',
		'- Neutral Chinese vocabulary, not Taiwan- or Hong Kong-specific words. The glossary is in Simplified: write its terms in Traditional characters.',
		'- God is 神/上帝, Jesus is 耶穌. Their pronoun is ALWAYS 祂, also when the English just says "he"/"him" (never 他 for God or Jesus; 他/她 are for people). Scripture follows 和合本 (CUV).',
		'- Full-width punctuation (，。！？：), no spaces between characters, no quotation marks the speaker did not use.',
	].join('\n'),
};

/** Worth an LLM call? Only real speech: at least 3 words of English. */
export function worthCorrecting(en) {
	return typeof en === 'string' && en.trim().split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= 3;
}

/** The longest line the model may drop as unrecoverable. */
export const MAX_DROP_WORDS = 15;
const countWords = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

/** How many earlier sentences the model sees as context. */
export const PREV_COUNT = 4;

// Prompt "v3", chosen on the 2026-12-08 replay bench (test/bench): context, operator notes, names kept as names,
// fixes only by sound-alike, and an honest "drop" for audio it cannot make sense of.
/** The glossary for one language as compact prompt lines ("English = rendering"). */
export function glossaryText(lang, g) {
	if (!g) return '';
	const section = (title, o) => (o && Object.keys(o).length ? `${title}: ${Object.entries(o).map(([k, v]) => `${k} = ${v}`).join('; ')}` : '');
	return [
		`Glossary (${LANG_NAMES[lang]}):`,
		section('Bible books', g.bible_books),
		section('Names', g.names),
		section('Theology', g.theology),
		section('Church', g.church),
		section('Take care', g._ambiguous),
		section('Never use', g._avoid),
	]
		.filter(Boolean)
		.join('\n');
}

export function buildMessages({ en, prev = [], targets = ['vi'], passage = '', names = [], notes = '', glossary = {}, carry = false }) {
	const langs = targets.filter((t) => LANG_NAMES[t]);
	const system = [
		'You produce live captions for Heartbeat Church, Sydney. Speech recognition gives you English from a live room: a preacher or someone praying, often speaking English as a second language, sometimes over music or other voices. It mishears words, especially names.',
		'For the NEW text only (PREVIOUS is what was already shown; never repeat or translate it again):',
		'1. "en": what the speaker most likely said. Fix clear mishearings using PREVIOUS, the notes and the names list (e.g. a word that sounds like a name from the notes or the list, in a sentence about a person, is that name). Keep the speaker\'s words and plain style where they are fine. Never add ideas. Replace a word only with one that SOUNDS like what was heard (a misheard name → the listed name it sounds like is fine; "Star Wars" → "the cross" is not, because they do not sound alike). If a phrase makes no sense and no sound-alike fits, leave that phrase out of "en" and the translation rather than guessing a meaning; a wrong caption that reads naturally is worse than a gap.',
		`2. ${langs.map((l) => `"${l}": natural ${LANG_NAMES[l]}`).join('; ')}, translating your "en".`,
		CHURCH_RULES,
		...langs.map((l) => LANG_RULES[l]),
		...langs.map((l) => glossaryText(l, glossary[l])),
		'Names of people are never translated or turned into ordinary words: when a name from the notes sounds like a word (e.g. a name that sounds like "Christian"), and the sentence is about that person, it is the name.',
		'Punctuation follows the English: a question mark only for a real question. Text that stops mid-sentence ends without a full stop and reads as the start of a sentence.',
		'If NOTHING in NEW is something a speaker plausibly said here (song lyrics, noise, random words such as "Star Wars" in a prayer), reply {"drop": true} so nothing is shown. If any part of NEW is real, never drop: keep the real part and leave out only the nonsense phrase. A short prayer line like "Yes, Lord" is real.',
		'Split the result into caption parts at sentence ends, about 12 to 25 words each.',
		`Reply with JSON only: {"parts": [{"en": "...", ${langs.map((l) => `"${l}": "..."`).join(', ')}}]} or {"drop": true}`,
	].join('\n');
	const ctx = [
		notes && `Notes from the operator: ${notes}`,
		passage && `Passage: ${passage}.`,
		names.length && `Names and words that may come up: ${names.slice(0, 120).join(', ')}.`,
	]
		.filter(Boolean)
		.join('\n');
	const user = `${ctx}\nPREVIOUS: ${prev.slice(-PREV_COUNT).join(' ') || '(start)'}\nNEW: ${en}`;
	return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], langs };
}

/**
 * Parse the model's JSON into { en, tr, parts: [{ en, tr }] }. Returns null if it is unusable
 * (the caller keeps Azure's version).
 */
export function parseCorrection(content, langs, original, { carry = false } = {}) {
	let o;
	try {
		o = JSON.parse(content);
	} catch {
		return null;
	}
	const raw = Array.isArray(o?.parts) ? o.parts : o && typeof o.en === 'string' ? [o] : null;
	// The model may decline: audio it cannot make sense of is left off the screens. Only ever a short line: a
	// longer one always holds something real, so a "drop" there is refused and Azure's version is shown instead.
	if (o?.drop === true) return countWords(original) <= MAX_DROP_WORDS ? { drop: true, en: '', tr: Object.fromEntries(langs.map((l) => [l, ''])), parts: [] } : null;
	if (!raw?.length || raw.length > 20) return null;
	const parts = [];
	for (const p of raw) {
		if (!p || typeof p.en !== 'string' || !p.en.trim()) return null;
		const tr = {};
		for (const l of langs) if (typeof p[l] === 'string' && p[l].trim()) tr[l] = p[l].trim();
		// Every part must carry every language, or the screens would show a gap.
		if (Object.keys(tr).length !== langs.length) return null;
		parts.push({ en: p.en.trim(), tr });
	}
	const all = parts.map((p) => p.en).join(' ');
	// A correction is a light edit: reject answers that wander far from what was said.
	if (all.length > original.length * 1.6 + 40 || all.length < original.length * 0.4) return null;
	// While the speaker keeps going, a last part that stops mid-sentence (the prompt leaves it without closing
	// punctuation) is not captioned yet: its English is handed back as `rest`, to be joined to the next result.
	let rest = '';
	if (carry && parts.at(-1).en && !/[.!?…"”'’)\]]$/.test(parts.at(-1).en)) rest = parts.pop().en;
	const en = parts.map((p) => p.en).join(' ');
	const tr = {};
	for (const l of langs) tr[l] = parts.map((p) => p.tr[l]).join(' ');
	return rest ? { en, tr, parts, rest } : { en, tr, parts };
}

export async function correctSentence(env, input, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
	const { messages, langs } = buildMessages(input);
	const dep = env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5.4-mini';
	const body = { messages, response_format: { type: 'json_object' } };
	if (dep.startsWith('gpt-5')) Object.assign(body, { reasoning_effort: 'none', max_completion_tokens: 1500 });
	else Object.assign(body, { temperature: 0, max_tokens: 1500 });
	const res = await fetchImpl(`${env.AZURE_OPENAI_ENDPOINT.replace(/\/$/, '')}/openai/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=2025-04-01-preview`, {
		method: 'POST',
		headers: { 'api-key': env.AZURE_OPENAI_KEY, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!res.ok) throw new Error(`Azure OpenAI ${res.status}`);
	const j = await res.json();
	return { result: parseCorrection(j.choices?.[0]?.message?.content || '', langs, input.en, { carry: !!input.carry }), promptTokens: j.usage?.prompt_tokens || 0, completionTokens: j.usage?.completion_tokens || 0 };
}
