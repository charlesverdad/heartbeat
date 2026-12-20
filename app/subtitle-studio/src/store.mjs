// Job state machine and the D1 operations that must be atomic.
//
// Two rules carry the whole design:
//  - A runner's write counts only if it carries the job's current epoch (bumped on every
//    claim), so a runner that stalled, lost its lease and woke up cannot overwrite anything.
//  - A person's edit counts only if it was made against the text that is there now (its
//    base hash), so an edit can never land on a line that changed underneath it.

import { HttpError, textHash, randomId } from './util.mjs';
import { refusePurged } from './retention.mjs';
import { overall, waitingOn, held } from './progress.mjs';
import { rewindOptions } from './steps.mjs';
import { nameLike, MAX_EVERYWHERE } from '../public/video/commonwords.js';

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

/**
 * 0.6 (thin runner): two stages are done in two parts by two holders. A job enters the stage at its
 * first phase (data.phase unset); a holder's ok:true on any but the last phase moves it to the next
 * phase of the same stage. resolving: the church computer listens again, then the server asks the AI.
 * building: the server builds the cues and the .ass, then the church computer makes the test
 * pictures and clip. Every other machine stage has one holder: translating is the server's.
 */
export const PHASES = { resolving: ['listen', 'think'], building: ['think', 'preview'] };
export const RUNNER_PHASE = { resolving: 'listen', building: 'preview' };
export const SERVER_ONLY = ['translating'];
export const phaseOf = (job) => job?.data?.phase ?? PHASES[job?.state]?.[0] ?? null;
const PHASE_WORDS = { listen: 'listening again to the unsure lines', think: 'the thinking on the website', preview: 'the test pictures' };
const PH = (col) => `COALESCE(json_extract(${col}, '$.phase'), CASE ${Object.entries(PHASES).map(([st, ph]) => `WHEN state = '${st}' THEN '${ph[0]}'`).join(' ')} END)`;
/** SQL: a job (alias j) a runner may hold in thin mode. */
const RUNNER_OK_SQL = `(j.state NOT IN (${SERVER_ONLY.map((x) => `'${x}'`).join(', ')}) AND (j.state NOT IN (${Object.keys(RUNNER_PHASE).map((x) => `'${x}'`).join(', ')}) OR ${PH('j.data').replace(/state =/g, 'j.state =')} = CASE j.state ${Object.entries(RUNNER_PHASE).map(([st, ph]) => `WHEN '${st}' THEN '${ph}'`).join(' ')} END))`;
/** SQL: a job the server holds in thin mode. */
export const SERVER_OK_SQL = `(state IN (${SERVER_ONLY.map((x) => `'${x}'`).join(', ')}) OR (state IN (${Object.keys(RUNNER_PHASE).map((x) => `'${x}'`).join(', ')}) AND ${PH('data')} <> CASE state ${Object.entries(RUNNER_PHASE).map(([st, ph]) => `WHEN '${st}' THEN '${ph}'`).join(' ')} END))`;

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
export function publicJob(job, now = Date.now()) {
	const { epoch, lease_until, home, ...rest } = job;
	// overall: the whole job's bar, 0..1 (src/progress.mjs); waiting_on: 'person', 'computer' or null.
	// A runner whose lease ran out no longer holds the job, even though its name is still on it.
	return { ...rest, runner: held(job, now) ? job.runner : null, waiting_for_runner: MACHINE.includes(job.state) && !held(job, now), overall: overall(job), waiting_on: waitingOn(job, now), rewind: rewindOptions(job) };
}

export async function getJob(db, id) {
	const row = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first();
	if (!row) throw new HttpError(404, 'no such job');
	return parseJob(row);
}

// ---------------------------------------------------------------- runner side

/** A runner not heard from for this long no longer counts as holding a job's files. */
export const HOME_STALE_MS = 10 * 60_000;

/**
 * Atomically claim the oldest claimable job. One statement, so two runners can't both win.
 * heavyOk=false limits the claim to network-bound stages (translation, delivery).
 * Affinity: fetching sets the job's home (the runner whose disk holds the files); later stages
 * go to that runner, or to anyone once it has not been seen for HOME_STALE_MS.
 */
export async function claim(db, runner, { heavyOk, now, thin = false }) {
	const states = heavyOk ? MACHINE : MACHINE.filter((s) => !HEAVY.includes(s));
	// thin (0.6): the server's stages and phases (src/server/engine.mjs) are never handed to a runner.
	const only = thin ? ` AND ${RUNNER_OK_SQL}` : '';
	const row = await db
		.prepare(
			`UPDATE jobs SET runner = ?, epoch = epoch + 1, lease_until = ?, updated_at = ?,
			   home = CASE WHEN state = 'fetching' THEN ? ELSE home END
			 WHERE id = (SELECT j.id FROM jobs j WHERE j.state IN (${inList(states)}) AND j.lease_until < ?${only}
			     AND (j.state = 'fetching' OR j.home IS NULL OR j.home = ?
			          OR NOT EXISTS (SELECT 1 FROM runners r WHERE r.name = j.home AND r.revoked = 0 AND r.last_seen > ?))
			   ORDER BY j.created_at LIMIT 1)
			   AND lease_until < ?
			 RETURNING *`,
		)
		.bind(runner, now + LEASE_MS, now, runner, ...states, now, runner, now - HOME_STALE_MS, now)
		.first();
	return parseJob(row);
}

