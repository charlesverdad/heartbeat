// LLM correction pass for one settled sentence: fix ASR mishearings of an ESL preacher using the
// sentences before it, then translate. Pure helpers here; the fetch is in correctSentence().

export const LANG_NAMES = { vi: 'Vietnamese', fa: 'Persian (Farsi)', 'zh-Hant': 'Traditional Chinese (Taiwan)' };
const LANG_RULES = {
	vi: 'Vietnamese: God, Jesus and the Holy Spirit are always "Ngài" (never anh, ông, cô ấy, nó). "Ngài" is ONLY for God, Jesus and the Holy Spirit: never for a person (a woman is "cô"/"chị"/"bà", a man "anh"/"ông", by context). Write "Chúa Giê-xu", "Đức Chúa Trời", "Đức Thánh Linh". Scripture follows Bản Truyền Thống Hiệu Đính 2010.',
	fa: 'Persian: use the reverent forms for God and Jesus (عیسی مسیح, خدا). Scripture follows the Persian Old Version (ترجمه قدیم).',
	'zh-Hant': 'Traditional Chinese (Taiwan): 神/上帝 and 祂 for God, 耶穌. Scripture follows 和合本.',
};

/** Worth an LLM call? Only real speech: at least 3 words of English. */
export function worthCorrecting(en) {
	return typeof en === 'string' && en.trim().split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= 3;
}

export function buildMessages({ en, prev = [], targets = ['vi'], passage = '', names = [] }) {
	const langs = targets.filter((t) => LANG_NAMES[t]);
	const system = [
		'You correct live sermon captions at Heartbeat Church, Sydney. The preacher often speaks English as a second language. The English comes from live speech recognition and can contain mishearings and broken grammar.',
		'For the NEW segment only (PREVIOUS is context; never translate it again):',
		'1. "en": the English the preacher most likely said. Fix clear mishearings using context. Keep the meaning, the words that are already fine, and the plain style. Never add ideas. If unsure, keep the words.',
		`2. ${langs.map((l) => `"${l}": natural ${LANG_NAMES[l]} for a church audience`).join('; ')}, translating "en".`,
		...langs.map((l) => LANG_RULES[l]),
		'An unfinished fragment stays a fragment, worded so it reads as the start of a sentence.',
		'People\'s names stay names, spelled as in the list below and never translated: "Christine" is a woman\'s name, never "Christian"; "Kristen", "Christina" or "Christian" referring to a person who died or her family is Christine. Respect names of people being remembered or prayed for.',
		'Add a question mark only when the English is clearly a question. A fragment like "who" or "what" that continues in the next segment is not a question.',
		'Captions must be short. Split the result into parts at sentence ends, about 12 to 25 words each (a short sentence can share a part with the next). Each part has its own translation, and the parts together cover everything, in order.',
		`Reply with JSON only: {"parts": [{"en": "...", ${langs.map((l) => `"${l}": "..."`).join(', ')}}]}`,
	].join('\n');
	const ctx = [passage && `Passage: ${passage}.`, names.length && `Names and words that may come up: ${names.slice(0, 120).join(', ')}.`].filter(Boolean).join('\n');
	const user = `${ctx}\nPREVIOUS: ${prev.slice(-2).join(' ') || '(start)'}\nNEW: ${en}`;
	return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], langs };
}

/**
 * Parse the model's JSON into { en, tr, parts: [{ en, tr }] }. Returns null if it is unusable
 * (the caller keeps Azure's version).
 */
export function parseCorrection(content, langs, original) {
	let o;
	try {
		o = JSON.parse(content);
	} catch {
		return null;
	}
	const raw = Array.isArray(o?.parts) ? o.parts : o && typeof o.en === 'string' ? [o] : null;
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
	const en = parts.map((p) => p.en).join(' ');
	// A correction is a light edit: reject answers that wander far from what was said.
	if (en.length > original.length * 1.6 + 40 || en.length < original.length * 0.4) return null;
	const tr = {};
	for (const l of langs) tr[l] = parts.map((p) => p.tr[l]).join(' ');
	return { en, tr, parts };
}

export async function correctSentence(env, input, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
	const { messages, langs } = buildMessages(input);
	const dep = env.AZURE_OPENAI_DEPLOYMENT || 'gpt-4.1-mini';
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
	return { result: parseCorrection(j.choices?.[0]?.message?.content || '', langs, input.en), promptTokens: j.usage?.prompt_tokens || 0, completionTokens: j.usage?.completion_tokens || 0 };
}
