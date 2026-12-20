// The order of a job's steps, for going back and doing a step again (src/rewind.mjs). No imports, so
// store.mjs can put the choices on every job the page sees.

/** Where each state sits in the pipeline. A failed job sits where it failed. */
export const PLACE = {
	fetching: 0,
	transcribing: 1,
	resolving: 2,
	english: 3,
	style: 4,
	translating: 5,
	building: 6,
	check: 7,
	rendering: 8,
	delivering: 9,
	publishing: 9,
	done: 10,
};

// 'trim' is the English check's state with the sermon's start and end opened again (data.span_open):
// the whole recording is already written out, so a new start or end needs nothing downloaded or heard again.
export const BACK_TO = ['trim', 'english', 'style', 'check'];
export const STEP_WORDS = { trim: 'the sermon start and end', english: 'the English check', style: 'languages and style', check: 'the translation check' };

export function placeOf(job) {
	return PLACE[job.state === 'failed' ? job.failed_stage : job.state];
}

/** What a person can do from here: the steps to go back to and the machine steps to do again. */
export function rewindOptions(job) {
	const at = placeOf(job);
	if (at === undefined || job.purged_at) return { back: [], redo: [] };
	const back = BACK_TO.filter((s) => at > PLACE[s === 'trim' ? 'english' : s]);
	const redo = [];
	if (at >= PLACE.transcribing && job.state !== 'fetching') redo.push('download');
	if (at >= PLACE.english) redo.push('english');
	if (at >= PLACE.check) redo.push('translate');
	if (at >= PLACE.rendering) redo.push('burn');
	return { back, redo };
}

/** After "Download the video again", the person step the job returns to (null: go on as usual). */
export function returnTo(job) {
	const at = placeOf(job);
	if (at >= PLACE.check) return 'check';
	if (at >= PLACE.style) return 'style';
	if (at === PLACE.english) return 'english';
	return null;
}