export async function renew(db, id, runner, epoch, now, ms = LEASE_MS) {
	const r = await db
		.prepare(`UPDATE jobs SET lease_until = ? WHERE id = ? AND runner = ? AND epoch = ? AND state IN (${inList(MACHINE)})`)
		.bind(now + ms, id, runner, epoch, ...MACHINE)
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

/**
 * The fence as SQL, for the write statements themselves: true only while this runner still
 * holds the job at this epoch. fenced() above is an early, friendlier check; correctness
 * rests on this, because a lease can be lost between the read and the write.
 */
export function fenceSql(job, states = MACHINE) {
	return {
		sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND runner = ? AND epoch = ? AND state IN (${inList(states)}))`,
		args: [job.id, job.runner, job.epoch, ...states],
	};
}

export const staleEpoch = () => new HttpError(409, 'lease lost', 'stale_epoch');

/**
 * Run a runner's multi-row write in fenced chunks. Each chunk is one transaction that starts
 * with a probe row-change on the job: 0 changes means the fence failed, and the chunk's other
 * statements (which carry the same fence) wrote nothing. `make(fence)` builds a chunk's statements.
 */
async function fencedBatches(db, job, states, now, chunks) {
	const f = fenceSql(job, states);
	const out = [];
	for (const make of chunks) {
		const probe = db.prepare(`UPDATE jobs SET updated_at = ? WHERE id = ? AND ${f.sql}`).bind(now, job.id, ...f.args);
		const rs = await db.batch([probe, ...make(f)]);
		if (!rs[0].meta.changes) throw staleEpoch();
		out.push(rs.slice(1));
	}
	return out;
}

/** Add LLM tokens to the job's persistent total, only while this runner still holds it. Returns the new total. */
export async function addUsage(db, job, tokens) {
	const f = fenceSql(job);
	const row = await db
		.prepare(`UPDATE jobs SET tokens_used = tokens_used + ? WHERE id = ? AND ${f.sql} RETURNING tokens_used`)
		.bind(tokens, job.id, ...f.args)
		.first();
	if (!row) throw staleEpoch();
	return row.tokens_used;
}

// 4 since 0.5.2: translation runs its languages and parts side by side (each call still reserves its tokens).
export const LLM_MAX_INFLIGHT = 4;
export const LLM_RESERVATION_TTL_MS = 12 * 60_000; // longer than a streamed call may run (llm.mjs TOTAL_MS)

/**
 * Settle reservations older than the TTL at their full cost (the Worker that held them may have
 * died while Azure was billing). One transaction, so a row is charged once and removed once.
 */
export async function sweepLlm(db, jobId, now) {
	const cutoff = now - LLM_RESERVATION_TTL_MS;
	await db.batch([
		db.prepare(`UPDATE jobs SET tokens_used = tokens_used + (SELECT COALESCE(SUM(tokens), 0) FROM llm_reservations WHERE job = ? AND created_at <= ?) WHERE id = ?`).bind(jobId, cutoff, jobId),
		db.prepare(`DELETE FROM llm_reservations WHERE job = ? AND created_at <= ?`).bind(jobId, cutoff),
	]);
}

/**
 * Reserve `tokens` for one call, in one guarded INSERT: only while this runner holds the job at
 * this epoch, fewer than LLM_MAX_INFLIGHT calls are in flight, and used + reserved + this fits the
 * budget. Returns the reservation id, or the reason it was refused: 'stale' | 'busy' | 'budget'.
 */
export async function reserveLlm(db, job, tokens, budget, now) {
	await sweepLlm(db, job.id, now);
	// job.fence: a call a person asked for from a page (0.6 translation choices), held by no runner.
	const f = job.fence || fenceSql(job);
	const live = now - LLM_RESERVATION_TTL_MS;
	const row = await db
		.prepare(
			`INSERT INTO llm_reservations (job, tokens, created_at)
			 SELECT ?, ?, ?
			 WHERE ${f.sql}
			   AND (SELECT COUNT(*) FROM llm_reservations WHERE job = ? AND created_at > ?) < ?
			   AND (SELECT tokens_used FROM jobs WHERE id = ?) + (SELECT COALESCE(SUM(tokens), 0) FROM llm_reservations WHERE job = ? AND created_at > ?) + ? <= ?
			 RETURNING id`,
		)
		.bind(job.id, tokens, now, ...f.args, job.id, live, LLM_MAX_INFLIGHT, job.id, job.id, live, tokens, budget)
		.first();
	if (row) return { id: row.id };
	// Refused: say why (these reads only choose the message; the INSERT above was the decision).
	const cur = await db.prepare(`SELECT runner, epoch, state, tokens_used FROM jobs WHERE id = ?`).bind(job.id).first();
	if (!cur || (!job.fence && (cur.runner !== job.runner || cur.epoch !== job.epoch || !MACHINE.includes(cur.state)))) return { refused: 'stale' };
	const n = (await db.prepare(`SELECT COUNT(*) n FROM llm_reservations WHERE job = ? AND created_at > ?`).bind(job.id, live).first()).n;
	return n >= LLM_MAX_INFLIGHT ? { refused: 'busy' } : { refused: 'budget', used: cur.tokens_used };
}

/**
 * End a reservation: charge `tokens` (actual usage, or the full reservation on a failure that may
 * still have been billed) and drop the row. Keyed by the reservation and the job id only, never by
 * the epoch: a successful upstream call is charged even if the runner lost its lease meanwhile.
 * If the sweep already settled the row at full cost, nothing more is charged. Returns the new total.
 */
export async function settleLlm(db, jobId, resId, tokens) {
	const rs = await db.batch([
		db.prepare(`UPDATE jobs SET tokens_used = tokens_used + ? WHERE id = ? AND EXISTS (SELECT 1 FROM llm_reservations WHERE id = ?)`).bind(tokens, jobId, resId),
		db.prepare(`DELETE FROM llm_reservations WHERE id = ?`).bind(resId),
	]);
	void rs;
	return (await db.prepare(`SELECT tokens_used FROM jobs WHERE id = ?`).bind(jobId).first())?.tokens_used ?? 0;
}

const DATA_MAX = 32_000;

/** `goto` sends a job backwards on ok:true: rendering found text problems, or delivery lost the file. */
const GOTO = { rendering: 'check', delivering: 'rendering' };

/** A runner's stage report: progress, done (advance), or failed. */
/**
 * `data = <snapshot>` for a write that read the job first: the service notes a person saved in the
 * meantime (PUT /notes, which does not bump the epoch) are carried over, never reverted. Two binds.
 */
export const DATA_KEEP_NOTES = `data = CASE WHEN json_extract(data, '$.notes') IS NULL THEN ? ELSE json_set(?, '$.notes', json_extract(data, '$.notes')) END`;

export async function report(db, id, runner, { epoch, stage, ok, progress, error, data, goto, activity }, now, { thin = false } = {}) {
	if (goto !== undefined && (ok !== true || GOTO[stage] !== goto)) throw new HttpError(400, 'goto');
	const job = await fenced(db, id, runner, epoch);
	if (stage !== job.state) throw new HttpError(409, `job is in ${job.state}, not ${stage}`, 'wrong_stage');
	const merged = { ...job.data, ...(data && typeof data === 'object' ? data : {}) };
	// data.now is the live line under the bar ("Downloading: 45%"); it ends with the stage.
	if (ok !== undefined) delete merged.now;
	else if (merged.now !== undefined) merged.now = activityLines(merged.now)[0] ?? null;
	// A real failure is not a pause, even when the job was paused once before.
	if (ok === false) delete merged.paused;
	// A stage asked to run again (src/rewind.mjs) has used up its cache bypass when it finishes. After
	// getting the video again, the job returns to the person step it came from.
	let returnTo = null;
	if (ok === true) {
		if (merged.redo && typeof merged.redo === 'object') {
			const { [stage]: _done, ...rest } = merged.redo;
			if (Object.keys(rest).length) merged.redo = rest;
			else delete merged.redo;
		}
		if (stage === 'transcribing') delete merged.keep_edits;
		if (stage === 'fetching' && merged.return_to !== undefined) {
			if (HUMAN.includes(merged.return_to)) returnTo = merged.return_to;
			delete merged.return_to;
		}
	}
	// Thin mode: the end of a first phase hands the same stage to its other holder.
	let phaseDone = null;
	if (ok === true && goto === undefined) {
		const ph = PHASES[stage];
		const cur = merged.phase ?? ph?.[0];
		if (thin && ph && ph.indexOf(cur) < ph.length - 1) {
			phaseDone = cur;
			merged.phase = ph[ph.indexOf(cur) + 1];
		} else delete merged.phase;
	}
	const mergedText = JSON.stringify(merged);
	if (mergedText.length > DATA_MAX) throw new HttpError(413, 'data too large');

	let sql, args;
	if (phaseDone) {
		sql = `UPDATE jobs SET runner = NULL, lease_until = 0, progress = NULL, ${DATA_KEEP_NOTES}, updated_at = ?`;
		args = [mergedText, mergedText, now];
	} else if (ok === false) {
		sql = `UPDATE jobs SET state = 'failed', failed_stage = ?, error = ?, runner = NULL, lease_until = 0, progress = NULL, ${DATA_KEEP_NOTES}, updated_at = ?`;
		args = [stage, String(error || 'failed').slice(0, 2000), mergedText, mergedText, now];
	} else if (ok === true) {
		const next = goto ?? returnTo ?? NEXT[stage];
		const extra = [];
		const extraArgs = [];
		// Back to checking: the render no longer stands for any revision. (Back to rendering keeps it.)
		if (goto === 'check') extra.push('render_rev = NULL');
		if (stage === 'transcribing') {
			// The runner's guess at the sermon span becomes the starting point a person confirms.
			if (typeof merged.duration === 'number') extra.push('duration = ?'), extraArgs.push(merged.duration);
			const g = merged.span_guess;
			if (Array.isArray(g) && g.length === 2 && job.span_start == null) {
				extra.push('span_start = ?', 'span_end = ?'), extraArgs.push(Number(g[0]), Number(g[1]));
			}
		}
		sql = `UPDATE jobs SET state = ?, failed_stage = NULL, error = NULL, runner = NULL, lease_until = 0, progress = NULL, ${DATA_KEEP_NOTES}, updated_at = ?${extra.map((e) => ', ' + e).join('')}`;
		args = [next, mergedText, mergedText, now, ...extraArgs];
	} else if (progress === undefined) {
		// An activity line alone leaves the bar where it is.
		sql = `UPDATE jobs SET ${DATA_KEEP_NOTES}, updated_at = ?`;
		args = [mergedText, mergedText, now];
	} else {
		const p = typeof progress === 'number' && progress >= 0 && progress <= 1 ? progress : null;
		sql = `UPDATE jobs SET progress = ?, ${DATA_KEEP_NOTES}, updated_at = ?`;
		args = [p, mergedText, mergedText, now];
	}
	// Activity lines go in the same batch, before the update, fenced by the same condition: a runner
	// that lost its lease writes neither. (After an ok/failed update the job has no runner, so the
	// lines must be written first.)
	const lines = activityLines(activity);
	if (ok === true) lines.push(phaseDone ? `Finished ${PHASE_WORDS[phaseDone] || phaseDone}.` : `Finished: ${STAGE_WORDS[stage] || stage}.`);
	if (ok === false) lines.push(`Stopped while ${STAGE_WORDS[stage] || stage}.`);
	const fence = [id, runner, Number(epoch), stage];
	const stmts = lines.map((text) =>
		db
			.prepare(`INSERT INTO job_activity (job, at, stage, text) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND runner = ? AND epoch = ? AND state = ?)`)
			.bind(id, now, stage, text, ...fence),
	);
	stmts.push(db.prepare(`${sql} WHERE id = ? AND runner = ? AND epoch = ? AND state = ?`).bind(...args, ...fence));
	if (lines.length) stmts.push(trimActivity(db, id));
	const rs = await db.batch(stmts);
	if (!rs[lines.length].meta.changes) throw staleEpoch();
	return getJob(db, id);
}

/** How many activity lines a job keeps. */
export const ACTIVITY_KEEP = 50;
const ACTIVITY_MAX = 300;
export const STAGE_WORDS = {
	fetching: 'getting the video',
	transcribing: 'writing out the English',
	resolving: 'looking for misheard words',
	translating: 'translating',
	building: 'checking the subtitles',
	rendering: 'making the video',
	delivering: 'sending it',
	publishing: 'publishing the tracks',
};

/** A report's `activity`: one line or up to 5, plain text, trimmed and capped. Anything else is ignored. */
export function activityLines(activity) {
	const raw = typeof activity === 'string' ? [activity] : Array.isArray(activity) ? activity.slice(0, 5) : [];
	return raw
		.filter((x) => typeof x === 'string')
		.map((x) => x.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, ACTIVITY_MAX))
		.filter(Boolean);
}

const trimActivity = (db, id) =>
	db.prepare(`DELETE FROM job_activity WHERE job = ? AND id NOT IN (SELECT id FROM job_activity WHERE job = ? ORDER BY id DESC LIMIT ${ACTIVITY_KEEP})`).bind(id, id);

/** A line the Worker writes itself (a claim), outside any runner fence. */
export async function addActivity(db, id, stage, text, now) {
	await db.batch([db.prepare('INSERT INTO job_activity (job, at, stage, text) VALUES (?, ?, ?, ?)').bind(id, now, stage, text), trimActivity(db, id)]);
}

/** The job's recent activity, oldest first. */
export async function recentActivity(db, id) {
	const { results } = await db.prepare(`SELECT at, stage, text FROM job_activity WHERE job = ? ORDER BY id DESC LIMIT ${ACTIVITY_KEEP}`).bind(id).all();
	return results.reverse();
}

/** How far (seconds) a line may move and still count as the same line for keeping an edit. */
export const KEEP_EDIT_SECONDS = 3;

/** Replace the job's sentences (transcribing only). Each needs a stable sid. */
export async function putSentences(db, job, sentences, now = Date.now()) {
	if (job.state !== 'transcribing') throw new HttpError(409, 'sentences are set while transcribing');
	if (!Array.isArray(sentences) || sentences.length > 20000) throw new HttpError(400, 'sentences');
	const seen = new Set();
	const rows = [];
	for (const [i, s] of sentences.entries()) {
		if (typeof s.sid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(s.sid) || seen.has(s.sid)) throw new HttpError(400, `bad sid at ${i}`);
		seen.add(s.sid);
		const text = String(s.text ?? '');
		const kind = ['speech', 'song', 'halluc'].includes(s.kind) ? s.kind : 'song'; // unknown kinds are not translated
		rows.push([job.id, s.sid, i, Number(s.start), Number(s.end), kind, text, text, await textHash(text), s.suggest ? JSON.stringify(s.suggest) : null]);
	}
	// "Write the English again, keeping my edits": a person's edit goes back on the new line with the
	// same id when that line starts at about the same time; the new Whisper text becomes its base.
	let kept = 0;
	let lost = 0;
	if (job.data?.keep_edits) {
		const { results: edited } = await db.prepare('SELECT sid, start, text FROM sentences WHERE job = ? AND text != base').bind(job.id).all();
		const { results: last } = await db.prepare(`SELECT sid, author FROM edits WHERE job = ? AND field = 'en' ORDER BY rev, at, rowid`).bind(job.id).all();
		const author = new Map(last.map((e) => [e.sid, e.author]));
		const bySid = new Map(rows.map((r) => [r[1], r]));
		for (const e of edited) {
			if (author.get(e.sid) === AI_AUTHOR) continue; // the AI check runs again on the new English
			const r = bySid.get(e.sid);
			if (r && Math.abs(r[3] - e.start) <= KEEP_EDIT_SECONDS) {
				r[7] = e.text;
				r[8] = await textHash(e.text);
				kept++;
			} else lost++;
		}
	}
	// Every statement carries the fence, so a runner that lost its lease mid-way writes nothing more.
	const chunks = [];
	for (let i = 0; i < Math.max(rows.length, 1); i += 400) {
		chunks.push((f) => [
			...(i === 0 ? [db.prepare(`DELETE FROM sentences WHERE job = ? AND ${f.sql}`).bind(job.id, ...f.args)] : []),
			...rows.slice(i, i + 400).map((r) =>
				db
					.prepare(
						`INSERT INTO sentences (job, sid, idx, start, end, kind, base, text, hash, suggest, rev)
						 SELECT ?,?,?,?,?,?,?,?,?,?,0 WHERE ${f.sql}`,
					)
					.bind(...r, ...f.args),
			),
		]);
	}
	await fencedBatches(db, job, ['transcribing'], now, chunks);
	return { count: sentences.length, kept, lost };
}

/** Who the edits audit names for a fix the AI check applied itself (DESIGN.md "The AI check decides"). */
export const AI_AUTHOR = 'AI';

/**
 * Resolver suggestions, per sid (resolving only), and the fixes the AI was sure of.
 *
 * A fix ({sid, from, text}) goes the way a person's edit does: it lands only if the line is still
 * `from` (the base-hash rule: a line someone changed is never overwritten), the line keeps its
 * original in `base`, and the edits audit records it, by AI_AUTHOR. Undo is an ordinary edit back
 * to `from`. Returns {count, fixed: [sid], conflicts: [sid]}.
 */
export async function putSuggestions(db, job, items, now = Date.now(), fixes = []) {
	if (job.state !== 'resolving') throw new HttpError(409, 'suggestions are set while resolving');
	if (!Array.isArray(items)) throw new HttpError(400, 'items');
	if (!Array.isArray(fixes) || fixes.length > 5000) throw new HttpError(400, 'fixes');
	const clean = [];
	for (const fx of fixes) {
		if (!fx || typeof fx.sid !== 'string' || typeof fx.from !== 'string' || typeof fx.text !== 'string') throw new HttpError(400, 'fix');
		const text = fx.text.replace(/\s+/g, ' ').trim();
		if (!text || text.length > 2000 || text === fx.from) throw new HttpError(400, 'fix text');
		clean.push({ sid: fx.sid, text, hash: await textHash(text), base: await textHash(fx.from) });
	}
	const fixed = [];
	const conflicts = [];
	for (let i = 0; i < clean.length; i += 200) {
		const part = clean.slice(i, i + 200);
		const [rs] = await fencedBatches(db, job, ['resolving'], now, [
			(f) => [
				db.prepare(`UPDATE jobs SET rev = rev + 1 WHERE id = ? AND ${f.sql}`).bind(job.id, ...f.args),
				...part.flatMap((fx) => [
					db
						.prepare(`UPDATE sentences SET text = ?, hash = ?, rev = (SELECT rev FROM jobs WHERE id = ?) WHERE job = ? AND sid = ? AND hash = ? AND kind = 'speech' AND ${f.sql}`)
						.bind(fx.text, fx.hash, job.id, job.id, fx.sid, fx.base, ...f.args),
					db
						.prepare(
							`INSERT INTO edits (job, sid, field, text, base_hash, rev, author, at)
							 SELECT ?, ?, 'en', ?, ?, j.rev, ?, ? FROM jobs j
							 WHERE j.id = ? AND ${f.sql} AND EXISTS (SELECT 1 FROM sentences s WHERE s.job = j.id AND s.sid = ? AND s.rev = j.rev AND s.hash = ?)`,
						)
						.bind(job.id, fx.sid, fx.text, fx.base, AI_AUTHOR, now, job.id, ...f.args, fx.sid, fx.hash),
				]),
			],
		]);
		part.forEach((fx, k) => (rs[1 + 2 * k].meta.changes ? fixed : conflicts).push(fx.sid));
	}
	const chunks = [];
	for (let i = 0; i < Math.max(items.length, 1); i += 400) {
		chunks.push((f) =>
			items
				.slice(i, i + 400)
				.map((it) =>
					db
						.prepare(`UPDATE sentences SET suggest = ? WHERE job = ? AND sid = ? AND ${f.sql}`)
						.bind(it.suggest == null ? null : JSON.stringify(it.suggest), job.id, String(it.sid), ...f.args),
				),
		);
	}
	await fencedBatches(db, job, ['resolving'], now, chunks);
	return { count: items.length, fixed, conflicts };
}

/**
 * "Run the AI check again" (English check only): back to resolving, for any runner (the next claim
 * bumps the epoch). What a person changed stays, and the runner leaves those lines alone (their text
 * is no longer their base). Suggestions on untouched lines are dropped: the new check replaces them.
 */
export async function recheck(db, id, now, { thin = false } = {}) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (job.state !== 'english') throw new HttpError(409, job.state === 'style' ? 'go back to the English check first' : `the AI check can only run again during the English check (the video is ${job.state})`, 'wrong_state');
	const rs = await db.batch([
		// Thin mode: the second listen is kept from the first time; only the AI part runs again.
		db.prepare(`UPDATE jobs SET state = 'resolving', runner = NULL, lease_until = 0, rev = rev + 1, updated_at = ?, data = ${thin ? `json_set(COALESCE(data, '{}'), '$.phase', 'think')` : `json_remove(COALESCE(data, '{}'), '$.phase')`} WHERE id = ? AND state = 'english'`).bind(now, id),
		db.prepare(`UPDATE sentences SET suggest = NULL WHERE job = ? AND text = base AND kind = 'speech' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state = 'resolving' AND runner IS NULL)`).bind(id, id),
	]);
	if (!rs[0].meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	return getJob(db, id);
}

/** States in which the languages and the subtitle look may be chosen ahead of the style step. */
export const CHOICE_STATES = ['fetching', 'transcribing', 'resolving', 'english', 'style'];

/**
 * "While you wait": keep the person's choice of languages and look now. Only the style and langs
 * columns change, never the runner, lease or epoch, so a running stage is not disturbed; translating
 * and rendering read them when they are claimed, so the last choice made is the one used.
 */
export async function saveChoices(db, id, style, now) {
	const langs = style.subs.map((x) => x.lang);
	const r = await db
		.prepare(`UPDATE jobs SET style = ?, langs = ?, updated_at = ? WHERE id = ? AND state IN (${inList(CHOICE_STATES)})`)
		.bind(JSON.stringify(style), JSON.stringify(langs), now, id, ...CHOICE_STATES)
		.run();
	if (!r.meta.changes) {
		const job = await getJob(db, id);
		throw new HttpError(409, `the languages are fixed once translating starts (the video is ${job.state})`, 'wrong_state');
	}
	return getJob(db, id);
}

export const NOTES_MAX = 1000;

/**
 * Names the AI check should know (job.data.notes): speakers, people and places mentioned. Plain text, set
 * at any time before the job is purged; the AI check reads it when it next runs. Written with json_set; the
 * writes that rewrite data from a snapshot (report, rewind) carry the notes over (DATA_KEEP_NOTES).
 */
export async function saveNotes(db, id, notes, now) {
	refusePurged(await getJob(db, id));
	if (typeof notes !== 'string') throw new HttpError(400, 'notes must be text');
	const text = notes.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
	if (text.length > NOTES_MAX) throw new HttpError(400, `notes: at most ${NOTES_MAX} characters`);
	await db
		.prepare(`UPDATE jobs SET data = json_set(COALESCE(data, '{}'), '$.notes', ?), updated_at = ? WHERE id = ? AND purged_at IS NULL`)
		.bind(text, now, id)
		.run();
	return getJob(db, id);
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
	const rows = [];
	for (const it of items) {
		const text = String(it.text ?? '');
		rows.push([lang, text, rev, await textHash(text), job.id, String(it.sid), String(it.en_hash)]);
	}
	const chunks = [];
	for (let i = 0; i < Math.max(rows.length, 1); i += 400) {
		chunks.push((f) =>
			rows.slice(i, i + 400).map((r) =>
				db
					.prepare(
						`INSERT INTO translations (job, sid, lang, text, en_hash, source, rev, hash)
						 SELECT ?, sid, ?, ?, hash, 'mt', ?, ? FROM sentences WHERE job = ? AND sid = ? AND hash = ? AND ${f.sql}
						 ON CONFLICT (job, sid, lang) DO UPDATE SET text = excluded.text, en_hash = excluded.en_hash, source = 'mt', rev = excluded.rev, hash = excluded.hash
						 WHERE NOT (translations.source = 'human' AND translations.en_hash = excluded.en_hash)`,
					)
					.bind(job.id, r[0], r[1], r[2], r[3], r[4], r[5], r[6], ...f.args),
			),
		);
	}
	const results = await fencedBatches(db, job, ['translating'], now, chunks);
	const stored = results.flat().reduce((n, r) => n + (r.meta?.changes || 0), 0);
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
 * A translation edit also names the English it was written against (en_hash); if that English
 * has changed since, the whole request is refused, so nobody blesses a translation of old text.
 * An English (or keep/drop) edit while checking sends the job back through translation,
 * which re-translates only the lines whose English changed.
 *
 * Everything lands in ONE batch, and every statement is guarded by the job still being in a
 * state that allows these edits. The state change to 'translating' is the last statement of
 * the same batch, so Send can't slip between an English edit and its re-translation: either
 * the edit batch wins (Send then sees 'translating') or Send wins (the batch writes nothing).
 */
export async function applyEdits(db, id, edits, author, now, { op = null } = {}) {
	if (!Array.isArray(edits) || !edits.length || edits.length > 2000) throw new HttpError(400, 'edits');
	const job = await getJob(db, id);
	refusePurged(job);
	let touchesTranslation = false;
	let touchesEnglish = false;
	for (const e of edits) {
		if (!['en', 'kind', 'fa', 'zh'].includes(e.field)) throw new HttpError(400, 'field');
		if (typeof e.sid !== 'string' || typeof e.text !== 'string' || e.text.length > 2000) throw new HttpError(400, 'edit');
		if (typeof e.base_hash !== 'string') throw new HttpError(400, 'base_hash');
		if ((e.field === 'en' || e.field === 'kind') && !EN_STATES.includes(job.state)) throw new HttpError(409, `can't change the English while ${job.state}`, 'locked');
		if ((e.field === 'fa' || e.field === 'zh') && job.state !== 'check') throw new HttpError(409, `can't change a translation while ${job.state}`, 'locked');
		if ((e.field === 'fa' || e.field === 'zh') && !(job.langs || []).includes(e.field)) throw new HttpError(400, 'lang not in this job');
		if (e.field === 'kind' && !['speech', 'dropped'].includes(e.text)) throw new HttpError(400, 'kind');
		if (e.field === 'fa' || e.field === 'zh') {
			if (typeof e.en_hash !== 'string') throw new HttpError(400, 'en_hash');
			const cur = await db.prepare('SELECT hash FROM sentences WHERE job = ? AND sid = ?').bind(id, e.sid).first();
			if (cur?.hash !== e.en_hash) throw new HttpError(409, `the English of ${e.sid} has changed since you translated it`, 'conflict');
			touchesTranslation = true;
		} else touchesEnglish = true;
	}
	// A request with a translation edit needs 'check'; English-only edits are fine in english or check.
	const states = touchesTranslation ? ['check'] : EN_STATES;
	const guard = { sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state IN (${inList(states)}))`, args: [id, ...states] };
	const newRev = '(SELECT rev FROM jobs WHERE id = ?)';
	const stmts = [db.prepare(`UPDATE jobs SET rev = rev + 1, updated_at = ? WHERE id = ? AND state IN (${inList(states)}) RETURNING rev`).bind(now, id, ...states)];
	const at = []; // statement index of each edit's UPDATE
	for (const e of edits) {
		const isTr = e.field === 'fa' || e.field === 'zh';
		const text = e.text.replace(/\s+/g, ' ').trim();
		const hash = await textHash(text);
		let update, mark; // mark: how to recognise the row this edit wrote (it carries this request's rev)
		if (e.field === 'en') {
			update = db
				.prepare(`UPDATE sentences SET text = ?, hash = ?, rev = ${newRev} WHERE job = ? AND sid = ? AND hash = ? AND ${guard.sql}`)
				.bind(text, hash, id, id, e.sid, e.base_hash, ...guard.args);
			mark = { col: 'hash', val: hash };
		} else if (e.field === 'kind') {
			// base_hash is the line's English hash: dropping a line someone just edited is a conflict.
			update = db
				.prepare(`UPDATE sentences SET kind = ?, rev = ${newRev} WHERE job = ? AND sid = ? AND hash = ? AND ${guard.sql}`)
				.bind(e.text, id, id, e.sid, e.base_hash, ...guard.args);
			mark = { col: 'kind', val: e.text };
		} else if (e.base_hash === '') {
			// A line with no translation at all (the model never gave one, 0.5.2): a person types the first.
			update = db
				.prepare(
					`INSERT INTO translations (job, sid, lang, text, en_hash, source, rev, hash)
					 SELECT ?, ?, ?, ?, ?, 'human', ${newRev}, ?
					 WHERE (SELECT hash FROM sentences WHERE job = ? AND sid = ?) = ? AND ${guard.sql}
					   AND NOT EXISTS (SELECT 1 FROM translations WHERE job = ? AND sid = ? AND lang = ?)`,
				)
				.bind(id, e.sid, e.field, text, e.en_hash, id, hash, id, e.sid, e.en_hash, ...guard.args, id, e.sid, e.field);
			mark = { col: 'hash', val: hash };
		} else {
			// Against the current translation's hash, and only while the English is the one the
			// person saw; it becomes theirs, tied to that English.
			update = db
				.prepare(
					`UPDATE translations SET text = ?, hash = ?, source = 'human', rev = ${newRev}, en_hash = ?
					 WHERE job = ? AND sid = ? AND lang = ? AND hash = ?
					   AND (SELECT hash FROM sentences WHERE job = ? AND sid = ?) = ? AND ${guard.sql}`,
				)
				.bind(text, hash, id, e.en_hash, id, e.sid, e.field, e.base_hash, id, e.sid, e.en_hash, ...guard.args);
			mark = { col: 'hash', val: hash };
		}
		at.push(stmts.length);
		stmts.push(update);
		// The audit row exists only if the edit's row carries this request's revision.
		const table = isTr ? 'translations' : 'sentences';
		const where = `s.job = j.id AND s.sid = ? ${isTr ? 'AND s.lang = ?' : ''} AND s.rev = j.rev AND s.${mark.col} = ?`;
		stmts.push(
			db
				.prepare(
					`INSERT INTO edits (job, sid, field, text, base_hash, rev, author, at, op)
					 SELECT ?,?,?,?,?, j.rev, ?, ?, ? FROM jobs j WHERE j.id = ? AND ${guard.sql} AND EXISTS (SELECT 1 FROM ${table} s WHERE ${where})`,
				)
				.bind(id, e.sid, e.field, e.text, e.base_hash, author, now, op, id, ...guard.args, e.sid, ...(isTr ? [e.field] : []), mark.val),
		);
	}
	if (touchesEnglish) {
		// Only if some English line carries this request's revision, i.e. an edit really landed.
		stmts.push(
			db
				.prepare(
					`UPDATE jobs SET state = 'translating', runner = NULL, lease_until = 0, updated_at = ?
					 WHERE id = ? AND state = 'check' AND EXISTS (SELECT 1 FROM sentences s WHERE s.job = jobs.id AND s.rev = jobs.rev)`,
				)
				.bind(now, id),
		);
	}
	const rs = await db.batch(stmts);
	const bumped = rs[0].results?.[0];
	if (!bumped) {
		const cur = await getJob(db, id);
		throw new HttpError(409, `can't change the text while ${cur.state}`, 'locked');
	}
	const applied = [];
	const conflicts = [];
	for (const [i, e] of edits.entries()) {
		if (rs[at[i]].meta.changes) {
			applied.push(e.sid);
			continue;
		}
		const cur =
			e.field === 'fa' || e.field === 'zh'
				? await db.prepare('SELECT text, hash FROM translations WHERE job = ? AND sid = ? AND lang = ?').bind(id, e.sid, e.field).first()
				: await db.prepare('SELECT text, hash, kind FROM sentences WHERE job = ? AND sid = ?').bind(id, e.sid).first();
		conflicts.push({ sid: e.sid, field: e.field, current: cur || null });
	}
	return { rev: bumped.rev, applied, conflicts };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The lines a whole-word, case-insensitive find touches in the English of speech lines. */
