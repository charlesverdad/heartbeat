// Retention of finished jobs (DESIGN.md "Retention"). Captions and sentences can come from a private
// meeting, so a job's text does not linger: 30 days after a job is done (or failed) the Worker deletes
// the text, the edit history, QA data and every R2 object of the job. The finished video on the church
// computer is the deliverable and is never touched. Decided by Charles (2026-12-12); the rest by Sonnet-5.5.
//
// What stays (non-sensitive metadata): id, dates, state, languages, style, durations, token counts, who
// made it, and the delivery receipts (size, MD5, state; their names and paths are scrubbed). What goes: title, source id, sentences and
// translations, the edit history, suggestions, QA and any data blob, the error text.
import { HttpError } from './util.mjs';
import { DAY_MS } from './limits.mjs';

export const JOB_TEXT_DAYS_DEFAULT = 30;
export const textDays = (env) => {
	const n = Number(env?.JOB_TEXT_DAYS);
	return Number.isFinite(n) && n > 0 ? n : JOB_TEXT_DAYS_DEFAULT;
};

const FINISHED = `state IN ('done','failed')`;
const BATCH = 5; // new purges per sweep, so one run stays inside a Worker's limits; the rest wait for the next run
const TITLE_AGE = 'Deleted after 30 days';
const TITLE_NOW = 'Deleted';

/** The R2 prefixes a job's objects live under (see worker.mjs r2Key): bulky files in tmp/, the rest in jobs/. */
const prefixes = (id) => [`tmp/${id}/`, `jobs/${id}/`];

