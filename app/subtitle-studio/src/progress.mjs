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

/** Who the job is waiting on: 'person' (a check), 'computer' (a machine stage nobody holds), or null (working or finished). */
export function waitingOn(job) {
	if (PERSON_WAITS[job.state]) return 'person';
	if (STAGE_WEIGHTS[job.state] && !job.runner) return 'computer';
	return null;
}