async function replacePlan(db, id, find, replace) {
	const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(find)}(?![\\p{L}\\p{N}])`, 'giu');
	const { results } = await db.prepare(`SELECT sid, idx, start, text, hash FROM sentences WHERE job = ? AND kind = 'speech' ORDER BY idx`).bind(id).all();
	const edits = [];
	let count = 0;
	for (const s of results) {
		const n = (s.text.match(re) || []).length;
		if (!n) continue;
		count += n;
		edits.push({ sid: s.sid, field: 'en', text: s.text.replace(re, replace), base_hash: s.hash, before: s.text, start: s.start });
	}
	return { edits, count };
}

function cleanPair(find, replace) {
	find = String(find || '').trim();
	replace = String(replace ?? '').trim();
	if (!find || find.length > 100 || replace.length > 100) throw new HttpError(400, 'find/replace');
	return [find, replace];
}

/**
 * "Change it everywhere" (0.5.2 rules, DESIGN.md "Change it everywhere, safely"). The page first asks
 * for a preview (count and sample lines), then sends `confirm` = the count it showed, so a change is
 * never applied to more lines than the person saw. Only name-like words (src: public/video/commonwords.js)
 * may go on the church word list. The edits carry an op id, so the whole change can be undone.
 */
export async function previewReplace(db, id, find, replace) {
	[find, replace] = cleanPair(find, replace);
	const { edits, count } = await replacePlan(db, id, find, replace);
	return {
		count,
		lines: edits.length,
		name_like: nameLike(find, replace),
		max: MAX_EVERYWHERE,
		sample: edits.slice(0, 3).map((e) => ({ sid: e.sid, start: e.start, before: e.before, after: e.text })),
	};
}

export async function replaceAll(db, id, find, replace, { remember, confirm, author, now }) {
	[find, replace] = cleanPair(find, replace);
	const job = await getJob(db, id);
	refusePurged(job);
	if (!EN_STATES.includes(job.state)) throw new HttpError(409, `can't change the English while ${job.state}`, 'locked');
	if (remember && !nameLike(find, replace)) {
		throw new HttpError(400, `“${find}” → “${replace}” is ordinary English, not a name or a church word: it can't go on the word list`, 'common_word');
	}
	const { edits, count } = await replacePlan(db, id, find, replace);
	// Pages from before 0.5.2 send no confirm: they are refused, so a stale page can't change a whole sermon.
	if (confirm !== count) throw new HttpError(409, `“${find}” is in ${count} places now: look at the preview again (reload the page if this keeps happening)`, 'confirm_count');
	const op = randomId();
	let out = { rev: job.rev, applied: [], conflicts: [] };
	if (edits.length) out = await applyEdits(db, id, edits.map(({ before, start, ...e }) => e), author, now, { op });
	if (out.applied.length) {
		await db
			.prepare('INSERT INTO replaces (op, job, find, replace, author, at, lines) VALUES (?,?,?,?,?,?,?)')
			.bind(op, id, find, replace, author, now, out.applied.length)
			.run();
	}
	if (remember && replace) {
		await db.prepare('INSERT OR IGNORE INTO words (from_text, to_text, added_by, at) VALUES (?,?,?,?)').bind(find, replace, author, now).run();
	}
	return { ...out, count, op: out.applied.length ? op : null };
}

