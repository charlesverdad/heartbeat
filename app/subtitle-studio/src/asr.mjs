// Speech to text through the Worker (Azure AI Speech fast transcription), so the church computer needs no
// Whisper model and holds no key. Same pattern as the translation proxy (llm.mjs): the key is a Worker secret
// (AZURE_SPEECH_KEY, set by deploy.sh --secret from terraform/live-translate's speech resource).
//
// POST /api/runner/jobs/:id/transcribe {epoch}  ->  {segments, model, seconds}
// The audio is the 32 kbps m4a the fetching stage already uploaded (audio-32k.m4a in R2), so nothing big
// travels twice. The reply is in asr.py's shape (segments with words {w, s, e, p}), so the rest of the
// pipeline does not know which engine heard it.
// Decided by Opus-5.5, 2026-12-13 (pending Charles's acknowledgement): Azure is the app's default engine.
import { HttpError, json, readJson } from './util.mjs';
import * as S from './store.mjs';

/** Fast transcription API version (Microsoft Learn, "fast transcription", checked 2026-12-13). */
export const API_VERSION = '2025-10-15';
/** The service's own limits: under 5 hours and under 500 MB of audio. */
const MAX_BYTES = 500e6;
/** How many times one job may be sent to Azure (a retry, a second runner): each one costs money. */
export const MAX_CALLS_PER_JOB = 3;
const UPSTREAM_MS = 15 * 60_000;
const STAGES = ['transcribing', 'resolving'];

function config(env) {
	const key = env.AZURE_SPEECH_KEY;
	const region = String(env.AZURE_SPEECH_REGION || '');
	if (!key || !/^[a-z0-9]{3,30}$/.test(region)) throw new HttpError(503, 'speech to text is not set up on the website (no Azure Speech key or region)', 'asr_unconfigured');
	const locale = String(env.AZURE_SPEECH_LOCALE || 'en-AU');
	if (!/^[a-z]{2}-[A-Z]{2}$/.test(locale)) throw new HttpError(503, 'speech locale', 'asr_unconfigured');
	const base = env.AZURE_SPEECH_ENDPOINT ? String(env.AZURE_SPEECH_ENDPOINT).replace(/\/+$/, '') : `https://${region}.api.cognitive.microsoft.com`;
	return { key, locale, url: `${base}/speechtotext/transcriptions:transcribe?api-version=${API_VERSION}` };
}

