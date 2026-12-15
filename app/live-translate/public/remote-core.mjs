// The remote control's pure parts (no DOM), so node --test can check them.

export function roomName(r) {
	return String(r || '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** One room in the list: whether there is anything to control, and what it is doing. */
export function describeRoom({ pub, live, hidden }) {
	if (!pub) return { what: 'No operator page open', dot: '', usable: false };
	if (live && hidden) return { what: 'Live, hidden from screens', dot: 'live', usable: true };
	if (live) return { what: 'Live', dot: 'live', usable: true };
	return { what: 'Operator page open, not live', dot: 'on', usable: true };
}

/** The level bar, as on the operator page: -60 dB empty, 0 dB full; red near clipping, grey when quiet. */
export function levelBar(db) {
	if (!Number.isFinite(db)) return { pct: 0, cls: 'quiet' };
	return { pct: Math.max(0, Math.min(100, ((db + 60) / 60) * 100)), cls: db > -3 ? 'clip' : db < -50 ? 'quiet' : '' };
}

/** The pill: the same words as the operator page's. */
export function pill(s) {
	if (!s?.running) return s?.starting ? { text: 'Starting…', cls: 'warn' } : { text: 'Not live', cls: '' };
	if (s.paused) return { text: 'Paused: nobody reading', cls: 'warn' };
	if (s.hidden) return { text: 'Hidden from screens', cls: 'warn' };
	return { text: 'Live', cls: 'live' };
}

/** A caption line for the list: what was said, and its first translation (two-way: English when spoken otherwise). */
export function lineText(cue) {
	const tr = cue?.tr && typeof cue.tr === 'object' ? cue.tr : {};
	if (cue?.src && tr[cue.src]) return { said: tr[cue.src], other: cue.en || '' };
	const first = Object.entries(tr).find(([l]) => l !== 'en');
	return { said: cue?.en || '', other: first ? first[1] : '' };
}