/** The op key of a replace from before 0.5.2: its English edits share (author, at). */
const legacyOp = (author, at) => `legacy:${at}:${author}`;

/**
 * Every "change it everywhere" on this job, newest first: those recorded since 0.5.2, and older ones
 * recognised as more than one English edit by one person at the same instant.
 */
export async function listReplaces(db, id) {
	const { results: ops } = await db.prepare('SELECT op, find, replace, author, at, lines, undone_at, undone_by FROM replaces WHERE job = ? ORDER BY at DESC').bind(id).all();
	const { results: old } = await db
		.prepare(
			`SELECT author, at, COUNT(*) AS lines, MIN(sid) AS first FROM edits
			 WHERE job = ? AND field = 'en' AND op IS NULL AND author != ?
			 GROUP BY author, at HAVING COUNT(*) > 1 ORDER BY at DESC`,
		)
		.bind(id, AI_AUTHOR)
		.all();
	const known = new Set(ops.map((o) => o.op));
	const legacy = old
		.map((o) => ({ op: legacyOp(o.author, o.at), find: null, replace: null, author: o.author, at: o.at, lines: o.lines, legacy: true }))
		.filter((o) => !known.has(o.op));
	// A legacy replace that was undone has a replaces row (with the legacy key) saying so.
	return [...ops.map((o) => ({ ...o, legacy: o.op.startsWith('legacy:') })), ...legacy].sort((a, b) => b.at - a.at);
}

