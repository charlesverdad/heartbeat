// Order-keeping queue for the correction pass. Azure hands over settled sentences one by one; each may
// wait up to a few seconds for the LLM. Sentences must still reach the screens in the order they were
// spoken, and while one waits its Azure text stays on screen as part of the live (interim) line.

/** Words that are worth an LLM call: at least 3 words with letters (the Worker checks the same). */
export function worthCorrecting(en) {
	return typeof en === 'string' && en.trim().split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= 3;
}

export class FinalQueue {
	constructor(publish) {
		this.items = []; // { seg, en, tr, out, done }
		this.publish = publish; // (item) => void, called in spoken order
	}

	/** Add a settled sentence. Returns the item; call settle(item, out) when its correction is back. */
	add(seg, en, tr) {
		const item = { seg, en, tr, out: null, done: false };
		this.items.push(item);
		return item;
	}

	settle(item, out) {
		item.out = out || { en: item.en, tr: item.tr };
		item.done = true;
		while (this.items.length && this.items[0].done) this.publish(this.items.shift());
	}

	/** Everything still waiting, joined, followed by the sentence being spoken now. */
	compose(current, langs) {
		const parts = [...this.items.map((i) => ({ en: i.en, tr: i.tr })), ...(current ? [current] : [])];
		const tr = {};
		for (const l of langs) {
			const s = parts.map((p) => p.tr?.[l] || '').filter(Boolean).join(' ');
			if (s) tr[l] = s;
		}
		return { en: parts.map((p) => p.en).filter(Boolean).join(' '), tr };
	}

	/** Put `item` just before `before` (or at the end). */
	insertBefore(item, before) {
		const i = before ? this.items.indexOf(before) : -1;
		if (i < 0) this.items.push(item);
		else this.items.splice(i, 0, item);
		return item;
	}

	/** Take out an item that will never be published (its text moved into another). */
	remove(item) {
		const i = this.items.indexOf(item);
		if (i >= 0) this.items.splice(i, 1);
		while (this.items.length && this.items[0].done) this.publish(this.items.shift());
	}

	get size() {
		return this.items.length;
	}

	/** Recent text for the LLM's context: published sentences, then those still waiting before `item`. */
	static context(published, waiting, item) {
		const before = waiting.slice(0, waiting.indexOf(item)).map((i) => i.en);
		return [...published, ...before].slice(-4);
	}
}

const SENTENCE_END = /(?<=[.!?\u3002\uff01\uff1f\u061f])\s+/u;

/**
 * Split a long Azure sentence (Azure can return 40 seconds as one) into caption-sized parts at
 * sentence ends. The English and each translation are split separately and only paired up when they
 * come out with the same number of sentences; otherwise the whole thing stays one part.
 */
export function splitLong(en, tr, maxWords = 30) {
	if (en.split(/\s+/).length <= maxWords) return [{ en, tr }];
	const enS = en.split(SENTENCE_END);
	const trS = Object.fromEntries(Object.entries(tr).map(([l, s]) => [l, s.split(SENTENCE_END)]));
	if (enS.length < 2 || Object.values(trS).some((a) => a.length !== enS.length)) return [{ en, tr }];
	// Group neighbouring short sentences up to the word budget.
	const parts = [];
	let cur = null;
	enS.forEach((s, i) => {
		const words = s.split(/\s+/).length;
		if (cur && cur.words + words <= 25) {
			cur.en += ` ${s}`;
			for (const l of Object.keys(trS)) cur.tr[l] += ` ${trS[l][i]}`;
			cur.words += words;
		} else {
			cur = { en: s, tr: Object.fromEntries(Object.keys(trS).map((l) => [l, trS[l][i]])), words };
			parts.push(cur);
		}
	});
	return parts.map(({ en: e, tr: t }) => ({ en: e, tr: t }));
}

// ---------------------------------------------------------------- two-way (English and one other language spoken)
// Azure tells the two apart sentence by sentence. Spoken Chinese is recognised as Mandarin (zh-CN); its text is then
// converted by the translation to Traditional.
export const SPOKEN = { vi: 'vi-VN', fa: 'fa-IR', 'zh-Hant': 'zh-CN' };

/**
 * The locale Azure detected for a result ('' when it did not say). `fromResult` is the SDK's
 * AutoDetectSourceLanguageResult.fromResult, which throws on partial results: Azure sends no confidence until the
 * sentence settles (seen with SDK 1.x, 2026-12-15). The language is in the result's JSON all the same.
 */
export function detectedLocale(result, fromResult) {
	try {
		const l = fromResult(result).language;
		if (l) return l;
	} catch {
		// a partial result: read the JSON below
	}
	try {
		return JSON.parse(result.json || '{}').PrimaryLanguage?.Language || '';
	} catch {
		return '';
	}
}

/**
 * One Azure result as { en, tr, src }. `text` is what was recognised, `said` the locale Azure detected ('' when it
 * was not asked to detect), `get(lang)` a translation ('' when missing), `pair` the language told apart from English
 * (null: one-way), `targets` the translation languages the recogniser runs.
 * For a sentence spoken in the pair language, `en` is its English translation and tr[pair] what was said; the other
 * targets (say Farsi) are Azure's translations from the detected language.
 */
export function shapeHeard({ text, said = '', get, pair = null, targets = [] }) {
	const tr = {};
	for (const lang of targets) {
		const s = get(lang);
		if (s) tr[lang] = s;
	}
	// Only the pair's own locale counts as the other side: anything else Azure reports ('Unknown', '') is English.
	const other = pair && SPOKEN[pair] && said.toLowerCase().startsWith(SPOKEN[pair].slice(0, 2).toLowerCase());
	if (!other) return { en: text, tr, src: 'en' };
	// Chinese is heard as Simplified: keep the translation's Traditional text when there is one.
	if (pair !== 'zh-Hant' || !tr[pair]) tr[pair] = text;
	return { en: get('en') || '', tr, src: pair };
}

/** The translation languages a recogniser asks Azure for: English too in two-way, for the other side's sentences. */
export function recognizerTargets(live, twoWay) {
	return twoWay ? ['en', ...live.filter((l) => l !== 'en')] : [...live];
}

/**
 * The offered languages that need translating now (Azure and the AI both cost per language): those someone is
 * reading. Everything while a viewer has not said (an old page), with "always" or "caption anyway" on, or before the
 * room has told us. `keepFirst`: Zoom's language, and in two-way the language spoken back, are always needed.
 */
export function wantedLangs({ offered, langCounts = null, viewers = null, force = false, always = false, keepFirst = false }) {
	if (!langCounts || force || always) return offered;
	const said = Object.values(langCounts).reduce((a, b) => a + b, 0);
	if ((viewers || 0) > said) return offered;
	const want = offered.filter((l, i) => langCounts[l] > 0 || (keepFirst && i === 0));
	return want.length ? want : offered.slice(0, 1); // English readers only: one language keeps the recogniser simple
}

/** Dollar figure for display. */
export function usd(x) {
	return x < 0.01 && x > 0 ? '< $0.01' : `$${(x || 0).toFixed(2)}`;
}

export function duration(sec) {
	const m = Math.round((sec || 0) / 60);
	return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
