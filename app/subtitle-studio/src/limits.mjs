// Spend, storage and retention limits (DESIGN.md "Security review"). Every limit is a Worker
// var (wrangler.jsonc); these are the defaults, chosen by Opus 5.5.
import { HttpError } from './util.mjs';

export const DAY_MS = 24 * 3600 * 1000;
export const DEFAULTS = {
	MAX_OPEN_JOBS: 3, // unfinished (not done, not failed) at once
	MAX_JOBS_PER_USER_DAY: 10, // per Access user, rolling 24 h
	MAX_JOBS_PER_DAY: 20, // everyone, rolling 24 h
	JOB_TOKEN_BUDGET: 600_000, // LLM tokens (in + out) per job, all calls
	MAX_STORAGE_GB: 40, // uploads in progress + kept sources in R2
	JOB_IDLE_DAYS: 14, // unfinished and untouched: marked failed "expired"
};

export function limit(env, name) {
	const n = Number(env?.[name]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULTS[name];
}

const UNFINISHED = `state NOT IN ('done','failed')`;
/** Sources newer than this still sit in R2 (the 30-day lifecycle rule on tmp/ and the retention purge remove older ones). */
const SOURCE_KEPT_MS = 30 * DAY_MS;

/**
 * The admission rules as one SQL condition, to sit in the WHERE of the INSERT that creates the
 * job: counting and inserting in one statement means two requests at once cannot both slip
 * under a limit. `size` (an upload's bytes) adds the storage rule.
 */
export function admissionSql(env, email, now, size = 0) {
	let sql = `(SELECT COUNT(*) FROM jobs WHERE ${UNFINISHED}) < ?
		AND (SELECT COUNT(*) FROM job_starts WHERE by = ? AND at > ?) < ?
		AND (SELECT COUNT(*) FROM job_starts WHERE at > ?) < ?`;
	const args = [limit(env, 'MAX_OPEN_JOBS'), email, now - DAY_MS, limit(env, 'MAX_JOBS_PER_USER_DAY'), now - DAY_MS, limit(env, 'MAX_JOBS_PER_DAY')];
	if (size) {
		sql += ` AND (SELECT COALESCE(SUM(u.size), 0) FROM uploads u JOIN jobs j ON j.id = u.job WHERE j.created_at > ?) + ? <= ?`;
		args.push(now - SOURCE_KEPT_MS, size, storageCap(env));
	}
	return { sql, args };
}

export const storageCap = (env) => limit(env, 'MAX_STORAGE_GB') * 1024 ** 3;

/** Which rule says no, as an HttpError for the page (the same checks as the SQL, read separately). */
export async function refusal(db, env, email, now, size = 0) {
	const one = async (sql, ...args) => Number((await db.prepare(sql).bind(...args).first())?.n ?? 0);
	const open = await one(`SELECT COUNT(*) AS n FROM jobs WHERE ${UNFINISHED}`);
	if (open >= limit(env, 'MAX_OPEN_JOBS')) {
		return new HttpError(429, `There are already ${open} videos in progress. Finish one (or wait for it to expire after ${limit(env, 'JOB_IDLE_DAYS')} idle days) before starting another.`, 'job_limit');
	}
	const mine = await one('SELECT COUNT(*) AS n FROM job_starts WHERE by = ? AND at > ?', email, now - DAY_MS);
	if (mine >= limit(env, 'MAX_JOBS_PER_USER_DAY')) {
		return new HttpError(429, `You have started ${mine} videos in the last 24 hours, which is the most each person can. Try again tomorrow.`, 'job_limit');
	}
	const all = await one('SELECT COUNT(*) AS n FROM job_starts WHERE at > ?', now - DAY_MS);
	if (all >= limit(env, 'MAX_JOBS_PER_DAY')) {
		return new HttpError(429, `The team has started ${all} videos in the last 24 hours, which is the most for one day. Try again tomorrow.`, 'job_limit');
	}
	if (size) {
		const used = await one('SELECT COALESCE(SUM(u.size), 0) AS n FROM uploads u JOIN jobs j ON j.id = u.job WHERE j.created_at > ?', now - SOURCE_KEPT_MS);
		if (used + size > storageCap(env)) {
			return new HttpError(429, 'The website has no room for another upload right now. Wait for finished videos to clear out, or use a Drive recording or a YouTube link instead.', 'storage_limit');
		}
	}
	return null;
}

/** Bookkeeping statement: one row per started job; it only counts if the job row really landed. */
export function startRowStmt(db, id, email, now) {
	return db.prepare('INSERT INTO job_starts (by, at) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)').bind(email, now, id);
}

/**
 * Unfinished jobs untouched for JOB_IDLE_DAYS become failed ("expired"; no retry, since no
 * failed_stage). Their uploaded source is deleted from R2 and stops counting against storage.
 * Called from the runner heartbeat; one indexed UPDATE, so cheap to run every time.
 */
export async function expireIdle(env, now) {
	const db = env.DB;
	const cutoff = now - limit(env, 'JOB_IDLE_DAYS') * DAY_MS;
	const { results } = await db
		.prepare(
			`UPDATE jobs SET state = 'failed', failed_stage = NULL, error = 'expired', runner = NULL, lease_until = 0, progress = NULL, updated_at = ?
			 WHERE ${UNFINISHED} AND updated_at < ? AND lease_until < ? RETURNING id`,
		)
		.bind(now, cutoff, now)
		.all();
	for (const { id } of results) {
		try {
			const up = await db.prepare('SELECT * FROM uploads WHERE job = ?').bind(id).first();
			if (!up) continue;
			if (!up.done) {
				try {
					await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).abort();
				} catch {
					// already completed, aborted or expired
				}
			}
			await env.MEDIA.delete(up.r2_key);
		} catch (e) {
			// R2 trouble must not strand the rows or stop the other jobs: the row goes regardless,
			// and R2's own lifecycle rule on tmp/ removes what could not be deleted now.
			console.error('expireIdle: R2 cleanup failed', id, e?.message || e);
		}
		try {
			await db.prepare('DELETE FROM uploads WHERE job = ?').bind(id).run();
		} catch (e) {
			console.error('expireIdle: uploads row', id, e?.message || e);
		}
	}
	await db.prepare('DELETE FROM job_starts WHERE at < ?').bind(now - 2 * DAY_MS).run();
	return results.map((r) => r.id);
}
