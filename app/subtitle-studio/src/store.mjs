// Job state machine and the D1 operations that must be atomic.
//
// Two rules carry the whole design:
//  - A runner's write counts only if it carries the job's current epoch (bumped on every
//    claim), so a runner that stalled, lost its lease and woke up cannot overwrite anything.
//  - A person's edit counts only if it was made against the text that is there now (its
//    base hash), so an edit can never land on a line that changed underneath it.

import { HttpError, textHash } from './util.mjs';

export const MACHINE = ['fetching', 'transcribing', 'resolving', 'translating', 'building', 'rendering', 'delivering', 'publishing'];
/** Stages that load the runner's CPU/GPU; a runner runs one of these at a time. */
export const HEAVY = ['fetching', 'transcribing', 'resolving', 'building', 'rendering'];
export const HUMAN = ['english', 'style', 'check'];
export const NEXT = {
	fetching: 'transcribing',
	transcribing: 'resolving',
	resolving: 'english',
	translating: 'building',
	building: 'check',
	rendering: 'delivering',
	delivering: 'done',
	publishing: 'done',
};
export const LEASE_MS = 90_000;

const inList = (xs) => xs.map(() => '?').join(',');

export function parseJob(row) {
	if (!row) return null;
	return {
		...row,
		langs: row.langs ? JSON.parse(row.langs) : null,
		style: row.style ? JSON.parse(row.style) : null,
		data: row.data ? JSON.parse(row.data) : {},
	};
}

/** What pages see: no runner internals beyond what the job page shows. */
export function publicJob(job) {
	const { epoch, lease_until, ...rest } = job;
	return { ...rest, waiting_for_runner: MACHINE.includes(job.state) && !job.runner };
}

export async function getJob(db, id) {
	const row = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first();
	if (!row) throw new HttpError(404, 'no such job');
	return parseJob(row);
}

/** Bump the job's revision counter and return the new value (one per edit request). */
async function nextRev(db, id, now) {
	const r = await db.prepare('UPDATE jobs SET rev = rev + 1, updated_at = ? WHERE id = ? RETURNING rev').bind(now, id).first();
	if (!r) throw new HttpError(404, 'no such job');
	return r.rev;
}

// ---------------------------------------------------------------- runner side

/**
 * Atomically claim the oldest claimable job. One statement, so two runners can't both win.
 * heavyOk=false limits the claim to network-bound stages (translation, delivery).
 */
export async function claim(db, runner, { heavyOk, now }) {
	const states = heavyOk ? MACHINE : MACHINE.filter((s) => !HEAVY.includes(s));
	const row = await db
		.prepare(
			`UPDATE jobs SET runner = ?, epoch = epoch + 1, lease_until = ?, updated_at = ?
			 WHERE id = (SELECT id FROM jobs WHERE state IN (${inList(states)}) AND lease_until < ? ORDER BY created_at LIMIT 1)
			   AND lease_until < ?
			 RETURNING *`,
		)
		.bind(runner, now + LEASE_MS, now, ...states, now, now)
		.first();
	return parseJob(row);
}