/**
 * Undo one "change it everywhere": each line goes back to the text it had just before, but only if
 * nobody has changed it since (its English is still what the replace wrote, and no later English edit).
 * Those that were changed since are listed for a person. Undone lines are ordinary English edits, so a
 * line's translation follows the usual rule (re-translated when the English changes).
 */
export async function undoReplace(db, id, op, author, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (!EN_STATES.includes(job.state)) throw new HttpError(409, 'go back to the English check first (Go back, or do a step again)', 'locked');
	let rows;
	if (op.startsWith('legacy:')) {
		const m = /^legacy:(\d+):(.+)$/.exec(op);
		if (!m) throw new HttpError(404, 'no such change');
		({ results: rows } = await db.prepare(`SELECT id, sid, text FROM edits WHERE job = ? AND field = 'en' AND op IS NULL AND at = ? AND author = ?`).bind(id, Number(m[1]), m[2]).all());
		if (rows.length < 2) throw new HttpError(404, 'no such change');
	} else {
		({ results: rows } = await db.prepare(`SELECT id, sid, text FROM edits WHERE job = ? AND field = 'en' AND op = ?`).bind(id, op).all());
		if (!rows.length) throw new HttpError(404, 'no such change');
	}
	const done = await db.prepare('SELECT undone_at FROM replaces WHERE op = ? AND job = ?').bind(op, id).first();
	if (done?.undone_at) throw new HttpError(409, 'that change was already undone', 'undone');
	const edits = [];
	const changedSince = [];
	for (const r of rows) {
		const cur = await db.prepare('SELECT text, hash, base, start FROM sentences WHERE job = ? AND sid = ?').bind(id, r.sid).first();
		const later = await db.prepare(`SELECT 1 FROM edits WHERE job = ? AND sid = ? AND field = 'en' AND id > ? LIMIT 1`).bind(id, r.sid, r.id).first();
		const norm = (t) => String(t).replace(/\s+/g, ' ').trim();
		if (!cur || later || norm(cur.text) !== norm(r.text)) {
			changedSince.push({ sid: r.sid, start: cur?.start ?? null, text: cur?.text ?? null });
			continue;
		}
		const prev = await db.prepare(`SELECT text FROM edits WHERE job = ? AND sid = ? AND field = 'en' AND id < ? ORDER BY id DESC LIMIT 1`).bind(id, r.sid, r.id).first();
		edits.push({ sid: r.sid, field: 'en', text: prev ? prev.text : cur.base, base_hash: cur.hash });
	}
	let out = { rev: job.rev, applied: [], conflicts: [] };
	if (edits.length) out = await applyEdits(db, id, edits, author, now, { op: `undo:${op}`.slice(0, 200) });
	for (const c of out.conflicts) changedSince.push({ sid: c.sid, start: null, text: c.current?.text ?? null });
	const r = await db.prepare('UPDATE replaces SET undone_at = ?, undone_by = ? WHERE op = ? AND job = ?').bind(now, author, op, id).run();
	if (!r.meta.changes) {
		const m = /^legacy:(\d+):(.+)$/.exec(op);
		await db
			.prepare('INSERT INTO replaces (op, job, find, replace, author, at, lines, undone_at, undone_by) VALUES (?,?,?,?,?,?,?,?,?)')
			.bind(op, id, '', '', m ? m[2] : author, m ? Number(m[1]) : now, rows.length, now, author)
			.run();
	}
	return { restored: out.applied, changed_since: changedSince };
}

