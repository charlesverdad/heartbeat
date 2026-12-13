// One progress bar for the whole job, 0 to 100%. Each machine stage owns a share of the bar sized by how long
// it usually takes (a 90-minute service on the church Mac mini); within a stage the share fills from the
// stage's measured progress (the runner's `progress`, 0..1). Steps that wait on a person own no share: the bar
// stands still there and the page says who it is waiting for. DESIGN.md "Progress" explains the numbers.
// Decided by Opus-5.5, 2026-12-13.

/** Share of the whole bar per machine stage, in percent. They add up to 100. */
export const STAGE_WEIGHTS = Object.freeze({
	fetching: 33, // download + checks + sound + stills: "after the video is downloaded, about a third"
	transcribing: 20,
	resolving: 7,
	translating: 12,
	building: 6,
	rendering: 19,
	delivering: 3,
});

/** Every state in the order a job passes through it. publishing comes after done (an extra, optional step). */
export const ORDER = ['queued', 'uploading', 'fetching', 'transcribing', 'resolving', 'english', 'style', 'translating', 'building', 'check', 'rendering', 'delivering', 'done'];

/** States where the job waits for a person, with what the page says. */
export const PERSON_WAITS = Object.freeze({
	english: 'Waiting for you to check the English',
	style: 'Waiting for you to choose the languages and the style',
	check: 'Waiting for you to check the subtitles and send',
});

/** The bar (0..1) before `state` starts: the shares of every machine stage before it. */
export function startOf(state) {
	const at = ORDER.indexOf(state);
	if (at < 0) return 0;
	let sum = 0;
	for (const s of ORDER.slice(0, at)) sum += STAGE_WEIGHTS[s] || 0;
	return sum / 100;
}

/**
 * The whole job's progress, 0..1. A failed job stands where its failed stage started; done and publishing are full.
 * `progress` is the current stage's own 0..1 (null when unknown: the bar then stands at the stage's start).
 */
export function overall(job) {
	if (!job) return 0;
	if (job.state === 'done' || job.state === 'publishing') return 1;
	const state = job.state === 'failed' ? job.failed_stage : job.state;
	const start = startOf(state);
	const w = (STAGE_WEIGHTS[state] || 0) / 100;
	const p = job.state !== 'failed' && typeof job.progress === 'number' ? Math.min(Math.max(job.progress, 0), 1) : 0;
	return Math.round((start + w * p) * 1000) / 1000;
}

/** A runner holds the job: named, and its lease has not run out (a job row without lease_until counts as held). */
export function held(job, now = Date.now()) {
	return !!job.runner && (job.lease_until == null || job.lease_until >= now);
}

/** Who the job is waiting on: 'person' (a check), 'computer' (a machine stage nobody holds), or null (working or finished). */
export function waitingOn(job, now = Date.now()) {
	if (PERSON_WAITS[job.state]) return 'person';
	if (STAGE_WEIGHTS[job.state] && !held(job, now)) return 'computer';
	return null;
}

/**
 * Why a machine stage nobody holds is waiting, for the job page (null when it is not waiting on a computer).
 * home: the runners row of the job's home ({name, last_seen, revoked}) or null; online: the runners online now.
 *   {reason:'home', home}                  the computer with the video's files is on: it will take it
 *   {reason:'home_quiet', home, revoked, takeover_at, others}  that computer is quiet or removed; after
 *                                          takeover_at any computer may take it (others: one is on now)
 *   {reason:'busy'}                        computers are on but none has taken it yet (busy, or low on disk)
 *   {reason:'none'}                        no church computer is on
 */
export function waitReason(job, home, online, now, homeStaleMs) {
	if (waitingOn(job, now) !== 'computer') return null;
	const others = online.filter((r) => r.name !== job.home).length > 0;
	if (job.state !== 'fetching' && job.home && home) {
		const revoked = !!home.revoked;
		const takeover = revoked ? now : (home.last_seen || 0) + homeStaleMs;
		const homeOnline = !revoked && online.some((r) => r.name === job.home);
		if (homeOnline) return { reason: 'home', home: job.home };
		// Quiet (or removed): until takeover_at only it may take the job; after that anyone, so with another
		// computer on it is just waiting its turn, and with none it still says why.
		if (takeover > now || !others) return { reason: 'home_quiet', home: job.home, revoked, takeover_at: takeover, others };
		return { reason: 'busy' };
	}
	return online.length ? { reason: 'busy' } : { reason: 'none' };
}
