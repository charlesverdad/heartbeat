// The server's stages (0.6, "thin runner"): the AI check, translation and building run here, not
// on the church computer. See DESIGN.md "0.6: a thin runner".
//
// The server holds a job the way a runner does: runner = 'server', a new epoch, a lease, and every
// write fenced by that epoch (store.mjs). A go back or cancel bumps the epoch, so a stage still
// running here writes nothing more and stops at its next step.
//
// In production a Cloudflare Workflow runs each stage (src/flow.mjs): every `step.do` is retried
// on its own and its result kept. Here a stage is plain code over a `step` with one method,
// do(name, [opts], fn), so tests (and a Worker without the Workflow binding) run it inline.
import * as S from '../store.mjs';
import { begin } from '../llm.mjs';
import * as AI from './ai.mjs';
import { convert as toTraditional } from '../pipeline/traditional.mjs';
import { HttpError } from '../util.mjs';
import * as T from './tasks.mjs';
import { ASR_VOCAB } from './briefs.gen.mjs';
import { mergeAlts } from '../pipeline/suspects.mjs';
import { build_cues } from '../pipeline/cues.mjs';
import { ass } from '../pipeline/ass.mjs';
import { text_checks } from '../pipeline/qa.mjs';
import { visual_len } from '../pipeline/cjk.mjs';

export const SERVER_STATES = ['resolving', 'translating', 'building'];
export const SERVER = 'server';
/** Long enough for the slowest step (a 200-line part); renewed at every step. */
export const SERVER_LEASE_MS = 20 * 60_000;
export const PARALLEL = 4; // = store.LLM_MAX_INFLIGHT: parts and languages share these slots
export const BATCH = 200;
export const CONTEXT = 3;
const LANG_WORDS = { fa: 'Farsi', zh: 'Chinese' };

export const thin = (env) => env?.THIN_RUNNER === '1';

/** Stops a stage quietly: the job moved on (go back, cancel, someone else's epoch). */
export class Stale extends Error {
	constructor() {
		super('stale');
		this.fatal = true;
	}
}

const isStale = (e) => e instanceof Stale || e?.code === 'stale_epoch';

/** Claim server-stage jobs whose lease ran out (new, or an instance that died). One at a time, atomically. */
export async function serverClaim(db, now) {
	const row = await db
		.prepare(
			`UPDATE jobs SET runner = ?, epoch = epoch + 1, lease_until = ?, updated_at = ?
			 WHERE id = (SELECT id FROM jobs WHERE ${S.SERVER_OK_SQL} AND lease_until < ? ORDER BY created_at LIMIT 1)
			   AND lease_until < ?
			 RETURNING *`,
		)
		.bind(SERVER, now + SERVER_LEASE_MS, now, now, now)
		.first();
	return S.parseJob(row);
}

/**
 * Start whatever server work is waiting. Called after requests that may move a job into a server
 * state, and by the hourly cron (which also restarts a stage whose instance died: its lease ran out).
 * With the Workflow binding each stage is an instance; without it (tests, local dev) it runs inline.
 */
export async function kick(env, ctx, now = Date.now(), { max = 5 } = {}) {
	if (!thin(env)) return [];
	const started = [];
	for (let i = 0; i < max; i++) {
		const job = await serverClaim(env.DB, now);
		if (!job) break;
		const params = { id: job.id, epoch: job.epoch, stage: job.state };
		await S.addActivity(env.DB, job.id, job.state, `The website started ${S.STAGE_WORDS[job.state] || job.state}.`, now);
		if (env.STAGE_FLOW) {
			await env.STAGE_FLOW.create({ id: `${job.id}-${job.epoch}`, params });
		} else {
			const run = runStage(env, params, inlineStep()).catch((e) => console.error('server stage', e?.message || e));
			if (ctx?.waitUntil && !env.SERVER_INLINE_AWAIT) ctx.waitUntil(run);
			else await run;
		}
		started.push(params);
	}
	return started;
}

export const inlineStep = () => ({ do: async (_name, a, b) => (typeof a === 'function' ? a() : b()) });

/** One server stage, start to report. Failures after the step retries become a failed job (retry from the page). */
export async function runStage(env, params, step, clock = Date.now) {
	const { id, epoch, stage } = params;
	const run = STAGE_FNS[stage];
	try {
		if (!run) throw new Error(`no server stage ${stage}`);
		const out = await run(env, params, step, clock);
		if (out?.stale) return { stale: true };
		return { ok: true };
	} catch (e) {
		if (isStale(e)) return { stale: true };
		const msg = String(e?.message || e).slice(0, 500);
		try {
			await step.do('report failure', () => S.report(env.DB, id, SERVER, { epoch, stage, ok: false, error: msg }, clock()).then(() => true));
		} catch (e2) {
			if (!isStale(e2)) console.error('server stage report', e2?.message || e2);
		}
		return { failed: msg };
	}
}