export async function renew(db, id, runner, epoch, now) {
	const r = await db
		.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ? AND runner = ? AND epoch = ? AND state IN (${inList(MACHINE)})`)
		.bind(now + LEASE_MS, id, runner, epoch, ...MACHINE)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'lease lost', 'stale_epoch');
}

/** The job, if this runner still holds it at this epoch; otherwise 409. */
export async function fenced(db, id, runner, epoch) {
	const job = await getJob(db, id);
	if (job.runner !== runner || job.epoch !== Number(epoch) || !MACHINE.includes(job.state)) {
		throw new HttpError(409, 'lease lost', 'stale_epoch');
	}
	return job;
}

const DATA_MAX = 32_000;

/** A runner's stage report: progress, done (advance), or failed. */
export async function report(db, id, runner, { epoch, stage, ok, progress, error, data }, now) {
	const job = await fenced(db, id, runner, epoch);
	if (stage !== job.state) throw new HttpError(409, `job is in ${job.state}, not ${stage}`, 'wrong_stage');
	const merged = { ...job.data, ...(data && typeof data === 'object' ? data : {}) };
	const mergedText = JSON.stringify(merged);
	if (mergedText.length > DATA_MAX) throw new HttpError(413, 'data too large');

	let sql, args;
	if (ok === false) {
		sql = `UPDATE jobs SET state = 'failed', failed_stage = ?, error = ?, runner = NULL, lease_until = 0, progress = NULL, data = ?, updated_at = ?`;
		args = [stage, String(error || 'failed').slice(0, 2000), mergedText, now];
	} else if (ok === true) {
		const next = NEXT[stage];
		const extra = [];
		const extraArgs = [];
		if (stage === 'transcribing') {
			// The runner's guess at the sermon span becomes the starting point a person confirms.
			if (typeof merged.duration === 'number') extra.push('duration = ?'), extraArgs.push(merged.duration);
			const g = merged.span_guess;
			if (Array.isArray(g) && g.length === 2 && job.span_start == null) {
				extra.push('span_start = ?', 'span_end = ?'), extraArgs.push(Number(g[0]), Number(g[1]));
			}
		}
		sql = `UPDATE jobs SET state = ?, failed_stage = NULL, error = NULL, runner = NULL, lease_until = 0, progress = NULL, data = ?, updated_at = ?${extra.map((e) => ', ' + e).join('')}`;
		args = [next, mergedText, now, ...extraArgs];
	} else {
		const p = typeof progress === 'number' && progress >= 0 && progress <= 1 ? progress : null;
		sql = `UPDATE jobs SET progress = ?, data = ?, updated_at = ?`;
		args = [p, mergedText, now];
	}
	const r = await db
		.prepare(`${sql} WHERE id = ? AND runner = ? AND epoch = ?`)
		.bind(...args, id, runner, Number(epoch))
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'lease lost', 'stale_epoch');
	return getJob(db, id);
}

/** Replace the job's sentences (transcribing only). Each needs a stable sid. */
export async function putSentences(db, job, sentences) {
	if (job.state !== 'transcribing') throw new HttpError(409, 'sentences are set while transcribing');
	if (!Array.isArray(sentences) || sentences.length > 20000) throw new HttpError(400, 'sentences');
	const seen = new Set();
	const stmts = [db.prepare('DELETE FROM sentences WHERE job = ?').bind(job.id)];
	for (const [i, s] of sentences.entries()) {
		if (typeof s.sid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(s.sid) || seen.has(s.sid)) throw new HttpError(400, `bad sid at ${i}`);
		seen.add(s.sid);
		const text = String(s.text ?? '');
		const kind = ['speech', 'song', 'halluc'].includes(s.kind) ? s.kind : 'song'; // unknown kinds are not translated
		stmts.push(
			db
				.prepare('INSERT INTO sentences (job, sid, idx, start, end, kind, base, text, hash, suggest, rev) VALUES (?,?,?,?,?,?,?,?,?,?,0)')
				.bind(job.id, s.sid, i, Number(s.start), Number(s.end), kind, text, text, await textHash(text), s.suggest ? JSON.stringify(s.suggest) : null),
		);
	}
	for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400));
	return sentences.length;
}

/** Resolver suggestions, per sid (resolving only). */
export async function putSuggestions(db, job, items) {
	if (job.state !== 'resolving') throw new HttpError(409, 'suggestions are set while resolving');
	if (!Array.isArray(items)) throw new HttpError(400, 'items');
	const stmts = items.map((it) =>
		db.prepare('UPDATE sentences SET suggest = ? WHERE job = ? AND sid = ?').bind(it.suggest == null ? null : JSON.stringify(it.suggest), job.id, String(it.sid)),
	);
	for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400));
	return stmts.length;
}

/**
 * Machine translations. Stored only where the English is still what was translated
 * (en_hash matches), and never over a person's wording for that same English.
 */
export async function putTranslations(db, job, lang, items, now) {
	if (job.state !== 'translating') throw new HttpError(409, 'translations are set while translating');
	if (!(job.langs || []).includes(lang)) throw new HttpError(400, 'lang not in this job');
	if (!Array.isArray(items)) throw new HttpError(400, 'items');
	const rev = job.rev;
	const stmts = [];
	for (const it of items) {
		const text = String(it.text ?? '');
		stmts.push(
			db
				.prepare(
					`INSERT INTO translations (job, sid, lang, text, en_hash, source, rev, hash)
					 SELECT ?, sid, ?, ?, hash, 'mt', ?, ? FROM sentences WHERE job = ? AND sid = ? AND hash = ?
					 ON CONFLICT (job, sid, lang) DO UPDATE SET text = excluded.text, en_hash = excluded.en_hash, source = 'mt', rev = excluded.rev, hash = excluded.hash
					 WHERE NOT (translations.source = 'human' AND translations.en_hash = excluded.en_hash)`,
				)
				.bind(job.id, lang, text, rev, await textHash(text), job.id, String(it.sid), String(it.en_hash)),
		);
	}
	let stored = 0;
	for (let i = 0; i < stmts.length; i += 400) {
		const rs = await db.batch(stmts.slice(i, i + 400));
		stored += rs.reduce((n, r) => n + (r.meta?.changes || 0), 0);
	}
	return { stored, stale: items.length - stored };
}

/** Speech lines inside the span that still need a translation in some language. */
export async function translationTodo(db, job) {
	const langs = job.langs || [];
	const todo = {};
	for (const lang of langs) {
		const { results } = await db
			.prepare(
				`SELECT s.sid FROM sentences s
				 LEFT JOIN translations t ON t.job = s.job AND t.sid = s.sid AND t.lang = ? AND t.en_hash = s.hash
				 WHERE s.job = ? AND s.kind = 'speech' AND s.end > ? AND s.start < ? AND t.sid IS NULL
				 ORDER BY s.idx`,
			)
			.bind(lang, job.id, job.span_start ?? 0, job.span_end ?? 1e9)
			.all();
		todo[lang] = results.map((r) => r.sid);
	}
	return todo;
}

export async function exportJob(db, job) {
	const { results: sentences } = await db.prepare('SELECT sid, idx, start, end, kind, base, text, hash, suggest FROM sentences WHERE job = ? ORDER BY idx').bind(job.id).all();
	const { results: translations } = await db.prepare('SELECT sid, lang, text, en_hash, source FROM translations WHERE job = ?').bind(job.id).all();
	return {
		job: publicJob(job),
		sentences: sentences.map((s) => ({ ...s, suggest: s.suggest ? JSON.parse(s.suggest) : null })),
		translations,
		todo: await translationTodo(db, job),
	};
}

// ---------------------------------------------------------------- page side

const EN_STATES = ['english', 'check'];

/**
 * Apply a person's edits. Each must name the hash of the text it was made against; one that
 * doesn't match is returned as a conflict with the current text, never applied.
 * An English (or keep/drop) edit while checking sends the job back through translation,
 * which re-translates only the lines whose English changed.
 */
export async function applyEdits(db, id, edits, author, now) {
	if (!Array.isArray(edits) || !edits.length || edits.length > 2000) throw new HttpError(400, 'edits');
	let job = await getJob(db, id);
	for (const e of edits) {
		if (!['en', 'kind', 'fa', 'zh'].includes(e.field)) throw new HttpError(400, 'field');
		if (typeof e.sid !== 'string' || typeof e.text !== 'string' || e.text.length > 2000) throw new HttpError(400, 'edit');
		if (typeof e.base_hash !== 'string') throw new HttpError(400, 'base_hash');
		if ((e.field === 'en' || e.field === 'kind') && !EN_STATES.includes(job.state)) throw new HttpError(409, `can't change the English while ${job.state}`, 'locked');
		if ((e.field === 'fa' || e.field === 'zh') && job.state !== 'check') throw new HttpError(409, `can't change a translation while ${job.state}`, 'locked');
		if ((e.field === 'fa' || e.field === 'zh') && !(job.langs || []).includes(e.field)) throw new HttpError(400, 'lang not in this job');
		if (e.field === 'kind' && !['speech', 'dropped'].includes(e.text)) throw new HttpError(400, 'kind');
	}
	const rev = await nextRev(db, id, now);
	const applied = [];
	const conflicts = [];
	let englishChanged = false;
	for (const e of edits) {
		let r;
		if (e.field === 'en') {
			const text = e.text.replace(/\s+/g, ' ').trim();
			r = await db
				.prepare('UPDATE sentences SET text = ?, hash = ?, rev = ? WHERE job = ? AND sid = ? AND hash = ?')
				.bind(text, await textHash(text), rev, id, e.sid, e.base_hash)
				.run();
			if (r.meta.changes) englishChanged = true;
		} else if (e.field === 'kind') {
			// base_hash is the line's English hash: dropping a line someone just edited is a conflict.
			r = await db.prepare('UPDATE sentences SET kind = ?, rev = ? WHERE job = ? AND sid = ? AND hash = ?').bind(e.text, rev, id, e.sid, e.base_hash).run();
			if (r.meta.changes) englishChanged = true;
		} else {
			const text = e.text.replace(/\s+/g, ' ').trim();
			// Against the current translation's hash; it becomes the person's, tied to today's English.
			r = await db
				.prepare(
					`UPDATE translations SET text = ?, hash = ?, source = 'human', rev = ?,
					   en_hash = (SELECT hash FROM sentences WHERE job = ? AND sid = ?)
					 WHERE job = ? AND sid = ? AND lang = ? AND hash = ?`,
				)
				.bind(text, await textHash(text), rev, id, e.sid, id, e.sid, e.field, e.base_hash)
				.run();
		}
		if (r.meta.changes) {
			applied.push(e.sid);
			await db.prepare('INSERT INTO edits (job, sid, field, text, base_hash, rev, author, at) VALUES (?,?,?,?,?,?,?,?)').bind(id, e.sid, e.field, e.text, e.base_hash, rev, author, now).run();
		} else {
			const cur =
				e.field === 'fa' || e.field === 'zh'
					? await db.prepare('SELECT text, hash FROM translations WHERE job = ? AND sid = ? AND lang = ?').bind(id, e.sid, e.field).first()
					: await db.prepare('SELECT text, hash, kind FROM sentences WHERE job = ? AND sid = ?').bind(id, e.sid).first();
			conflicts.push({ sid: e.sid, field: e.field, current: cur || null });
		}
	}
	if (englishChanged && job.state === 'check') {
		await db.prepare(`UPDATE jobs SET state = 'translating', runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'check'`).bind(now, id).run();
	}
	return { rev, applied, conflicts };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "Change it everywhere": whole-word, case-insensitive, in the English of speech lines. */
