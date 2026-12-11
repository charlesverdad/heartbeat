// Spending guardrails. One Durable Object ("global") keeps today's usage, per Sydney day:
//   - speech: minutes of Azure Speech. Every token the operator page fetches covers at most 10
//     minutes, so the time between token fetches (capped at 10 min) is the time Azure was in use.
//   - llm: correction calls and tokens.
// The Worker asks before it issues a speech token or calls the LLM, and refuses past the caps.
// The caps live on the server so a stuck or misbehaving browser cannot run up a bill.

import { DurableObject } from 'cloudflare:workers';
import { caps, chargeLlm, chargeSpeech, releaseSpeech, prices, rollDay, sessionCost } from './budget-core.mjs';
import { LOG_SWEEP_MS, logCutoff } from './retention.mjs';

export { caps, chargeLlm, chargeSpeech, prices, rollDay, sessionCost, sydneyDay, TOKEN_SPAN_MS } from './budget-core.mjs';

const SESSION_ID = /^[0-9a-f-]{36}$/;

export class Budget extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY, room TEXT, user TEXT, started INTEGER, ended INTEGER,
			audio_sec REAL DEFAULT 0, tokens_issued INTEGER DEFAULT 0, segments INTEGER DEFAULT 0,
			llm_calls INTEGER DEFAULT 0, llm_skipped INTEGER DEFAULT 0, llm_failed INTEGER DEFAULT 0,
			prompt_tokens INTEGER DEFAULT 0, completion_tokens INTEGER DEFAULT 0, stop_reason TEXT)`);
		// Every settled line the operator sends for correction: Azure's raw English and translation, and what the
		// AI made of it. For reviewing accuracy later. Hidden (private) lines are never sent, so never stored.
		this.sql.exec(`CREATE TABLE IF NOT EXISTS lines (
			id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, session TEXT, room TEXT, seg TEXT,
			asr_en TEXT, asr_tr TEXT, en TEXT, tr TEXT, parts TEXT, prev TEXT, outcome TEXT, model TEXT)`);
		// Kept for a week (retention.mjs), then deleted. Lines logged before that rule are swept on the first wake.
		ctx.blockConcurrencyWhile(() => this.sweepLines(Date.now()));
	}

	/** Deletes session-log lines older than a week; keeps an alarm set while any remain. */
	async sweepLines(now) {
		this.sql.exec(`DELETE FROM lines WHERE at < ?`, logCutoff(now));
		const left = this.sql.exec(`SELECT COUNT(*) AS n FROM lines`).one().n;
		if (!left) await this.ctx.storage.deleteAlarm();
		else if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(now + LOG_SWEEP_MS);
	}

	async alarm() {
		await this.ctx.storage.deleteAlarm();
		await this.sweepLines(Date.now());
	}

	async logLine(l) {
		const j = (v) => (v == null ? null : JSON.stringify(v));
		const now = Date.now();
		this.sql.exec(
			`INSERT INTO lines (at, session, room, seg, asr_en, asr_tr, en, tr, parts, prev, outcome, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			now, l.session || '', l.room || '', l.seg || '', l.asrEn || '', j(l.asrTr), l.en ?? null, j(l.tr), j(l.parts), j(l.prev), l.outcome || '', l.model || '',
		);
		if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(now + LOG_SWEEP_MS);
	}

	async lines({ session = '', room = '', since = 0, limit = 5000 } = {}) {
		const rows = this.sql
			.exec(
				`SELECT * FROM lines WHERE at >= ? AND (? = '' OR session = ?) AND (? = '' OR room = ?) ORDER BY id LIMIT ?`,
				since, session, session, room, room, Math.min(20000, limit),
			)
			.toArray();
		const p = (v) => (v == null ? null : JSON.parse(v));
		return rows.map((r) => ({ id: r.id, at: r.at, session: r.session, room: r.room, seg: r.seg, asrEn: r.asr_en, asrTr: p(r.asr_tr), en: r.en, tr: p(r.tr), parts: p(r.parts), prev: p(r.prev), outcome: r.outcome, model: r.model }));
	}

	async load() {
		return (await this.ctx.storage.get('usage')) || null;
	}

	touch(id, room, user) {
		if (!SESSION_ID.test(id || '')) return false;
		this.sql.exec(`INSERT INTO sessions (id, room, user, started) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, id, room || '', user || '', Date.now());
		return true;
	}

	async speech({ session, room, user } = {}) {
		const r = chargeSpeech(await this.load(), Date.now(), caps(this.env).speechMinutes, SESSION_ID.test(session || '') ? session : '');
		await this.ctx.storage.put('usage', r.usage);
		if (r.ok && this.touch(session, room, user)) this.sql.exec(`UPDATE sessions SET tokens_issued = tokens_issued + 1 WHERE id = ?`, session);
		return { ok: r.ok, ...summary(r.usage, this.env) };
	}

	/** Give back the unused part of a session's reservation (it stopped, or its token failed). */
	async speechRelease({ session } = {}) {
		const u = releaseSpeech(await this.load(), Date.now(), SESSION_ID.test(session || '') ? session : '');
		await this.ctx.storage.put('usage', u);
		return summary(u, this.env);
	}

	async llm({ session } = {}) {
		const r = chargeLlm(await this.load(), Date.now(), caps(this.env).llmCalls);
		await this.ctx.storage.put('usage', r.usage);
		if (r.ok && SESSION_ID.test(session || '')) this.sql.exec(`UPDATE sessions SET llm_calls = llm_calls + 1 WHERE id = ?`, session);
		return { ok: r.ok, ...summary(r.usage, this.env) };
	}

	async llmDone({ session, promptTokens = 0, completionTokens = 0, failed = false, skipped = false } = {}) {
		const u = rollDay(await this.load(), Date.now());
		u.llmTokens += Math.max(0, promptTokens + completionTokens);
		await this.ctx.storage.put('usage', u);
		if (!SESSION_ID.test(session || '')) return;
		this.sql.exec(
			`UPDATE sessions SET prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ?, llm_failed = llm_failed + ?, llm_skipped = llm_skipped + ? WHERE id = ?`,
			Math.max(0, promptTokens | 0), Math.max(0, completionTokens | 0), failed ? 1 : 0, skipped ? 1 : 0, session,
		);
	}

	/** The operator page reports what only it knows (audio streamed, segments) when a session ends or as a heartbeat. */
	async report({ session, room, user, audioSec, segments, ended, stopReason }) {
		if (!this.touch(session, room, user)) return null;
		this.sql.exec(
			`UPDATE sessions SET audio_sec = MAX(audio_sec, ?), segments = MAX(segments, ?), ended = COALESCE(?, ended), stop_reason = COALESCE(?, stop_reason) WHERE id = ?`,
			Math.max(0, Math.min(+audioSec || 0, 6 * 3600)), Math.max(0, segments | 0), ended ? Date.now() : null, stopReason ? String(stopReason).slice(0, 80) : null, session,
		);
		return this.session(session);
	}

	session(id) {
		const r = this.sql.exec(`SELECT * FROM sessions WHERE id = ?`, id).toArray()[0];
		return r ? shapeSession(r, prices(this.env)) : null;
	}

	async sessions(limit = 20) {
		const p = prices(this.env);
		return this.sql.exec(`SELECT * FROM sessions ORDER BY started DESC LIMIT ?`, Math.min(200, limit)).toArray().map((r) => shapeSession(r, p));
	}

	async usage() {
		return summary(rollDay(await this.load(), Date.now()), this.env);
	}
}

function shapeSession(r, p) {
	const s = {
		id: r.id, room: r.room, user: r.user, started: r.started, ended: r.ended, stopReason: r.stop_reason,
		audioSec: Math.round(r.audio_sec), segments: r.segments, tokensIssued: r.tokens_issued,
		llmCalls: r.llm_calls, llmSkipped: r.llm_skipped, llmFailed: r.llm_failed,
		promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens,
	};
	return { ...s, ...sessionCost(s, p) };
}

function summary(u, env) {
	const c = caps(env);
	return { day: u.day, speechMinutes: Math.round(u.speechMs / 60000), speechCapMinutes: c.speechMinutes, llmCalls: u.llmCalls, llmCapCalls: c.llmCalls, llmTokens: u.llmTokens };
}

export function budgetStub(env) {
	return env.BUDGET.get(env.BUDGET.idFromName('global'));
}
