// Plain-words status for the console: what the numbers mean to a volunteer. Pure, so it is unit tested.

export const QUIET_DB = -50; // below this the input is silent
export const LOUD_DB = -3; // above this it clips

/**
 * How the sound looks. `peakDb` is the loudest level in the last minute (null: nothing measured yet).
 * Returns { key, text, ok } where key is none | quiet | good | loud.
 */
export function soundState(peakDb) {
	if (peakDb === null || peakDb === undefined) return { key: 'none', text: 'Checking…', ok: false };
	if (peakDb < QUIET_DB) return { key: 'quiet', text: 'No sound yet', ok: false };
	if (peakDb > LOUD_DB) return { key: 'loud', text: 'Too loud', ok: false };
	return { key: 'good', text: 'Sounds good', ok: true };
}

/** "About 2 seconds behind the speaker" for a median lag in seconds (null: none yet). */
export function lagText(sec) {
	if (sec === null || sec === undefined || !Number.isFinite(sec)) return { text: 'Waiting for the first sentence', chip: '' };
	const n = Math.max(1, Math.round(sec));
	const text = `About ${n} second${n === 1 ? '' : 's'} behind the speaker`;
	return { text, chip: sec <= 4 ? 'Normal' : sec <= 8 ? 'A little slow' : 'Slow' };
}

/** m:ss, or h:mm:ss from an hour on. */
export function clock(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Internet, from the publisher socket's state text. */
export function netState(connText) {
	if (connText === 'connected') return { text: 'Connected', chip: 'Normal', bad: false };
	if (/took over/.test(connText)) return { text: 'Another operator page took over this room', chip: 'Problem', bad: true };
	if (/connecting|reconnecting/.test(connText)) return { text: 'Reconnecting…', chip: 'Problem', bad: true };
	return { text: 'Not connected', chip: 'Problem', bad: true };
}

/** What to say next to the Start button. `have`: { sound: bool|null, dests: number, langs: number }. */
export function readiness({ sound, dests, langs }) {
	const problems = [];
	if (sound !== true) problems.push('Check the sound');
	if (!dests) problems.push('Choose where captions show');
	if (!langs) problems.push('Choose a language');
	return problems.length ? { ok: false, text: problems.join(' · ') } : { ok: true, text: 'All checks look good' };
}

/** "Tiếng Việt and فارسی" style list: names joined with commas and "and". */
export function joinNames(names) {
	if (names.length <= 1) return names.join('');
	return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Plain sentence for what is live, e.g. "Showing on the projector and on phones, in X and Y." */
export function liveSentence(places, langNames) {
	const where = places.length ? `Showing ${joinNames(places)}` : 'Captioning';
	return `${where}${langNames.length ? `, in ${joinNames(langNames)}` : ''}. You can leave this running.`;
}