/** A person finishes a step. `from` must be the current state, so a double click is harmless. */
export async function advance(db, id, from, body, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (job.state !== from) throw new HttpError(409, `job is in ${job.state}`, 'wrong_state');
	if (from === 'english') {
		if (job.span_start == null || job.span_end == null || job.span_end <= job.span_start || job.data?.span_open) throw new HttpError(400, 'set where the sermon starts and ends first');
		await setState(db, id, from, 'style', now);
	} else if (from === 'style') {
		const style = body.style;
		const langs = style.subs.map((s) => s.lang);
		const r = await db
			.prepare(`UPDATE jobs SET state = 'translating', style = ?, langs = ?, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'style'`)
			.bind(JSON.stringify(style), JSON.stringify(langs), now, id)
			.run();
		if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	} else if (from === 'check') {
		await requireTranslated(db, job);
		// The state guard is what makes this race-free: an English edit moves the job out of
		// 'check' in its own batch, so whichever of the two wins, the other changes nothing.
		const r = await db
			.prepare(`UPDATE jobs SET state = 'rendering', render_rev = rev, data = json_set(COALESCE(data, '{}'), '$.publish_tracks', json(?)), runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'check'`)
			.bind(body.publish_tracks ? 'true' : 'false', now, id)
			.run();
		if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	} else {
		throw new HttpError(400, 'from');
	}
	return getJob(db, id);
}

