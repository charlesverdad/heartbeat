// 0.6, the thin runner: the church computer gets tasks (fetch, transcribe, listen again, preview,
// burn, deliver); the AI check, translation and building run on the Worker (src/server/engine.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { objKey } from '../src/server/tasks.mjs';
import * as ENGINE from '../src/server/engine.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';
const STYLE = { layout: 'split', subs: [{ lang: 'fa', size: 'L', pos: 'top', look: 'outline', color: 'white' }, { lang: 'zh', size: 'L', pos: 'bottom', look: 'outline', color: 'white' }] };

/** A fake Azure OpenAI: the AI check fixes "laser us"; translation answers every line (or not "Right?"). */
function fakeAi({ skip = /^Right\?$/ } = {}) {
	const calls = [];
	const fn = async (url, init) => {
		const body = JSON.parse(init.body);
		calls.push(body);
		const user = body.messages[1].content;
		let content;
		if (body.reasoning_effort === 'low') {
			const sid = (user.match(/(s\d{4}) \[[^\]]*\][^\n]*laser/) || [])[1];
			content = JSON.stringify({ fixes: sid ? [{ id: sid, en: 'Then Lazarus came out of the tomb.', confidence: 'high', why: 'the man Jesus raised' }] : [] });
		} else {
			const req = JSON.parse(user);
			if (typeof req.line === 'string') {
				content = JSON.stringify({ options: ['对吧？', '是不是？', '对吧？'], reason: 'a tag question asking agreement' });
				return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
			}
			const lang = /Farsi|Persian/.test(body.messages[0].content.slice(0, 4000)) ? 'fa' : 'zh';
			content = JSON.stringify({ translations: req.sentences.filter((s) => !skip.test(s.en)).map((s) => ({ id: s.id, [lang]: lang === 'zh' ? '这是' + s.id : 'این ' + s.id, en_head: s.en.split(/\s+/).slice(0, 3).join(' ') })) });
		}
		return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200 });
	};
	fn.calls = calls;
	return fn;
}

/** asr_en.json as the runner's Whisper writes it: segments with word timings and probabilities. */
function asr(lines) {
	let t = 10;
	const segments = lines.map((text) => {
		const words = text.split(' ').map((w, i) => ({ w: ' ' + w, s: t + i * 0.4, e: t + i * 0.4 + 0.35, p: /laser|us\b/.test(w) ? 0.2 : 0.95 }));
		const seg = { start: t, end: t + words.length * 0.4, text, words };
		t += words.length * 0.4 + 2;
		return seg;
	});
	return { offset: 0, segments };
}

const SERMON = ['Welcome everyone to church today.', 'Turn with me to John eleven.', 'Then laser us came out of the tomb.', 'Jesus wept for his friend.', 'Right?', 'Let us pray together now.'];

