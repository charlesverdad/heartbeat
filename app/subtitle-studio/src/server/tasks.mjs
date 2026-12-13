// The church computer's tasks (0.6, "thin runner"): what a claim hands out, and what the Worker does
// with a runner's report before it lands. The runner only does labour; every decision is made here.
//
// A task is {kind, inputs: {name: artifact key}, params, outputs: [artifact keys]}. Artifacts are the
// job's files in R2 (GET/PUT /api/runner/jobs/:id/artifact/<key>, epoch-fenced). Kinds:
//   fetch         get the video, check it, extract the audio and frames (as before 0.6)
//   transcribe    Whisper (or Azure through the Worker) -> asr_en.json
//   listen_again  re-hear params.windows with params.decoders -> asr_alts.json (pipeline/suspects.mjs)
//   preview       test pictures at params.frames with inputs.qa_ass, a test clip params.clip with
//                 inputs.clip_ass, the timing check on params.sync -> qa/sheet_N.jpg, previews/test-720p.mp4
//   burn          the whole video with inputs.ass over params.start..params.end
//   deliver, publish  as before 0.6
import * as S from '../store.mjs';
import { makeSentences, guessSpan } from '../pipeline/sentences.mjs';
import { listenPlan } from '../pipeline/suspects.mjs';
import { ASR_VOCAB } from './briefs.gen.mjs';
import { HttpError } from '../util.mjs';

export const objKey = (id, key) => `jobs/${id}/${key}`;

export async function readJsonObject(env, id, key) {
	const obj = await env.MEDIA.get(objKey(id, key));
	if (!obj) return null;
	return JSON.parse(await new Response(obj.body).text());
}

export async function writeJsonObject(env, job, key, value) {
	await env.MEDIA.put(objKey(job.id, key), JSON.stringify(value), { customMetadata: { epoch: String(job.epoch) } });
}

export async function writeText(env, job, key, text) {
	await env.MEDIA.put(objKey(job.id, key), text, { customMetadata: { epoch: String(job.epoch) } });
}

/** The church word list as Whisper's extra vocabulary (the same text the runner used to build). */
export async function wordList(db) {
	const { results } = await db.prepare('SELECT to_text FROM words ORDER BY id').all();
	return results.map((r) => r.to_text).filter(Boolean);
}

/** The listen-again plan for a job: the same every time for the same sentences. */
export async function plan(env, id, duration) {
	const doc = await readJsonObject(env, id, 'sentences.json');
	if (!doc) throw new HttpError(409, 'the sentences are not built yet', 'not_ready');
	const extra = (await wordList(env.DB)).join(', ');
	return { doc, plan: listenPlan(doc.sentences, duration ?? doc.sentences.at(-1)?.end ?? 0, ASR_VOCAB, extra) };
}

/** What a claimed job's runner should do. null when the Worker has already moved the job on. */
export async function describe(env, job) {
	const phase = S.phaseOf(job);
	switch (job.state) {
		case 'fetching':
			return { kind: 'fetch', inputs: {}, params: {}, outputs: [] };
		case 'transcribing':
			return { kind: 'transcribe', inputs: {}, params: {}, outputs: ['asr_en.json'] };
		case 'resolving': {
			if (phase !== 'listen') return null;
			const { plan: p } = await plan(env, job.id, job.duration);
			return { kind: 'listen_again', inputs: { asr: 'asr_en.json' }, params: p.params, outputs: ['asr_alts.json'] };
		}
		case 'building': {
			if (phase !== 'preview') return null;
			const pv = job.data?.preview || {};
			return { kind: 'preview', inputs: { qa_ass: 'build/qa.ass', clip_ass: 'build/preview.ass' }, params: pv, outputs: [] };
		}
		case 'rendering':
			return { kind: 'burn', inputs: { ass: `render/r${job.render_rev}.ass` }, params: { start: job.span_start, end: job.span_end, rev: job.render_rev }, outputs: [] };
		case 'delivering':
			return { kind: 'deliver', inputs: {}, params: {}, outputs: [] };
		case 'publishing':
			return { kind: 'publish', inputs: {}, params: {}, outputs: [] };
		default:
			return null;
	}
}

const fmt = (s) => {
	s = Math.max(0, Math.round(s));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

/**
 * Before a runner's report is stored. The end of transcribing: the Worker reads asr_en.json, builds
 * the sentences and the span guess (once the runner's job, now the Worker's) and keeps people's edits.
 */
export async function beforeReport(env, id, runnerName, b, now) {
	if (!(b && b.ok === true && b.stage === 'transcribing')) return;
	const job = await S.fenced(env.DB, id, runnerName, b.epoch);
	if (job.state !== 'transcribing') return;
	let asr;
	try {
		asr = await readJsonObject(env, id, 'asr_en.json');
	} catch {
		throw new HttpError(400, 'asr_en.json is not readable JSON');
	}
	if (!asr) throw new HttpError(409, 'upload asr_en.json before reporting transcribing done', 'missing_input');
	const sents = makeSentences(asr);
	await writeJsonObject(env, job, 'sentences.json', { offset: asr.offset ?? 0, sentences: sents });
	const got = await S.putSentences(env.DB, job, sents.map((s) => ({ sid: s.sid, start: s.start, end: s.end, kind: s.kind, text: s.text })), now);
	const span = guessSpan(sents);
	const lines = S.activityLines(b.activity);
	lines.push(`${sents.length} sentences. The sermon looks like ${fmt(span[0])} to ${fmt(span[1])} (you can change this)`);
	if (got?.kept || got?.lost) lines.push(`Kept ${got.kept || 0} of your edits` + (got.lost ? `; ${got.lost} were on lines that changed too much to keep (they are in the edit history)` : ''));
	b.activity = lines.slice(-5);
	b.data = { ...(b.data && typeof b.data === 'object' ? b.data : {}), span_guess: [Math.round(span[0] * 100) / 100, Math.round(span[1] * 100) / 100], sentences: sents.length };
}
