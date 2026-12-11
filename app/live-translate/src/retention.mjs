// How long what was said is kept. Captions can come from a private meeting, so nothing is kept longer than
// needed (decided by Opus 5.5, 2026-12-12, after old captions were seen days later; Charles asked for about a
// week of session history for review):
//   - The public room (phones, projector) never sends or keeps a line once it is CUE_TTL_MS old, whether or not
//     anything new arrived, and Stop clears the room STOP_GRACE_MS later.
//   - The session log (operator-only, behind Access, for reviewing accuracy) is kept LOG_KEEP_MS.
//   - Alarms do the deleting, so an idle room or log cleans itself.

export const CUE_TTL_MS = 3 * 60 * 60 * 1000; // a long service fits; nothing from an earlier day survives
export const STOP_GRACE_MS = 10 * 60 * 1000;
export const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const LOG_SWEEP_MS = 6 * 60 * 60 * 1000; // how often the log's alarm runs while it holds anything

/** Oldest `at` a room line may have and still be shown or kept. */
export function cutoff(now) {
	return now - CUE_TTL_MS;
}

/** Oldest `at` a session-log line may have and still be kept. */
export function logCutoff(now) {
	return now - LOG_KEEP_MS;
}

/**
 * When a room's alarm should next fire, or null for none.
 * @param {number} now
 * @param {number|null} oldestAt  `at` of the oldest stored line, or null when there are none
 * @param {number|null} purgeAt   when a Stop asked for the room to be cleared, or null
 */
export function nextAlarm(now, oldestAt, purgeAt) {
	const times = [];
	if (oldestAt != null) times.push(oldestAt + CUE_TTL_MS);
	if (purgeAt != null) times.push(purgeAt);
	if (!times.length) return null;
	return Math.max(now + 1000, Math.min(...times));
}

/** True when a requested Stop clear-out is due. */
export function purgeDue(now, purgeAt) {
	return purgeAt != null && now >= purgeAt;
}