async function setup(extra = {}) {
	const env = makeEnv();
	Object.assign(env, { THIN_RUNNER: '1', MIN_RUNNER_VERSION: '0.1.0', AZURE_OPENAI_KEY: 'k', AZURE_OPENAI_ENDPOINT: 'https://oai.example.openai.azure.com/', LLM_FETCH: fakeAi(extra) });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	let clock = 1_000_000;
	const call = async (method, path, body, { runner, headers = {}, raw } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer mini.${SECRET}`;
		else if (method !== 'GET') h.origin = ORIGIN;
		let b;
		if (raw !== undefined) b = raw;
		else if (body !== undefined) (b = JSON.stringify(body)), (h['content-type'] = 'application/json');
		try {
			const res = await route(new Request(ORIGIN + '/video' + path, { method, headers: h, body: b }), env, {}, (clock += 10));
			const text = await res.text();
			return { status: res.status, body: text ? (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	return { env, call };
}

const claim = (call) => call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.6.0', protocol: 2 }, { runner: true });
const put = (call, id, epoch, key, value) => call('PUT', `/api/runner/jobs/${id}/artifact/${key}`, undefined, { runner: true, raw: typeof value === 'string' ? value : JSON.stringify(value), headers: { 'x-epoch': String(epoch) } });
const report = (call, id, epoch, stage, data = {}, extra = {}) => call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage, ok: true, data, ...extra }, { runner: true });
const job = async (call, id) => (await call('GET', `/api/jobs/${id}`)).body.job;

async function toEnglish(call) {
	await call('PUT', '/api/runner/recordings', { items: [{ id: 'driveFileId_0123456789', name: 'Sunday.mp4', size: 123 }] }, { runner: true });
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday' })).body.job.id;
	let c = await claim(call);
	assert.deepEqual([c.body.job.state, c.body.task.kind], ['fetching', 'fetch']);
	await report(call, id, c.body.epoch, 'fetching');
	c = await claim(call);
	assert.equal(c.body.task.kind, 'transcribe');
	assert.deepEqual(c.body.task.outputs, ['asr_en.json']);
	assert.equal((await report(call, id, c.body.epoch, 'transcribing', { duration: 60 })).status, 409, 'asr_en.json first');
	assert.equal((await put(call, id, c.body.epoch, 'asr_en.json', asr(SERMON))).status, 200);
	const r = await report(call, id, c.body.epoch, 'transcribing', { duration: 60 });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.job.state, 'resolving');
	// The Worker built the sentences from asr_en.json.
	const sents = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(sents.length, SERMON.length);
	c = await claim(call);
	assert.equal(c.body.task.kind, 'listen_again');
	const wins = c.body.task.params.windows;
	assert.ok(wins.length >= 1 && wins.every((w) => w.b > w.a), JSON.stringify(wins));
	assert.ok(c.body.task.params.prompt.includes('Heartbeat Church'));
	// What the second listen heard, per window and decoder.
	await put(call, id, c.body.epoch, 'asr_alts.json', { windows: wins.map((w) => ({ a: w.a, b: w.b, heard: { 'turbo+vocab': [[(w.a + w.b) / 2 - 0.4, (w.a + w.b) / 2 - 0.1, ' Then'], [(w.a + w.b) / 2, (w.a + w.b) / 2 + 0.3, ' Lazarus']] } })) });
	const done = await report(call, id, c.body.epoch, 'resolving');
	assert.equal(done.status, 200, JSON.stringify(done.body));
	// The report handed the stage to the Worker, which ran the AI check inline (no Workflow binding here).
	return id;
}

test('thin: fetch, transcribe and listen on the church computer; sentences and the AI check on the Worker', async () => {
	const { env, call } = await setup();
	const id = await toEnglish(call);
	const j = await job(call, id);
	assert.equal(j.state, 'english', JSON.stringify(j));
	const sents = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	const fixed = sents.find((s) => s.sid === 's0003');
	assert.equal(fixed.text, 'Then Lazarus came out of the tomb.', 'the AI fixed it');
	assert.equal(fixed.suggest.decision, 'fix');
	const lowEffort = env.LLM_FETCH.calls.filter((b) => b.reasoning_effort === 'low');
	assert.equal(lowEffort.length, 1, 'one resolver part');
	assert.match(lowEffort[0].messages[1].content, /laser/);
	assert.match(lowEffort[0].messages[1].content, /Then Lazarus/, 'the second listen reached the AI');
	// The runner is never handed the server's part of a stage.
	assert.equal((await claim(call)).status, 204);
	const acts = (await call('GET', `/api/jobs/${id}`)).body.activity.map((a) => a.text);
	assert.ok(acts.some((t) => /The website started looking/.test(t) || /The website started/.test(t)), acts.join('\n'));
	assert.ok(acts.some((t) => /AI check: 1 fixed by the AI/.test(t)), acts.join('\n'));
});

test('thin: translation and building on the Worker, test pictures and the burn on the church computer', async () => {
	const { env, call } = await setup();
	const id = await toEnglish(call);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'english' })).status, 200);
	const adv = await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	assert.equal(adv.status, 200, JSON.stringify(adv.body));
	let j = await job(call, id);
	// Translated (zh-Hant through OpenCC), built, and waiting for the test pictures.
	assert.equal(j.state, 'building', JSON.stringify(j));
	const sents = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(sents.find((s) => s.sid === 's0001').tr.zh.text, '這是s0001', 'Simplified became Traditional');
	assert.ok(!sents.find((s) => s.sid === 's0005').tr?.zh, '"Right?" was never translated');
	const data = JSON.parse((await env.DB.prepare('SELECT data FROM jobs WHERE id = ?').bind(id).first()).data);
	assert.deepEqual(data.untranslated, { fa: ['s0005'], zh: ['s0005'] });
	assert.ok(await env.MEDIA.get(objKey(id, 'build/qa.ass')));
	const c = await claim(call);
	assert.equal(c.body.task.kind, 'preview');
	assert.deepEqual(c.body.task.inputs, { qa_ass: 'build/qa.ass', clip_ass: 'build/preview.ass' });
	assert.ok(c.body.task.params.frames.length >= 1 && c.body.task.params.clip.length === 2);
	await report(call, id, c.body.epoch, 'building', { qa: { sheets: 1, sync_median: 0.9 } });
	j = await job(call, id);
	assert.equal(j.state, 'check');
	// Send waits for "Right?" in both languages; typed, it goes to the burn.
	const hashOf = Object.fromEntries(sents.map((s) => [s.sid, s.hash]));
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 409);
	for (const lang of ['fa', 'zh']) await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0005', field: lang, text: lang === 'zh' ? '對吧？' : 'درسته؟', base_hash: '', en_hash: hashOf.s0005 }] });
	const n0 = env.LLM_FETCH.calls.length;
	const opt = await call('POST', `/api/jobs/${id}/options`, { sid: 's0005', lang: 'zh' });
	assert.equal(opt.status, 200, JSON.stringify(opt.body));
	assert.deepEqual(opt.body.options, ['對吧？', '是不是？'].filter((o) => o !== opt.body.current), 'Traditional, distinct, not the current one');
	assert.equal(opt.body.reason, 'a tag question asking agreement');
	assert.equal(opt.body.prev.sid, 's0004');
	assert.equal(opt.body.next.sid, 's0006');
	await call('POST', `/api/jobs/${id}/options`, { sid: 's0005', lang: 'zh' });
	assert.equal(env.LLM_FETCH.calls.length, n0 + 1, 'asked once; opening it again is free');
	const send = await call('POST', `/api/jobs/${id}/advance`, { from: 'check' });
	assert.equal(send.status, 200, JSON.stringify(send.body));
	const b = await claim(call);
	assert.equal(b.status, 200, JSON.stringify(b.body));
	assert.equal(b.body.task.kind, 'burn');
	const assText = await new Response((await env.MEDIA.get(objKey(id, b.body.task.inputs.ass))).body).text();
	assert.match(assText, /對吧？/);
	assert.match(assText, /\[Events\]/);
});

test('thin: a failed AI part only skips its suggestions; a lost lease stops the stage quietly', async () => {
	const { env, call } = await setup();
	env.LLM_FETCH = async () => new Response('nope', { status: 400 });
	const id = await toEnglish(call);
	const j = await job(call, id);
	assert.equal(j.state, 'english');
	const acts = (await call('GET', `/api/jobs/${id}`)).body.activity.map((a) => a.text);
	assert.ok(acts.some((t) => /AI suggestions skipped for part 1 of 1/.test(t)), acts.join('\n'));
	// A stage whose epoch moved on (go back, cancel) writes nothing.
	const out = await ENGINE.runStage(env, { id, epoch: 999, stage: 'translating' }, ENGINE.inlineStep());
	assert.deepEqual(out, { stale: true });
});

test('thin: the hourly cron restarts a server stage whose instance died (its lease ran out)', async () => {
	const { env, call } = await setup();
	const id = await toEnglish(call);
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	// A Workflow binding that never runs anything: the stage is claimed and then left.
	const created = [];
	env.STAGE_FLOW = { create: async (o) => created.push(o) };
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	assert.equal(created.length, 1);
	assert.deepEqual(Object.keys(created[0].params).sort(), ['epoch', 'id', 'stage']);
	assert.equal(created[0].params.stage, 'translating');
	assert.equal((await ENGINE.kick(env, {}, 1_000_000 + 60_000)).length, 0, 'still leased');
	const again = await ENGINE.kick(env, {}, 1_000_000 + ENGINE.SERVER_LEASE_MS + 120_000);
	assert.equal(again.length, 1);
	assert.equal(again[0].epoch, created[0].params.epoch + 1);
});

test('thin: a runner from before 0.6 is refused work, not handed a task it would ignore', async () => {
	const { call } = await setup();
	const r = await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.2' }, { runner: true });
	assert.equal(r.status, 426);
	assert.equal(r.body.code, 'protocol');
});

test('thin off: runners from before 0.6 get the old stages and no task', async () => {
	const { env, call } = await setup();
	env.THIN_RUNNER = '0';
	await call('PUT', '/api/runner/recordings', { items: [{ id: 'driveFileId_0123456789', name: 'Sunday.mp4', size: 123 }] }, { runner: true });
	await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday' });
	const c = await claim(call);
	assert.equal(c.body.job.state, 'fetching');
	assert.equal(c.body.task, undefined);
});
