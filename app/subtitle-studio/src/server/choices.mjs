// Ready-made choices for a translation that needs a look (0.6): the line in context, 2-3 complete
// translations as buttons, a one-line reason, "keep as it is"; typing stays the fallback. Asked of
// the model only when a person opens the item, so a translation nobody questions costs nothing.
// The English check's choices come with the AI check itself (src/server/ai.mjs resolve: options).
import * as AI from './ai.mjs';
import { completer } from './engine.mjs';
import { convert as toTraditional } from '../pipeline/traditional.mjs';
import { objKey } from './tasks.mjs';
import { HttpError } from '../util.mjs';

export const CHOICE_STATES = ['check'];
const LANG_NAME = { fa: 'Farsi', zh: 'Chinese' };

/**
 * POST /api/jobs/:id/options {sid, lang, problem?} -> {sid, lang, prev, line, next, current, options, reason}.
 * Kept in R2 by (sid, lang, the English's hash, the current translation's hash): opening it again is free.
 */
export async function choices(env, job, { sid, lang, problem }, now = Date.now()) {
	if (!CHOICE_STATES.includes(job.state)) throw new HttpError(409, 'choices are offered while checking the translation', 'wrong_state');
	if (!(job.langs || []).includes(lang)) throw new HttpError(400, 'lang not in this job');
	const { results } = await env.DB.prepare(`SELECT sid, text, hash FROM sentences WHERE job = ? AND kind = 'speech' ORDER BY idx`).bind(job.id).all();
	const i = results.findIndex((s) => s.sid === sid);
	if (i < 0) throw new HttpError(404, 'no such line');
	const s = results[i];
	const tr = await env.DB.prepare('SELECT sid, text, hash FROM translations WHERE job = ? AND lang = ? AND sid IN (?, ?, ?)').bind(job.id, lang, results[i - 1]?.sid ?? '', sid, results[i + 1]?.sid ?? '').all();
	const t = Object.fromEntries(tr.results.map((r) => [r.sid, r]));
	const ctx = (x) => (x ? { sid: x.sid, en: x.text, tr: t[x.sid]?.text ?? null } : null);
	const current = t[sid]?.text ?? '';
	const why = String(problem || (current ? '' : `no ${LANG_NAME[lang] || lang} translation yet`)).slice(0, 300);
	const key = objKey(job.id, `choices/${lang}-${sid}-${s.hash}-${t[sid]?.hash ?? 'none'}.json`);
	const kept = await env.MEDIA.get(key);
	const base = { sid, lang, prev: ctx(results[i - 1]), line: ctx(s), next: ctx(results[i + 1]), current };
	if (kept) return { ...base, ...JSON.parse(await new Response(kept.body).text()) };
	// A call a person asked for: fenced by the job still being checked at this revision, not by a runner.
	const holder = { ...job, fence: { sql: `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state IN ('check') AND rev = ?)`, args: [job.id, job.rev] } };
	const { brief, glossary } = AI.loadBrief(lang);
	const got = await AI.translationChoices(
		completer(env, holder, { retries: 1 }),
		lang,
		{ prev: [base.prev?.en, base.prev?.tr].filter(Boolean).join(' / '), line: s.text, next: [base.next?.en, base.next?.tr].filter(Boolean).join(' / '), current, problem: why },
		brief,
		glossary,
	);
	// Chinese is written in Simplified and shown in Traditional, like every other zh line.
	let options = got.options.map((o) => (lang === 'zh' ? toTraditional(o, 'tw') : o));
	options = [...new Set(options)].filter((o) => o !== current).slice(0, 3);
	const out = { options, reason: got.reason };
	if (options.length) await env.MEDIA.put(key, JSON.stringify(out));
	return { ...base, ...out };
}
