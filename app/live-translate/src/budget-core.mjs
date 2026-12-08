// Pure spending arithmetic (no Workers imports, so node --test can load it). See budget.mjs.
export const TOKEN_SPAN_MS = 10 * 60 * 1000;

/** Sydney calendar date for a timestamp, e.g. "2026-12-13". */
export function sydneyDay(ms) {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

export function emptyUsage(day) {
	return { day, speechMs: 0, open: {}, llmCalls: 0, llmTokens: 0 };
}

/** Usage for `now`'s day (a new day starts from zero, with no open reservations). */
export function rollDay(u, now) {
	const day = sydneyDay(now);
	return u && u.day === day ? { ...u, open: { ...(u.open || {}) } } : emptyUsage(day);
}

/**
 * Speech is reserved, not guessed: each token a session is given reserves a full token's span (10 min) up front,
 * and is refused if that would cross the cap. When the same session asks again (or stops, or the token could
 * not be issued), the unused part of its previous reservation is given back. Each session is accounted on its
 * own, so two operators count twice; reservations never carry over midnight.
 */
function settle(u, now, session) {
	const at = u.open[session];
	if (!at) return;
	const used = Math.max(0, Math.min(now - at, TOKEN_SPAN_MS));
	u.speechMs = Math.max(0, u.speechMs - (TOKEN_SPAN_MS - used));
	delete u.open[session];
}

/** Account for a speech token request. Returns { ok, usage }. */
export function chargeSpeech(u0, now, capMinutes, session = '') {
	const u = rollDay(u0, now);
	const key = session || '-';
	settle(u, now, key);
	for (const [k, at] of Object.entries(u.open)) if (now - at >= TOKEN_SPAN_MS) delete u.open[k]; // fully used
	if (u.speechMs + TOKEN_SPAN_MS > capMinutes * 60000) return { ok: false, usage: u };
	u.speechMs += TOKEN_SPAN_MS;
	u.open[key] = now;
	return { ok: true, usage: u };
}

/** The session stopped, or its token was never issued: give back what it did not use. */
export function releaseSpeech(u0, now, session = '') {
	const u = rollDay(u0, now);
	settle(u, now, session || '-');
	return u;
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