async function deleteAll(env, id) {
	for (const prefix of prefixes(id)) {
		let cursor;
		do {
			const page = await env.MEDIA.list({ prefix, cursor, limit: 500 });
			const keys = page.objects.map((o) => o.key);
			if (keys.length) await env.MEDIA.delete(keys);
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
}

/** Finish what a purge leaves for R2 and the bookkeeping rows. Safe to repeat. */
async function cleanBinary(env, id) {
	const db = env.DB;
	const { results: ups } = await db.prepare('SELECT upload_id, r2_key, done FROM uploads WHERE job = ?').bind(id).all();
	const { results: vids } = await db.prepare('SELECT upload_id, r2_key FROM video_uploads WHERE job = ?').bind(id).all();
	for (const u of [...ups.filter((x) => !x.done), ...vids]) {
		try {
			await env.MEDIA.resumeMultipartUpload(u.r2_key, u.upload_id).abort();
		} catch {
			// already completed, aborted or expired
		}
	}
	await deleteAll(env, id);
	await db.batch([
		db.prepare('DELETE FROM uploads WHERE job = ?').bind(id),
		db.prepare('DELETE FROM video_uploads WHERE job = ?').bind(id),
		db.prepare('DELETE FROM video_parts WHERE job = ?').bind(id),
		db.prepare('DELETE FROM llm_reservations WHERE job = ?').bind(id),
		// The R2 copy of a delivered video is gone; the receipt (name, size, MD5) stays.
		db.prepare(`UPDATE deliveries SET state = 'deleted' WHERE job = ? AND kind = 'r2' AND state != 'deleted'`).bind(id),
		db.prepare('UPDATE jobs SET purge_pending = 0 WHERE id = ?').bind(id),
	]);
}

/**
 * Delete one job's text. `dueBefore` (ms) limits it to a job finished before then (the sweep);
 * null means a person asked, so any finished job. Returns true if this call purged it. The first
 * statement is the guard: it only matches a finished, unpurged job, so two callers cannot both purge
 * it, and a job that was restyled meanwhile (no longer done) is left alone.
 */
export async function purgeJob(env, id, now, dueBefore = null) {
	const db = env.DB;
	const claimed = await db
		.prepare(
			`UPDATE jobs SET purged_at = ?, purge_pending = 1, title = ?, source_id = '', error = CASE WHEN error = 'expired' THEN error ELSE NULL END,
			   data = '{}', progress = NULL, runner = NULL, lease_until = 0
			 WHERE id = ? AND purged_at IS NULL AND ${FINISHED} AND (? IS NULL OR updated_at < ?) RETURNING id`,
		)
		.bind(now, dueBefore === null ? TITLE_NOW : TITLE_AGE, id, dueBefore, dueBefore)
		.first();
	if (!claimed) return false;
	await db.batch([
		db.prepare('DELETE FROM sentences WHERE job = ?').bind(id),
		db.prepare('DELETE FROM translations WHERE job = ?').bind(id),
		db.prepare('DELETE FROM edits WHERE job = ?').bind(id),
		db.prepare('DELETE FROM replaces WHERE job = ?').bind(id), // its find/replace words are text
		// The church computer's activity lines can quote file names and titles: text, so they go too.
		db.prepare('DELETE FROM job_activity WHERE job = ?').bind(id),
		db.prepare('DELETE FROM kv WHERE key = ?').bind(`asr:${id}`),
		// Receipts keep kind, size, MD5 and state, but not the name or path (a path can carry a meeting's name).
		// The key is unique per job because Drive receipts have a unique index on it.
		db.prepare(`UPDATE deliveries SET key = 'deleted-' || job, ref = 'deleted' WHERE job = ?`).bind(id),
	]);
	try {
		await cleanBinary(env, id);
	} catch (e) {
		// The text is already gone; purge_pending stays 1 and the next sweep finishes the R2 side.
		console.error('purge: R2 cleanup incomplete', id, e?.message || e);
	}
	return true;
}

/**
 * Purge jobs finished more than JOB_TEXT_DAYS ago, and finish any purge that was cut short.
 * A failure on one job is logged and skipped, so it cannot stop the batch.
 */
export async function purgeDue(env, now) {
	const db = env.DB;
	const cutoff = now - textDays(env) * DAY_MS;
	const { results } = await db
		.prepare(`SELECT id, purged_at FROM jobs WHERE (purged_at IS NULL AND ${FINISHED} AND updated_at < ?) OR purge_pending = 1 ORDER BY purge_pending DESC, updated_at LIMIT ?`)
		.bind(cutoff, BATCH * 4)
		.all();
	const purged = [];
	let fresh = 0;
	for (const j of results) {
		try {
			if (j.purged_at != null) {
				await cleanBinary(env, j.id);
			} else {
				if (fresh >= BATCH) continue;
				fresh++;
				if (await purgeJob(env, j.id, now, cutoff)) purged.push(j.id);
			}
		} catch (e) {
			console.error('purge failed', j.id, e?.message || e);
		}
	}
	return purged;
}

/** A person asked: delete this finished job's text now. */
export async function deleteNow(env, id, now) {
	const job = await env.DB.prepare('SELECT state, purged_at FROM jobs WHERE id = ?').bind(id).first();
	if (!job) throw new HttpError(404, 'no such job');
	if (job.purged_at != null) throw new HttpError(409, 'The text of this video is already deleted.', 'purged');
	if (!['done', 'failed'].includes(job.state)) throw new HttpError(409, `The text can be deleted once the video is done or has failed (it is ${job.state}).`, 'wrong_state');
	if (!(await purgeJob(env, id, now))) throw new HttpError(409, 'state changed', 'wrong_state');
}

/** Refuse a change to a purged job, in plain words. */
export function refusePurged(job) {
	if (job?.purged_at != null) throw new HttpError(409, 'The text of this video was deleted, so it can no longer be changed.', 'purged');
}

/** The purge alone, for the heartbeat's waitUntil: never throws. */
export async function purgeQuietly(env, now) {
	try {
		return await purgeDue(env, now);
	} catch (e) {
		console.error('purgeDue', e?.message || e);
		return [];
	}
}

/** The hourly Cron Trigger: idle expiry too, so both happen with no runner online. */
export async function sweep(env, now, expireIdle) {
	const out = { expired: [], purged: [] };
	try {
		out.expired = await expireIdle(env, now);
	} catch (e) {
		console.error('expireIdle', e?.message || e);
	}
	try {
		out.purged = await purgeDue(env, now);
	} catch (e) {
		console.error('purgeDue', e?.message || e);
	}
	return out;
}
