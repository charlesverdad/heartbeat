// Going back to an earlier step, and doing a machine step again (DESIGN.md "0.5.2: going back").
//
// Both move the job with one fenced UPDATE: the runner is cleared, the lease ends and the epoch goes
// up, so a stage that is still running loses its lease (its next renew or write gets 409 and the
// runner stops it). A person's edits are never deleted here. Only what depends on the changed step
// is invalidated: the render (render_rev) always, and the revision goes up so a new render is a new
// delivery. Translations are keyed by the English they came from (en_hash), so going back to the
// English re-translates only the lines whose English then changes.

import { HttpError } from './util.mjs';
import { refusePurged } from './retention.mjs';
import { getJob, addActivity, DATA_KEEP_NOTES } from './store.mjs';
import { BACK_TO, STEP_WORDS, rewindOptions, returnTo } from './steps.mjs';

export { BACK_TO, rewindOptions };

async function move(db, job, to, { sets = [], args = [], data = {}, before = [], after = [], line }, now) {
	const d = { ...(job.data || {}) };
	for (const k of ['now', 'redo', 'return_to', 'keep_edits', 'qa', 'phase', 'span_open', 'paused']) delete d[k];
	Object.assign(d, data);
	const stmt = db
		.prepare(
			`UPDATE jobs SET state = ?, runner = NULL, lease_until = 0, epoch = epoch + 1, progress = NULL, failed_stage = NULL, error = NULL,
			 render_rev = NULL, rev = rev + 1, ${DATA_KEEP_NOTES}, updated_at = ?${sets.map((s) => ', ' + s).join('')}
			 WHERE id = ? AND state = ? AND epoch = ? AND purged_at IS NULL`,
		)
		.bind(to, JSON.stringify(d), JSON.stringify(d), now, ...args, job.id, job.state, job.epoch);
	// `before`/`after` statements carry their own guard (they run only once the job has moved: state
	// = to, epoch = the new one), so a lost race changes nothing at all.
	const rs = await db.batch([...before, stmt, ...after]);
	if (!rs[before.length].meta.changes) throw new HttpError(409, 'the job changed while you were choosing: look again', 'wrong_state');
	if (line) await addActivity(db, job.id, to, line, now);
	return getJob(db, job.id);
}

/** Guard for statements that run in the same batch after the move. */
const moved = (job, to) => ({
	sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state = ? AND epoch = ? AND runner IS NULL)`,
	args: [job.id, to, job.epoch + 1],
});

function from(job) {
	return job.state === 'failed' ? `after it stopped while ${job.failed_stage}` : `from ${job.state}`;
}

/** Back to the English check, languages and style, or the translation check. */
export async function goBack(db, id, to, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (!BACK_TO.includes(to)) throw new HttpError(400, 'go back to trim, english, style or check');
	if (!rewindOptions(job).back.includes(to)) throw new HttpError(409, `the video is not past ${STEP_WORDS[to]} yet`, 'wrong_state');
	// The start and end live in the English check's state; span_open sends the page to the picker
	// and holds "Next" on the English until the span is set again (setSpan clears it).
	if (to === 'trim') return move(db, job, 'english', { data: { span_open: true }, line: `Went back to ${STEP_WORDS[to]} (${from(job)}). Every edit is kept.` }, now);
	return move(db, job, to, { line: `Went back to ${STEP_WORDS[to]} (${from(job)}). Every edit is kept.` }, now);
}

export const REDO = ['download', 'english', 'translate', 'burn'];

/**
 * Do one machine step again, bypassing that step's cache on the runner (data.redo[stage]).
 *  - download: fetch the recording again (and its sound and pictures); the English, translations and
 *    edits stay, and the job comes back to the person step it was at (data.return_to).
 *  - english: a new Whisper pass. It replaces the English; with keep_edits, a person's edit is put
 *    back on the line with the same id (when it starts at about the same time). Then the AI check.
 *  - translate: all lines (a person's translations too) or only the untouched ones.
 *  - burn: make the video again with the same text and look.
 */
export async function redo(db, id, what, opts = {}, now) {
	const job = await getJob(db, id);
	refusePurged(job);
	if (!REDO.includes(what)) throw new HttpError(400, 'redo download, english, translate or burn');
	if (!rewindOptions(job).redo.includes(what)) throw new HttpError(409, `that can't be done again while the video is ${job.state}`, 'wrong_state');
	if (what === 'download') {
		const back = returnTo(job);
		return move(db, job, 'fetching', { data: { redo: { fetching: now }, ...(back ? { return_to: back } : {}) }, line: 'Getting the video again (asked for by a person).' }, now);
	}
	if (what === 'english') {
		const keep = !!opts.keep_edits;
		return move(
			db,
			job,
			'transcribing',
			{ data: { redo: { transcribing: now }, keep_edits: keep }, line: `Writing out the English again${keep ? ', keeping edits where the lines still match' : ''} (asked for by a person).` },
			now,
		);
	}
	if (what === 'translate') {
		const all = opts.lines === 'all';
		const g = moved(job, 'translating');
		const del = db.prepare(`DELETE FROM translations WHERE job = ?${all ? '' : ` AND source != 'human'`} AND ${g.sql}`).bind(job.id, ...g.args);
		return move(db, job, 'translating', { after: [del], line: `Translating ${all ? 'every line' : 'the lines nobody changed'} again (asked for by a person).` }, now);
	}
	// burn: the same text and look, a new revision (so a new delivery), the render cache bypassed.
	return move(db, job, 'rendering', { sets: ['render_rev = rev + 1'], data: { redo: { rendering: now } }, line: 'Making the video again (asked for by a person).' }, now);
}
