// Correction variants for the replay bench: the production prompt (src/correct.mjs) on each deployed model.
// Add a variant with its own build/parse to try a prompt change before putting it in src.
// The night's notes (names, the occasion) come from BENCH_NOTES so they are never committed.
import { buildMessages, parseCorrection } from '../../src/correct.mjs';
import vocab from '../../src/vocab.json' with { type: 'json' };
import glossary from '../../src/glossary.json' with { type: 'json' };
import { twoStepAi, twoStepAzure } from './two-step.mjs';

/**
 * Fragments (under 4 words, or no closing punctuation) are held and joined onto the next line, as the console does:
 * only if the next line arrives within holdMs of the last piece, and at most maxHolds times. Items carry `at` (ms).
 */
export function mergeFragments(items, { minWords = 4, maxHolds = 3, holdMs = 4000 } = {}) {
	const units = [];
	let held = [];
	const flush = () => held.length && units.push({ heard: held.map((h) => h.heard).join(' '), from: held });
	for (const it of items) {
		if (held.length && it.at - held[held.length - 1].at > holdMs) {
			flush(); // the hold timed out: the fragment went out on its own
			held = [];
		}
		held.push(it);
		const text = held.map((h) => h.heard).join(' ').trim();
		const fragment = text.split(/\s+/).length < minWords || !/[.!?]["”’)]?$/.test(text) || /(\.\.\.|…)$/.test(text);
		if (!fragment || held.length > maxHolds) {
			flush();
			held = [];
		}
	}
	flush();
	return units;
}

const NOTES = process.env.BENCH_NOTES || '';
const names = vocab.phrases;
const prod = { names, build: (ctx) => buildMessages({ ...ctx, glossary }), parse: parseCorrection, units: mergeFragments, correctShort: true, prevCount: 4, notes: NOTES };

export const VARIANTS = [
	{ name: 'prod-5.4-mini', model: 'gpt-5.4-mini', ...prod },
	{ name: 'prod-4.1-mini', model: 'gpt-4.1-mini', ...prod },
	{ name: 'prod-5.4-mini-no-notes', model: 'gpt-5.4-mini', ...prod, notes: '' },
	{
		name: 'prod-plus-word-rule',
		model: 'gpt-5.4-mini',
		...prod,
		build: (ctx) => {
			const m = buildMessages({ ...ctx, glossary });
			m.messages[0].content += '\nBut an ordinary word that is used as that word (e.g. "a Christian" meaning a believer) stays the word, even when a name in the notes sounds like it.';
			return m;
		},
	},
	{ name: 'two-step-ai', model: 'gpt-5.4-mini', ...prod, run: twoStepAi({ glossary }) },
	{ name: 'two-step-azure', model: 'gpt-5.4-mini', ...prod, run: twoStepAzure() },
];
