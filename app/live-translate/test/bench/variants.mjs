// Correction variants for the replay bench: the production prompt (src/correct.mjs) on each deployed model.
// Add a variant with its own build/parse to try a prompt change before putting it in src.
// The night's notes (names, the occasion) come from BENCH_NOTES so they are never committed.
import { buildMessages, parseCorrection } from '../../src/correct.mjs';
import vocab from '../../src/vocab.json' with { type: 'json' };
import glossary from '../../src/glossary.json' with { type: 'json' };

/** Fragments (under 4 words, or no closing punctuation) are held and joined onto the next line, as the console does. */
export function mergeFragments(items, { minWords = 4, maxHold = 3 } = {}) {
	const units = [];
	let held = [];
	for (const it of items) {
		held.push(it);
		const text = held.map((h) => h.heard).join(' ');
		const words = text.trim().split(/\s+/).length;
		const closed = /[.?!]["”’)]?$/.test(text.trim()) && !/\.\.\.$|…$/.test(text.trim());
		if ((words >= minWords && closed) || held.length > maxHold) {
			units.push({ heard: text, from: held });
			held = [];
		}
	}
	if (held.length) units.push({ heard: held.map((h) => h.heard).join(' '), from: held });
	return units;
}

const NOTES = process.env.BENCH_NOTES || '';
const names = vocab.phrases;
const prod = { names, build: (ctx) => buildMessages({ ...ctx, glossary }), parse: parseCorrection, units: mergeFragments, correctShort: true, prevCount: 4, notes: NOTES };

export const VARIANTS = [
	{ name: 'prod-5.4-mini', model: 'gpt-5.4-mini', ...prod },
	{ name: 'prod-4.1-mini', model: 'gpt-4.1-mini', ...prod },
	{ name: 'prod-5.4-mini-no-notes', model: 'gpt-5.4-mini', ...prod, notes: '' },
];
