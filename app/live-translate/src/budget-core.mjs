// Pure spending arithmetic (no Workers imports, so node --test can load it). See budget.mjs.
export const TOKEN_SPAN_MS = 10 * 60 * 1000;

/** Sydney calendar date for a timestamp, e.g. "2026-12-13". */
export function sydneyDay(ms) {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

export function emptyUsage(day) {
	return { day, speechMs: 0, lastTokenAt: 0, llmCalls: 0, llmTokens: 0 };
}

/** Usage for `now`'s day (a new day starts from zero). */
export function rollDay(u, now) {
	const day = sydneyDay(now);
	return u && u.day === day ? u : { ...emptyUsage(day), lastTokenAt: u?.lastTokenAt || 0 };
}

/** Account for a speech token request. Returns { ok, usage }. */
export function chargeSpeech(u0, now, capMinutes) {
	const u = rollDay(u0, now);
	const gap = u.lastTokenAt ? Math.max(0, Math.min(now - u.lastTokenAt, TOKEN_SPAN_MS)) : 0;
	const speechMs = u.speechMs + gap;
	if (speechMs >= capMinutes * 60000) return { ok: false, usage: { ...u, speechMs, lastTokenAt: 0 } };
	return { ok: true, usage: { ...u, speechMs, lastTokenAt: now } };
}

export function chargeLlm(u0, now, capCalls) {
	const u = rollDay(u0, now);
	if (u.llmCalls >= capCalls) return { ok: false, usage: u };
	return { ok: true, usage: { ...u, llmCalls: u.llmCalls + 1 } };
}

export function caps(env) {
	const n = (v, d) => (Number.isFinite(+v) && +v > 0 ? +v : d);
	return { speechMinutes: n(env.SPEECH_DAILY_MINUTES, 240), llmCalls: n(env.LLM_DAILY_CALLS, 2000) };
}

/** List prices in USD (Azure, December 2026). Overridable per deployment with vars. */
export function prices(env) {
	const n = (v, d) => (Number.isFinite(+v) && +v >= 0 && v !== '' ? +v : d);
	return {
		speechPerHour: n(env.PRICE_SPEECH_PER_HOUR, 2.5), // Speech translation, up to 2 target languages
		llmInPerM: n(env.PRICE_LLM_IN_PER_M, 0.4), // gpt-4.1-mini input
		llmOutPerM: n(env.PRICE_LLM_OUT_PER_M, 1.6), // gpt-4.1-mini output
	};
}

/** Dollar cost of one session's usage. */
export function sessionCost(s, p) {
	const speech = (s.audioSec / 3600) * p.speechPerHour;
	const llm = (s.promptTokens / 1e6) * p.llmInPerM + (s.completionTokens / 1e6) * p.llmOutPerM;
	return { speechUsd: round4(speech), llmUsd: round4(llm), totalUsd: round4(speech + llm) };
}
const round4 = (x) => Math.round(x * 10000) / 10000;
