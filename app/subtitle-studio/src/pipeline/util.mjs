// Python-compatible number and string helpers, so the ports print and round the way the
// Python does. All pure.

// Python's round(x) -> int: half to even.
export function pyRoundInt(x) {
	const f = Math.floor(x), d = x - f;
	if (d < 0.5) return f;
	if (d > 0.5) return f + 1;
	return f % 2 === 0 ? f : f + 1;
}

// An exact decimal tie at nd places (x = k + 0.5 units in the last place) needs x to be a
// multiple of 2**-(nd+1), which doubles represent exactly; anything else is not a tie, even
// when x * 10**nd happens to round to .5 in floating point (0.6835 is just below it).
function isTie(x, nd) {
	if (!Number.isInteger(x * 2 ** (nd + 1))) return false;
	const y = Math.abs(x) * 10 ** nd;
	return y - Math.floor(y) === 0.5;
}

// Python's round(x, nd): correctly rounded; exact ties go to even.
export function pyRound(x, nd) {
	if (isTie(x, nd)) {
		const m = 10 ** nd, f = Math.floor(x * m);
		return (f % 2 === 0 ? f : f + 1) / m;
	}
	return Number(x.toFixed(nd));
}

// Python's f"{x:.{nd}f}" (JS toFixed rounds exact ties up; Python rounds them to even).
export function pyFixed(x, nd) {
	if (isTie(x, nd)) {
		const m = 10 ** nd, f = Math.floor(Math.abs(x) * m);
		return (x < 0 ? "-" : "") + ((f % 2 === 0 ? f : f + 1) / m).toFixed(nd);
	}
	return x.toFixed(nd);
}

// Python len() counts code points, JS .length counts UTF-16 units.
export const cpLen = (s) => { let n = 0; for (const _ of s) n++; return n; };