/**
 * Sending needs every speech line in the span translated for today's English. (Not
 * data.qa.issues: those can be stale after a translation edit, and the render re-checks.)
 */
async function requireTranslated(db, job) {
	const todo = await translationTodo(db, job);
	const missing = Object.values(todo).reduce((n, xs) => n + xs.length, 0);
	if (missing) throw new HttpError(409, `${missing} lines still need translating`, 'untranslated');
}

async function setState(db, id, from, to, now) {
	const r = await db.prepare('UPDATE jobs SET state = ?, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = ? AND purged_at IS NULL').bind(to, now, id, from).run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
}

/**
 * Pause: the machine stage stops now and waits for Resume. The job sits as failed with data.paused
 * (so every page and list that knows "stopped" works unchanged), the runner and lease are cleared
 * and the epoch goes up, so the running stage loses its lease at its next renew or write. Nothing
 * done so far is thrown away; Resume starts the same stage again (the runner's cache keeps its files).
 */
export async function pause(db, id, by, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (!MACHINE.includes(job.state)) throw new HttpError(409, 'only work in progress can be paused', 'wrong_state');
	// Only its own keys change (json_set), so a report or a notes save landing meanwhile is kept.
	const r = await db
		.prepare(
			`UPDATE jobs SET state = 'failed', failed_stage = state, error = 'Paused', runner = NULL, lease_until = 0, epoch = epoch + 1, progress = NULL,
			 data = json_remove(json_set(COALESCE(data, '{}'), '$.paused', json(?)), '$.now'), updated_at = ?
			 WHERE id = ? AND state = ? AND epoch = ?`,
		)
		.bind(JSON.stringify({ at: now, by }), now, id, job.state, job.epoch)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	await addActivity(db, id, job.state, `Paused (by ${by}).`, now);
	return getJob(db, id);
}