export async function replaceAll(db, id, find, replace, { remember, author, now }) {
	find = String(find || '').trim();
	replace = String(replace ?? '').trim();
	if (!find || find.length > 100 || replace.length > 100) throw new HttpError(400, 'find/replace');
	const job = await getJob(db, id);
	if (!EN_STATES.includes(job.state)) throw new HttpError(409, `can't change the English while ${job.state}`, 'locked');
	const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(find)}(?![\\p{L}\\p{N}])`, 'giu');
	const { results } = await db.prepare(`SELECT sid, text, hash FROM sentences WHERE job = ? AND kind = 'speech'`).bind(id).all();
	const edits = [];
	let count = 0;
	for (const s of results) {
		const n = (s.text.match(re) || []).length;
		if (!n) continue;
		count += n;
		edits.push({ sid: s.sid, field: 'en', text: s.text.replace(re, replace), base_hash: s.hash });
	}
	let out = { rev: job.rev, applied: [], conflicts: [] };
	if (edits.length) out = await applyEdits(db, id, edits, author, now);
	if (remember && replace) {
		await db.prepare('INSERT OR IGNORE INTO words (from_text, to_text, added_by, at) VALUES (?,?,?,?)').bind(find, replace, author, now).run();
	}
	return { ...out, count };
}

/** A person finishes a step. `from` must be the current state, so a double click is harmless. */
export async function advance(db, id, from, body, now) {
	const job = await getJob(db, id);
	if (job.state !== from) throw new HttpError(409, `job is in ${job.state}`, 'wrong_state');
	if (from === 'english') {
		if (job.span_start == null || job.span_end == null || job.span_end <= job.span_start) throw new HttpError(400, 'set where the sermon starts and ends first');
		await setState(db, id, from, 'style', now);
	} else if (from === 'style') {
		const style = body.style;
		const langs = style.subs.map((s) => s.lang);
		await db
			.prepare(`UPDATE jobs SET state = 'translating', style = ?, langs = ?, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'style'`)
			.bind(JSON.stringify(style), JSON.stringify(langs), now, id)
			.run();
	} else if (from === 'check') {
		const todo = await translationTodo(db, job);
		const missing = Object.values(todo).reduce((n, xs) => n + xs.length, 0);
		if (missing) throw new HttpError(409, `${missing} lines still need translating`, 'untranslated');
		const data = { ...job.data, publish_tracks: !!body.publish_tracks };
		await db
			.prepare(`UPDATE jobs SET state = 'rendering', render_rev = rev, data = ?, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'check'`)
			.bind(JSON.stringify(data), now, id)
			.run();
	} else {
		throw new HttpError(400, 'from');
	}
	return getJob(db, id);
}

async function setState(db, id, from, to, now) {
	const r = await db.prepare('UPDATE jobs SET state = ?, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = ?').bind(to, now, id, from).run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
}

export async function retry(db, id, now) {
	const job = await getJob(db, id);
	if (job.state !== 'failed' || !MACHINE.includes(job.failed_stage)) throw new HttpError(409, 'only a failed job can be retried');
	await setState(db, id, 'failed', job.failed_stage, now);
	return getJob(db, id);
}

/** New style after checking or delivery: re-render, without translating again. It is a new
 * revision, so delivery sends a new file instead of finding the old receipt. */
export async function restyle(db, id, style, now) {
	const job = await getJob(db, id);
	if (!['check', 'done'].includes(job.state)) throw new HttpError(409, `can't restyle while ${job.state}`);
	const langs = style.subs.map((s) => s.lang);
	if (JSON.stringify([...langs].sort()) !== JSON.stringify([...(job.langs || [])].sort())) {
		throw new HttpError(400, 'a new language needs translating: start from Languages and style');
	}
	const r = await db
		.prepare(`UPDATE jobs SET style = ?, state = 'rendering', rev = rev + 1, render_rev = rev + 1, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = ?`)
		.bind(JSON.stringify(style), now, id, job.state)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed');
	return getJob(db, id);
}

export async function setSpan(db, id, start, end, now) {
	start = Number(start);
	end = Number(end);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new HttpError(400, 'span');
	const r = await db
		.prepare(`UPDATE jobs SET span_start = ?, span_end = ?, updated_at = ? WHERE id = ? AND state = 'english' AND (duration IS NULL OR ? <= duration + 1)`)
		.bind(start, end, now, id, end)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'the span can only be set while checking the English, inside the recording');
	return getJob(db, id);
}

export async function publishTracks(db, id, now) {
	const r = await db
		.prepare(`UPDATE jobs SET state = 'publishing', runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'done'`)
		.bind(now, id)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'tracks can be published once the job is done');
	return getJob(db, id);
}
