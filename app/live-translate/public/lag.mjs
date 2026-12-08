// Small pure helpers shared by the operator page and the tests.

/** Percentile (0–100) of a numeric array, nearest-rank. Returns null for an empty array. */
export function percentile(values, p) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil((p / 100) * sorted.length);
	return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * How far behind the speaker a final result arrived, in ms.
 * offsetTicks/durationTicks are Azure's 100-ns ticks from the start of the audio stream;
 * streamStartMs is performance.now() when audio started flowing.
 */
export function finalLagMs(nowMs, streamStartMs, offsetTicks, durationTicks) {
	const spokenEndMs = streamStartMs + (offsetTicks + durationTicks) / 1e4;
	return Math.max(0, Math.round(nowMs - spokenEndMs));
}

export function isUuid(s) {
	return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
}
