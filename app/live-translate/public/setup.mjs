// Setup flow: where the captions go decides which console sections are shown. Pure, so it is unit tested.
export const DESTS = ['phones', 'projector', 'livestream', 'zoom'];

/** Keep only known destinations, in a fixed order, no duplicates. Anything unusable becomes null. */
export function normalizeDest(list) {
	if (!Array.isArray(list)) return null;
	const out = DESTS.filter((d) => list.includes(d));
	return out.length ? out : null;
}

/** Which console sections to show for the chosen destinations. */
export function sectionsFor(dest) {
	const d = normalizeDest(dest) || DESTS; // no usable setup: show everything
	return {
		phones: d.includes('phones'),
		// Zoom too: the camera page uses the overlay's look options.
		freeshow: d.includes('projector') || d.includes('livestream') || d.includes('zoom'),
		zoom: d.includes('zoom'),
	};
}