/** The church word list as a phrase list: plain words and names, at most 500, each at most 50 characters. */
export function phraseList(words) {
	const out = [];
	const seen = new Set();
	for (const w of words || []) {
		const t = String(w || '').replace(/[\u0000-\u001f"\\]/g, ' ').trim();
		if (!t || t.length > 50 || seen.has(t.toLowerCase())) continue;
		seen.add(t.toLowerCase());
		out.push(t);
		if (out.length >= 500) break;
	}
	return out;
}

/** Azure's phrases -> asr.py segments. A phrase's confidence stands in for each word's (Azure gives none per word). */
export function toSegments(result) {
	const segs = [];
	for (const ph of result?.phrases || []) {
		const s = Number(ph.offsetMilliseconds) / 1000;
		const e = s + Number(ph.durationMilliseconds) / 1000;
		if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
		const conf = Number.isFinite(Number(ph.confidence)) ? Math.min(Math.max(Number(ph.confidence), 0.0001), 1) : 0.9;
		const words = (ph.words || [])
			.map((w) => {
				const ws = Number(w.offsetMilliseconds) / 1000;
				const we = ws + Number(w.durationMilliseconds) / 1000;
				return { w: ' ' + String(w.text || '').trim(), s: round(ws), e: round(we), p: round(conf) };
			})
			.filter((w) => w.w.trim() && Number.isFinite(w.s) && Number.isFinite(w.e));
		segs.push({ start: round(s), end: round(e), text: String(ph.text || '').trim(), avg_logprob: round(Math.log(conf)), no_speech_prob: 0, words });
	}
	return segs.sort((a, b) => a.start - b.start);
}
const round = (x) => Math.round(x * 1000) / 1000;

/** The multipart body: the definition, then the audio streamed from R2 with a known length. */
function multipart(obj, definition) {
	const boundary = `----hbstudio${crypto.randomUUID().replace(/-/g, '')}`;
	const enc = new TextEncoder();
	const head = enc.encode(
		`--${boundary}\r\nContent-Disposition: form-data; name="definition"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(definition)}\r\n` +
			`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="audio.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`,
	);
	const tail = enc.encode(`\r\n--${boundary}--\r\n`);
	const length = head.byteLength + obj.size + tail.byteLength;
	let body;
	if (typeof FixedLengthStream === 'function') {
		// eslint-disable-next-line no-undef
		const { readable, writable } = new FixedLengthStream(length);
		(async () => {
			const w = writable.getWriter();
			await w.write(head);
			const r = obj.body.getReader();
			for (;;) {
				const { done, value } = await r.read();
				if (done) break;
				await w.write(value);
			}
			await w.write(tail);
			await w.close();
		})().catch(() => {});
		body = readable;
	} else {
		body = new Response(obj.body).arrayBuffer().then((ab) => new Blob([head, ab, tail])); // tests (Node)
	}
	return { body, length, type: `multipart/form-data; boundary=${boundary}` };
}

export async function transcribe(request, env, runner, id, audioKey, now = Date.now()) {
	const b = await readJson(request, 10_000);
	const db = env.DB;
	const job = await S.fenced(db, id, runner.name, b.epoch);
	if (!STAGES.includes(job.state)) throw new HttpError(409, `job is in ${job.state}: no transcription now`, 'wrong_stage');
	const { key, locale, url } = config(env);
	const obj = await env.MEDIA.get(audioKey);
	if (!obj) throw new HttpError(409, 'the sound for this video is not on the website yet (fetch it again)', 'no_audio');
	if (obj.size > MAX_BYTES) throw new HttpError(413, 'the sound file is too big for Azure (500 MB)', 'too_big');
	// Count the call before making it, guarded, so retries cannot run up the bill.
	const counted = await db
		.prepare(
			`INSERT INTO kv (key, value, at) VALUES (?, '1', ?)
			 ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, at = excluded.at WHERE CAST(kv.value AS INTEGER) < ?
			 RETURNING value`,
		)
		.bind(`asr:${id}`, now, MAX_CALLS_PER_JOB)
		.first();
	if (!counted) throw new HttpError(429, `this video has been sent to Azure ${MAX_CALLS_PER_JOB} times already; an admin can clear it`, 'asr_limit');
	const vocab = (await db.prepare('SELECT to_text FROM words ORDER BY id').all()).results.map((r) => r.to_text);
	const definition = { locales: [locale], profanityFilterMode: 'None' };
	const phrases = phraseList([...(Array.isArray(b.vocab) ? b.vocab.slice(0, 1000) : []), ...vocab]);
	if (phrases.length) definition.phraseList = { phrases };
	const mp = multipart(obj, definition);
	const t0 = Date.now();
	let res, text;
	try {
		res = await (env.ASR_FETCH || fetch)(url, {
			method: 'POST',
			headers: { 'Ocp-Apim-Subscription-Key': key, 'content-type': mp.type, 'content-length': String(mp.length) },
			body: await mp.body,
			signal: AbortSignal.timeout(UPSTREAM_MS),
		});
		text = await res.text();
	} catch (e) {
		console.error('asr upstream', e?.name || 'error');
		throw new HttpError(503, 'Azure speech to text did not answer in time: try again', 'asr_upstream');
	}
	if (!res.ok) {
		console.error('asr upstream status', res.status, String(text).slice(0, 300).split(key).join('[key]'));
		throw new HttpError(res.status === 429 ? 429 : 502, `Azure speech to text error ${res.status}`, 'asr_upstream');
	}
	let result;
	try {
		result = JSON.parse(text);
	} catch {
		throw new HttpError(502, 'Azure speech to text sent something unreadable', 'asr_upstream');
	}
	const segments = toSegments(result);
	await S.fenced(db, id, runner.name, b.epoch); // the lease may have gone while Azure listened
	return json({ segments, model: `azure-fast-transcription:${API_VERSION}:${locale}`, seconds: Math.round((Date.now() - t0) / 1000), phrases: phrases.length });
}