/** The job, while the server still holds it at this epoch; renews the lease. */
async function hold(env, { id, epoch }, now) {
	try {
		await S.renew(env.DB, id, SERVER, epoch, now, SERVER_LEASE_MS);
		return await S.fenced(env.DB, id, SERVER, epoch);
	} catch (e) {
		if (e?.code === 'stale_epoch') throw new Stale();
		throw e;
	}
}

const say = (env, job, text, now) => S.addActivity(env.DB, job.id, job.state, text, now);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * complete(system, user, {kind, max_tokens}) for ai.mjs: one AI call charged to the job, through the
 * same budget and in-flight cap as a runner's. Busy and upstream hiccups are tried again a few times;
 * a lost lease is fatal.
 */
export function completer(env, job, { retries = 3, wait = (n) => sleep(Math.min(30_000, 2000 * 2 ** n)), clock = Date.now } = {}) {
	return async (system, user, { kind, max_tokens = AI.MAX_TOKENS } = {}) => {
		const body = { epoch: job.epoch, kind, max_completion_tokens: Math.min(max_tokens, AI.MAX_TOKENS), messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
		for (let n = 0; ; n++) {
			try {
				const { answer } = await begin(env, job, body, clock());
				const r = await answer(null);
				return r.choices[0].message.content;
			} catch (e) {
				if (e?.code === 'stale_epoch') throw new Stale();
				const again = e instanceof HttpError && (e.status === 429 || e.status === 502 || e.status === 503);
				if (!again || n >= retries) throw Object.assign(e, { fatal: e?.code === 'budget_exceeded' });
				await wait(n);
			}
		}
	};
}

/** Run fns (each returning a promise) at most `n` at a time; results in order. */
export async function pool(fns, n) {
	const out = new Array(fns.length);
	let next = 0;
	const worker = async () => {
		while (next < fns.length) {
			const i = next++;
			out[i] = await fns[i]();
		}
	};
	await Promise.all(Array.from({ length: Math.min(n, fns.length) }, worker));
	return out;
}

// ---------------------------------------------------------------- translating

/** Even parts across languages, as many as fill the slots in whole rounds (as the 0.5.2 runner did). */
export function planParts(todo, sentences, { batch = BATCH, parallel = PARALLEL, context = CONTEXT } = {}) {
	const speech = sentences.filter((s) => s.kind === 'speech');
	const pos = new Map(speech.map((s, i) => [s.sid, i]));
	const bySid = new Map(sentences.map((s) => [s.sid, s]));
	const all = Object.values(todo).reduce((n, v) => n + v.length, 0) || 1;
	const rounds = Math.ceil(all / Math.floor(batch * 1.1 * parallel));
	const nParts = rounds * parallel;
	const parts = [];
	for (const [lang, sids] of Object.entries(todo)) {
		if (!sids.length) continue;
		const size = Math.ceil(sids.length / Math.max(1, Math.round((nParts * sids.length) / all)));
		for (let i = 0; i < sids.length; i += size) {
			const chunk = sids.slice(i, i + size);
			const first = pos.get(chunk[0]) ?? 0;
			parts.push({
				lang,
				batch: {
					context_before: speech.slice(Math.max(0, first - context), first).map((s) => s.text),
					sentences: chunk.map((sid) => ({ sid, start: bySid.get(sid).start, end: bySid.get(sid).end, en: bySid.get(sid).text })),
				},
			});
		}
	}
	return parts;
}

async function translating(env, params, step, clock) {
	const plan = await step.do('plan', async () => {
		const job = await hold(env, params, clock());
		const ex = await S.exportJob(env.DB, job);
		const parts = planParts(ex.todo, ex.sentences);
		const hashes = Object.fromEntries(ex.sentences.map((s) => [s.sid, s.hash]));
		for (const [lang, sids] of Object.entries(ex.todo)) {
			if (sids.length) await say(env, job, `Translating ${sids.length} lines into ${LANG_WORDS[lang] || lang} in ${parts.filter((p) => p.lang === lang).length} parts`, clock());
		}
		return { parts, hashes, total: parts.reduce((n, p) => n + p.batch.sentences.length, 0), t0: clock() };
	});
	let done = 0;
	const results = await pool(
		plan.parts.map((part, i) => () =>
			step.do(`part ${i + 1} (${part.lang})`, { retries: { limit: 3, delay: '20 seconds', backoff: 'exponential' }, timeout: '15 minutes' }, async () => {
				const job = await hold(env, params, clock());
				const { brief, glossary } = AI.loadBrief(part.lang);
				const got = await AI.translateBatch(completer(env, job, { clock }), part.lang, part.batch, brief, glossary);
				const items = [];
				for (const s of part.batch.sentences) {
					const t = got.translations[s.sid];
					if (t) items.push({ sid: s.sid, text: part.lang === 'zh' ? toTraditional(t, 'tw') : t, en_hash: plan.hashes[s.sid] });
				}
				if (items.length) await S.putTranslations(env.DB, job, part.lang, items, clock());
				done += part.batch.sentences.length;
				await S.report(env.DB, params.id, SERVER, { epoch: params.epoch, stage: 'translating', progress: Math.min(0.99, done / (plan.total || 1)), data: { now: `Translating: ${done.toLocaleString('en-US')} of ${plan.total.toLocaleString('en-US')} lines` } }, clock());
				return { lang: part.lang, missing: got.missing };
			}),
		),
		PARALLEL,
	);
	await step.do('finish', async () => {
		const job = await hold(env, params, clock());
		const missing = {};
		for (const r of results) if (r.missing.length) (missing[r.lang] ||= []).push(...r.missing);
		const lines = [`Translated in ${Math.round((clock() - plan.t0) / 1000)} s`];
		for (const [lang, sids] of Object.entries(missing)) {
			lines.push(`${sids.length} line${sids.length === 1 ? '' : 's'} got no ${LANG_WORDS[lang] || lang} translation, even asked one by one: they are marked on the translation check for you to type`);
		}
		const untranslated = Object.fromEntries(Object.entries(missing).map(([k, v]) => [k, [...v].sort().slice(0, 200)]));
		await S.report(env.DB, job.id, SERVER, { epoch: job.epoch, stage: 'translating', ok: true, activity: lines, data: { untranslated } }, clock());
		return true;
	});
}

// ---------------------------------------------------------------- resolving (after the second listen)

function resolverReason(e) {
	const t = String(e?.message || e);
	if (/timed out|did not answer in time|stopped answering/i.test(t)) return 'the AI service timed out';
	if (e?.status === 429 || /busy/.test(t)) return 'the AI service was busy';
	if (e?.status === 402 || /budget/.test(t)) return "this video's AI budget is used up";
	return t.slice(0, 160);
}

async function resolving(env, params, step, clock) {
	const prep = await step.do('prepare', async () => {
		const job = await hold(env, params, clock());
		const { doc, plan } = await T.plan(env, job.id, job.duration);
		let alts = null;
		try {
			alts = await T.readJsonObject(env, job.id, 'asr_alts.json');
		} catch {
			alts = null;
		}
		const sus = mergeAlts(doc.sentences, plan, alts);
		const ex = await S.exportJob(env.DB, job);
		// "Run the AI check again": a line a person already changed (or left out) is theirs.
		const locked = new Set(ex.sentences.filter((s) => s.text !== s.base || s.kind === 'dropped').map((s) => s.sid));
		const lines = [];
		for (const s of ex.sentences) {
			if (s.kind !== 'speech' || locked.has(s.sid)) continue;
			const v = sus[s.sid] || {};
			const unsure = new Set((v.words || []).map((x) => x.toLowerCase()));
			const toks = s.text.split(/\s+/).filter(Boolean);
			const low = toks.map((w, k) => [k, w, 0.0]).filter(([, w]) => unsure.has(w.replace(/^[.,!?;:"']+|[.,!?;:"']+$/g, '').toLowerCase()));
			lines.push({ sid: s.sid, start: s.start, text: s.text, low, alts: v.alts || {} });
		}
		const suggestions = {};
		for (const [sid, v] of Object.entries(sus)) if (!locked.has(sid)) suggestions[sid] = { words: v.words, decision: 'unchecked' };
		await say(env, job, alts ? `${Object.keys(sus).length} lines may have a misheard word (listened to again)` : `${Object.keys(sus).length} lines may have a misheard word`, clock());
		const vocab = [...ASR_VOCAB.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')), ...(await T.wordList(env.DB))];
		const allLines = ex.sentences.filter((s) => s.kind === 'speech').map((s) => ({ sid: s.sid, text: s.text }));
		return { lines, suggestions, vocab: [...new Set(vocab)], allLines, service: AI.serviceBlock(job.title, job.data?.notes) };
	});
	// Names first, over the whole sermon; only suggestions, so a failed call is skipped with a line, never the job.
	const nm = await step.do('names', { retries: { limit: 1, delay: '20 seconds' }, timeout: '15 minutes' }, async () => {
		const job = await hold(env, params, clock());
		try {
			return { list: await AI.names(completer(env, job, { clock }), prep.allLines, prep.vocab, prep.service), err: null };
		} catch (e) {
			if (isStale(e) || e?.fatal) throw e;
			return { list: [], err: resolverReason(e) };
		}
	});
	const chunk = AI.RESOLVE_CHUNK;
	const parts = [];
	for (let i = 0; i < prep.lines.length; i += chunk) parts.push([i, Math.min(prep.lines.length, i + chunk)]);
	const answers = await pool(
		parts.map(([a, b], i) => () =>
			step.do(`AI check part ${i + 1} of ${parts.length}`, { retries: { limit: 2, delay: '20 seconds', backoff: 'exponential' }, timeout: '15 minutes' }, async () => {
				const job = await hold(env, params, clock());
				// The part with its neighbours for context: resolve() asks only about [a, b).
				try {
					const got = await AI.resolvePart(completer(env, job, { clock }), prep.lines, prep.vocab, a, b, { k: i + 1, n: parts.length, names: nm.list, service: prep.service });
					return { res: got.out, checked: got.checked, err: null };
				} catch (e) {
					if (isStale(e) || e?.fatal) throw e;
					// Only suggestions: a part the AI could not do is skipped, never the job.
					return { res: {}, checked: [], err: resolverReason(e) };
				}
			}),
		),
		PARALLEL,
	);
	await step.do('finish', async () => {
		const job = await hold(env, params, clock());
		const suggestions = prep.suggestions;
		const textOf = Object.fromEntries(prep.lines.map((l) => [l.sid, l.text]));
		const fixes = [];
		const lines = [];
		if (nm.err) lines.push(`Names check skipped: ${nm.err}`);
		else if (nm.list.length) lines.push(`${nm.list.length} name${nm.list.length === 1 ? '' : 's'} found to check`);
		answers.forEach((a, i) => a.err && lines.push(`AI suggestions skipped for part ${i + 1} of ${answers.length}: ${a.err}`));
		const resAll = Object.assign({}, ...answers.map((a) => a.res));
		if (nm.list.length) AI.mergeNameFixes(resAll, prep.lines, nm.list);
		for (const a of answers) for (const sid of a.checked) if (suggestions[sid]?.decision === 'unchecked') suggestions[sid].decision = 'keep';
		for (const [sid, fix] of Object.entries(resAll)) {
			const entry = (suggestions[sid] ||= {});
			Object.assign(entry, fix);
			if (fix.decision === 'fix') {
				entry.from = textOf[sid];
				fixes.push({ sid, from: textOf[sid], text: fix.suggest });
			}
		}
		const vals = Object.values(suggestions);
		const nAsk = vals.filter((v) => v.decision === 'ask' || v.decision === 'unchecked').length;
		lines.push(`AI check: ${fixes.length} fixed by the AI, ${nAsk} need a look, ${vals.filter((v) => v.decision === 'keep').length} unsure words were fine`);
		const r = await S.putSuggestions(env.DB, job, Object.entries(suggestions).map(([sid, v]) => ({ sid, suggest: v })), clock(), fixes);
		await S.report(env.DB, job.id, SERVER, { epoch: job.epoch, stage: 'resolving', ok: true, activity: lines.slice(-5), data: { suggestions: vals.filter((v) => 'suggest' in v).length, ai_fixed: r?.fixed?.length ?? 0, needs_look: nAsk } }, clock(), { thin: true });
		return true;
	});
}

// ---------------------------------------------------------------- building (before the test pictures)

/** Cues from the current English and translations (people's edits included), overlaps trimmed. */
export function currentCues(ex) {
	const job = ex.job;
	const langs = job.langs;
	const sents = ex.sentences.filter((s) => s.kind === 'speech');
	const hashes = Object.fromEntries(sents.map((s) => [s.sid, s.hash]));
	const tr = Object.fromEntries(langs.map((l) => [l, {}]));
	for (const t of ex.translations) if (tr[t.lang] && hashes[t.sid] === t.en_hash) tr[t.lang][t.sid] = t.text;
	const cues = build_cues(sents, tr, langs, [job.span_start, job.span_end]);
	for (let i = 0; i + 1 < cues.length; i++) {
		const a = cues[i];
		const b = cues[i + 1];
		if (a.end > b.start) {
			a.end = Math.max(b.start, a.start + 0.01);
			if (a.end > b.start) b.start = a.end;
		}
	}
	return cues;
}

const words4 = (s) => (String(s || '').toLowerCase().match(/[a-z']+/g) || []).filter((w) => w.length > 2);

/** qa_bilingual.pick: cue indices worth a picture, extremes first, then an even sample. */
export function pickFrames(cues, nEven = 8) {
	const dur = (c) => Math.max(c.end - c.start, 0.01);
	const zl = (k) => visual_len(cues[k].zh || '');
	const fl = (k) => [...(cues[k].fa || '')].length;
	const hasZh = cues.some((c) => 'zh' in c);
	const hasFa = cues.some((c) => 'fa' in c);
	const argmax = (f) => cues.reduce((best, _, k) => (f(k) > f(best) ? k : best), 0);
	const chosen = [];
	if (hasZh) chosen.push(argmax(zl));
	if (hasFa) chosen.push(argmax(fl));
	if (hasZh) chosen.push(argmax((k) => zl(k) / dur(cues[k])));
	if (hasFa) chosen.push(argmax((k) => fl(k) / dur(cues[k])));
	const stepN = Math.max(cues.length / Math.max(nEven, 1), 1);
	for (let i = 0; i < nEven; i++) chosen.push(Math.floor(i * stepN));
	return [...new Set(chosen)].filter((k) => k < cues.length);
}

/** What the church computer needs for the test pictures, the clip and the timing check. */
export function previewPlan(cues, { frames = 8, sync = 12 } = {}) {
	const shots = pickFrames(cues, frames).map((k) => ({ k, t: Math.round(((cues[k].start + cues[k].end) / 2) * 100) / 100 }));
	const widest = cues.reduce((b, c) => (Math.max([...(c.fa || '')].length, 2 * [...(c.zh || '')].length) > Math.max([...(b.fa || '')].length, 2 * [...(b.zh || '')].length) ? c : b), cues[0]);
	const t0 = Math.max(0, widest.start - 8);
	const cand = cues.map((c, k) => k).filter((k) => words4(cues[k].en).length >= 4);
	const stepN = Math.max(cand.length / Math.max(sync, 1), 1);
	const sample = Array.from({ length: Math.min(sync, cand.length) }, (_, i) => cand[Math.floor(i * stepN)]);
	return {
		frames: shots.map((s) => s.t),
		clip: [t0, t0 + 20],
		sync: sample.map((k) => ({ start: cues[k].start, end: cues[k].end, en: cues[k].en })),
	};
}

async function building(env, params, step, clock) {
	await step.do('build', async () => {
		const job = await hold(env, params, clock());
		const ex = await S.exportJob(env.DB, job);
		const cues = currentCues(ex);
		if (!cues.length) throw new Error('no cues: is the sermon span right, and is anything translated?');
		const { issues, warn } = text_checks(cues);
		const pv = previewPlan(cues);
		await T.writeJsonObject(env, job, 'cues.json', cues);
		await T.writeText(env, job, 'build/qa.ass', ass(cues, 0.0, 'split', undefined, undefined, undefined, job.style));
		await T.writeText(env, job, 'build/preview.ass', ass(cues, pv.clip[0], 'split', undefined, undefined, undefined, job.style));
		await S.report(
			env.DB,
			job.id,
			SERVER,
			{
				epoch: job.epoch,
				stage: 'building',
				ok: true,
				activity: [`Checked the text of ${cues.length} subtitles: ${issues.length} problem${issues.length === 1 ? '' : 's'}, ${warn.length} warning${warn.length === 1 ? '' : 's'}`],
				data: { preview: pv, qa: { issues: issues.slice(0, 200), warnings: warn.slice(0, 200), cues: cues.length, preview_at: pv.clip[0] } },
			},
			clock(),
			{ thin: true },
		);
		return true;
	});
}

/**
 * Before a burn (thin mode): the text check on the current cues and the .ass the church computer
 * burns. Problems send the job back to the check screen instead (as the runner did before 0.6).
 */
export async function prepareRender(env, job, now) {
	const ex = await S.exportJob(env.DB, job);
	const cues = currentCues(ex);
	const { issues, warn } = text_checks(cues);
	if (issues.length) return { issues, warnings: warn, cues: cues.length };
	await T.writeText(env, job, `render/r${job.render_rev}.ass`, ass(cues, job.span_start, 'split', undefined, undefined, undefined, job.style));
	return null;
}

export const STAGE_FNS = { translating, resolving, building };
