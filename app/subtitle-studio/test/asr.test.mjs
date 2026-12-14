// Speech to text through the Worker (src/asr.mjs): the Mac holds no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { toSegments, phraseList, MAX_CALLS_PER_JOB } from '../src/asr.mjs';
import { purgeJob } from '../src/retention.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

const AZURE = {
	durationMilliseconds: 4000,
	phrases: [
		{ offsetMilliseconds: 2240, durationMilliseconds: 1040, text: 'Turn to Hebrews.', confidence: 0.6, words: [
			{ text: 'Turn', offsetMilliseconds: 2240, durationMilliseconds: 240 },
			{ text: 'to', offsetMilliseconds: 2480, durationMilliseconds: 120 },
			{ text: 'Hebrews.', offsetMilliseconds: 2600, durationMilliseconds: 680 },
		] },
		{ offsetMilliseconds: 960, durationMilliseconds: 640, text: 'Good morning.', confidence: 0.93, words: [
			{ text: 'Good', offsetMilliseconds: 960, durationMilliseconds: 240 },
			{ text: 'morning.', offsetMilliseconds: 1200, durationMilliseconds: 400 },
		] },
	],
};

async function setup(vars = {}) {
	const env = makeEnv({ MIN_RUNNER_VERSION: '0.4.0', AZURE_SPEECH_KEY: 'speech-sekret-999', AZURE_SPEECH_REGION: 'australiaeast', ...vars });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	const call = async (method, path, body, { runner } = {}) => {
		const h = runner ? { authorization: `Bearer mini.${SECRET}` } : { origin: ORIGIN };
		if (body !== undefined) h['content-type'] = 'application/json';
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		try {
			const res = await route(req, env, {}, 1_000_000_000_000);
			return { status: res.status, body: await res.json() };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	const id = (await call('POST', '/api/jobs', { source: { kind: 'youtube', id: 'abcdefghijk' }, title: 'S' })).body.job.id;
	await env.DB.prepare(`UPDATE jobs SET state = 'transcribing', runner = 'mini', epoch = 3, lease_until = 9e15 WHERE id = ?`).bind(id).run();
	await env.DB.prepare(`INSERT INTO words (from_text, to_text, added_by, at) VALUES ('', 'Hebrews', 'x', 1)`).run();
	return { env, call, id };
}

function fakeAzure(reply = AZURE, status = 200) {
	const calls = [];
	const fn = async (url, init) => {
		const body = await new Response(init.body).text();
		calls.push({ url, init, body });
		return new Response(JSON.stringify(reply), { status });
	};
	fn.calls = calls;
	return fn;
}

test('asr: Azure phrases become asr.py segments in time order, with words {w, s, e, p}', () => {
	const segs = toSegments(AZURE);
	assert.deepEqual(segs.map((s) => s.text), ['Good morning.', 'Turn to Hebrews.']);
	assert.deepEqual(segs[1].words[2], { w: ' Hebrews.', s: 2.6, e: 3.28, p: 0.6 });
	assert.equal(segs[0].start, 0.96);
	assert.equal(segs[0].end, 1.6);
});

test('asr: the phrase list is clean, unique and bounded', () => {
	assert.deepEqual(phraseList(['Hebrews', 'hebrews', '', 'x'.repeat(51), 'Say "hi"\n']), ['Hebrews', 'Say  hi']);
	assert.equal(phraseList(Array.from({ length: 900 }, (_, i) => `w${i}`)).length, 500);
});

test('asr: the Worker sends the uploaded sound with its own key and the church words, and answers segments', async () => {
	const { env, call, id } = await setup();
	env.ASR_FETCH = fakeAzure();
	await env.MEDIA.put(`tmp/${id}/audio-32k.m4a`, new Uint8Array([1, 2, 3, 4]));
	const r = await call('POST', `/api/runner/jobs/${id}/transcribe`, { epoch: 3, vocab: ['Melchizedek'] }, { runner: true });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.segments.length, 2);
	assert.match(r.body.model, /^azure-fast-transcription:2025-10-15:en-AU$/);
	assert.ok(!JSON.stringify(r.body).includes('sekret'));
	const c = env.ASR_FETCH.calls[0];
	assert.equal(c.url, 'https://australiaeast.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15');
	assert.equal(c.init.headers['Ocp-Apim-Subscription-Key'], 'speech-sekret-999');
	assert.match(c.body, /"phraseList":\{"phrases":\["Melchizedek","Hebrews"\]\}/);
	assert.match(c.body, /"locales":\["en-AU"\]/);
	assert.equal(Number(c.init.headers['content-length']), new TextEncoder().encode(c.body).length);
});

test('asr: fenced, only while transcribing or resolving, needs the sound, and at most a few calls a job', async () => {
	const { env, call, id } = await setup();
	env.ASR_FETCH = fakeAzure();
	const go = (epoch = 3) => call('POST', `/api/runner/jobs/${id}/transcribe`, { epoch }, { runner: true });
	assert.equal((await go()).body.code, 'no_audio');
	await env.MEDIA.put(`tmp/${id}/audio-32k.m4a`, new Uint8Array([1]));
	assert.equal((await go(2)).status, 409, 'stale epoch');
	for (let i = 0; i < MAX_CALLS_PER_JOB; i++) assert.equal((await go()).status, 200);
	assert.equal((await go()).body.code, 'asr_limit');
	assert.equal(env.ASR_FETCH.calls.length, MAX_CALLS_PER_JOB);
	await env.DB.prepare(`UPDATE jobs SET state = 'translating' WHERE id = ?`).bind(id).run();
	assert.equal((await go()).body.code, 'wrong_stage');
	await env.DB.prepare(`UPDATE jobs SET state = 'done' WHERE id = ?`).bind(id).run();
	assert.equal(await purgeJob(env, id, 2_000_000_000_000), true);
	assert.equal(await env.DB.prepare(`SELECT 1 FROM kv WHERE key = ?`).bind(`asr:${id}`).first(), null);
});

test('asr: no key means a plain 503 the runner can fall back on; upstream errors do not leak the key', async () => {
	const { env, call, id } = await setup({ AZURE_SPEECH_KEY: '' });
	await env.MEDIA.put(`tmp/${id}/audio-32k.m4a`, new Uint8Array([1]));
	const r = await call('POST', `/api/runner/jobs/${id}/transcribe`, { epoch: 3 }, { runner: true });
	assert.equal(r.status, 503);
	assert.equal(r.body.code, 'asr_unconfigured');
	env.AZURE_SPEECH_KEY = 'speech-sekret-999';
	env.ASR_FETCH = fakeAzure({ error: 'speech-sekret-999 bad' }, 401);
	const e = await call('POST', `/api/runner/jobs/${id}/transcribe`, { epoch: 3 }, { runner: true });
	assert.equal(e.status, 502);
	assert.ok(!JSON.stringify(e.body).includes('sekret'));
});