/** Resume a paused job: the stage it was paused in starts again. */
export async function resume(db, id, by, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (job.state !== 'failed' || !job.data?.paused || !MACHINE.includes(job.failed_stage)) throw new HttpError(409, 'this video is not paused', 'wrong_state');
	const r = await db
		.prepare(`UPDATE jobs SET state = failed_stage, failed_stage = NULL, error = NULL, runner = NULL, lease_until = 0, data = json_remove(data, '$.paused'), updated_at = ? WHERE id = ? AND state = 'failed' AND epoch = ?`)
		.bind(now, id, job.epoch)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	await addActivity(db, id, job.failed_stage, `Resumed (by ${by}).`, now);
	return getJob(db, id);
}

export async function retry(db, id, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (job.state !== 'failed' || !MACHINE.includes(job.failed_stage)) throw new HttpError(409, 'only a failed job can be retried');
	if (job.data?.paused) return resume(db, id, 'retry', now);
	// A failed render usually means the text is the problem: go back to checking, so a person
	// can fix it and Send again, instead of rendering the same text into the same failure.
	if (job.failed_stage === 'rendering') {
		const r = await db
			.prepare(`UPDATE jobs SET state = 'check', render_rev = NULL, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'failed'`)
			.bind(now, id)
			.run();
		if (!r.meta.changes) throw new HttpError(409, 'state changed', 'wrong_state');
	} else {
		await setState(db, id, 'failed', job.failed_stage, now);
	}
	return getJob(db, id);
}

/** New style after checking or delivery: re-render, without translating again. It is a new
 * revision, so delivery sends a new file instead of finding the old receipt. */
export async function restyle(db, id, style, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (!['check', 'done'].includes(job.state)) throw new HttpError(409, `can't restyle while ${job.state}`);
	const langs = style.subs.map((s) => s.lang);
	if (JSON.stringify([...langs].sort()) !== JSON.stringify([...(job.langs || [])].sort())) {
		throw new HttpError(400, 'a new language needs translating: start from Languages and style');
	}
	if (job.state === 'check') await requireTranslated(db, job); // same rule as Send
	const r = await db
		.prepare(`UPDATE jobs SET style = ?, state = 'rendering', rev = rev + 1, render_rev = rev + 1, runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = ? AND purged_at IS NULL`)
		.bind(JSON.stringify(style), now, id, job.state)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'state changed');
	return getJob(db, id);
}

export async function setSpan(db, id, start, end, now) {
	refusePurged(await getJob(db, id));
	start = Number(start);
	end = Number(end);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new HttpError(400, 'span');
	const r = await db
		.prepare(
			`UPDATE jobs SET span_start = ?, span_end = ?, data = json_remove(data, '$.span_open'), updated_at = ? WHERE id = ? AND state = 'english' AND (duration IS NULL OR ? <= duration + 1)`,
		)
		.bind(start, end, now, id, end)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'the span can only be set while checking the English, inside the recording');
	return getJob(db, id);
}

export async function publishTracks(db, id, now) {
	refusePurged(await getJob(db, id));
	const r = await db
		.prepare(`UPDATE jobs SET state = 'publishing', runner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND state = 'done' AND purged_at IS NULL`)
		.bind(now, id)
		.run();
	if (!r.meta.changes) throw new HttpError(409, 'tracks can be published once the job is done');
	return getJob(db, id);
}
