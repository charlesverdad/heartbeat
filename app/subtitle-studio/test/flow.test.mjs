import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { sha256hex, textHash } from '../src/util.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';
import { HttpError } from '../src/util.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function setup() {
	const env = makeEnv();
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	env.MIN_RUNNER_VERSION = '0.1.0';
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mac2', await sha256hex(SECRET + 'x')).run();
	let clock = 1_000_000;
	const call = async (method, path, body, { runner, headers = {}, raw } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer ${runner === 'mini' ? 'mini.' + SECRET : 'mac2.' + SECRET + 'x'}`;
		else if (method !== 'GET') h.origin = ORIGIN;
		let b;
		if (raw !== undefined) b = raw;
		else if (body !== undefined) (b = JSON.stringify(path.endsWith('/claim') && !('version' in body) ? { ...body, version: '0.1.0' } : body)), (h['content-type'] = 'application/json');
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: b });
		try {
			const res = await route(req, env, {}, clock);
			const text = await res.text();
			return { status: res.status, body: text ? (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	const tick = (ms) => (clock += ms);
	return { env, call, tick };
}

async function seedRecording(call) {
	await call('PUT', '/api/runner/recordings', { items: [{ id: 'driveFileId_0123456789', name: 'Sunday.mp4', size: 123 }] }, { runner: 'mini' });
}

const sentences = (texts) => texts.map((t, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i * 5, end: i * 5 + 4, kind: i === 1 ? 'song' : 'speech', text: t }));

/** Drive a job to the "english" state as a runner would. */
async function toEnglish(call) {
	await seedRecording(call);
	const created = await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday' });
	assert.equal(created.status, 201);
	const id = created.body.job.id;
	for (const stage of ['fetching', 'transcribing', 'resolving']) {
		const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
		assert.equal(c.status, 200, JSON.stringify(c.body));
		assert.equal(c.body.job.state, stage);
		const epoch = c.body.epoch;
		if (stage === 'transcribing') {
			const p = await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch, sentences: sentences(['Hello church.', 'La la la.', 'Jesus loved laser us.', 'Amen.']) }, { runner: 'mini' });
			assert.equal(p.status, 200, JSON.stringify(p.body));
		}
		if (stage === 'resolving') {
			await call('PUT', `/api/runner/jobs/${id}/suggestions`, { epoch, items: [{ sid: 's0003', suggest: { words: ['laser us'], to: 'Lazarus' } }] }, { runner: 'mini' });
		}
		const data = stage === 'transcribing' ? { duration: 30, span_guess: [0, 14] } : {};
		const r = await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage, ok: true, data }, { runner: 'mini' });
		assert.equal(r.status, 200, JSON.stringify(r.body));
	}
	return id;
}

test('a job goes from fetching to the English check, with the span guess applied', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	const j = await call('GET', `/api/jobs/${id}`);
	assert.equal(j.body.job.state, 'english');
	assert.equal(j.body.job.span_start, 0);
	assert.equal(j.body.job.span_end, 14);
	assert.equal(j.body.job.epoch, undefined, 'pages do not see the epoch');
	const s = await call('GET', `/api/jobs/${id}/sentences`);
	assert.equal(s.body.sentences.length, 4);
	assert.deepEqual(s.body.sentences[2].suggest, { words: ['laser us'], to: 'Lazarus' });
	assert.equal(s.body.sentences[2].hash, await textHash('Jesus loved laser us.'));
});

test('only Drive recordings the runner listed can be used, and YouTube ids are checked', async () => {
	const { call } = await setup();
	await seedRecording(call);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'someOtherFile_000000' }, title: 'x' })).status, 400);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'youtube', id: 'not-an-id' }, title: 'x' })).status, 400);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'youtube', id: 'dQw4w9WgXcQ' }, title: 'x' })).status, 201);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'url', id: 'http://192.168.1.1/' }, title: 'x' })).status, 400);
});

test('mutations need our own Origin', async () => {
	const { env } = await setup();
	const req = new Request(ORIGIN + '/video/api/jobs', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
	await assert.rejects(route(req, env, {}, 1), (e) => e.status === 403);
});

test('runner auth: wrong secret, unknown runner and revoked runner are refused', async () => {
	const { env, call } = await setup();
	const bad = new Request(ORIGIN + '/video/api/runner/claim', { method: 'POST', headers: { authorization: 'Bearer mini.wrong-secret-0123456789abc' }, body: '{}' });
	await assert.rejects(route(bad, env, {}, 1), (e) => e.status === 401);
	await env.DB.prepare('UPDATE runners SET revoked = 1 WHERE name = ?').bind('mini').run();
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' })).status, 401);
});

test('a stalled runner that lost its lease cannot write (epoch fencing)', async () => {
	const { call, tick } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(a.status, 200);
	// No second claim while the lease holds.
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' })).status, 204);
	tick(91_000);
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' });
	assert.equal(b.status, 200);
	assert.equal(b.body.epoch, a.body.epoch + 1);
	// The old runner wakes up.
	assert.equal((await call('POST', `/api/runner/jobs/${id}/renew`, { epoch: a.body.epoch }, { runner: 'mini' })).status, 409);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' })).status, 409);
	assert.equal((await call('PUT', `/api/runner/jobs/${id}/artifact/frames/1.jpg`, undefined, { runner: 'mini', headers: { 'x-epoch': String(a.body.epoch) }, raw: 'x' })).status, 409);
	// The new holder can.
	assert.equal((await call('PUT', `/api/runner/jobs/${id}/artifact/frames/1.jpg`, undefined, { runner: 'mac2', headers: { 'x-epoch': String(b.body.epoch) }, raw: 'jpeg' })).status, 200);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/report`, { epoch: b.body.epoch, stage: 'fetching', ok: true }, { runner: 'mac2' })).status, 200);
});

test('a runner older than MIN_RUNNER_VERSION gets nothing', async () => {
	const { call } = await setup();
	await seedRecording(call);
	await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' });
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.0.9' }, { runner: 'mini' })).status, 426);
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.1.0' }, { runner: 'mini' })).status, 200);
});

test('heavy_ok=false only claims network-bound stages', async () => {
	const { call } = await setup();
	await seedRecording(call);
	await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' });
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' })).status, 204);
});

test('edits: base-hash conflicts are returned, never applied to the wrong line', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	const h3 = await textHash('Jesus loved laser us.');
	const ok = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: h3 }] });
	assert.deepEqual(ok.body.applied, ['s0003']);
	// A second tab still holding the old text.
	const stale = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved laser.', base_hash: h3 }] });
	assert.deepEqual(stale.body.applied, []);
	assert.equal(stale.body.conflicts[0].current.text, 'Jesus loved Lazarus.');
	assert.ok(stale.body.rev > ok.body.rev, 'revisions come from the server');
	// Translations can't be edited before there are any.
	assert.equal((await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'fa', text: 'x', base_hash: 'x' }] })).status, 409);
});

test('change it everywhere is whole-word and can remember the word', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	const r = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', remember: true });
	assert.equal(r.body.count, 1);
	const none = await call('POST', `/api/jobs/${id}/replace`, { find: 'Hell', replace: 'X' });
	assert.equal(none.body.count, 0, '"Hell" must not match inside "Hello"');
	const w = await call('GET', '/api/words');
	assert.deepEqual(w.body.words.map((x) => [x.from_text, x.to_text]), [['laser us', 'Lazarus']]);
});

const STYLE = { layout: 'split', subs: [{ lang: 'fa', size: 'L', pos: 'top', look: 'outline', color: 'white' }, { lang: 'zh', size: 'L', pos: 'bottom', look: 'outline', color: 'white' }] };

async function toCheck(call) {
	const id = await toEnglish(call);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'english' })).status, 200);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: { ...STYLE, layout: 'nope' } })).status, 400);
	const adv = await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	assert.equal(adv.body.job.state, 'translating');
	assert.deepEqual(adv.body.job.langs, ['fa', 'zh']);
	// Translation is network-bound: a busy runner can still take it.
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.equal(c.body.job.state, 'translating');
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	assert.deepEqual(ex.body.todo, { fa: ['s0001', 's0003'], zh: ['s0001', 's0003'] }, 'speech lines inside the span only: not the song, not the line after the sermon');
	const bySid = Object.fromEntries(ex.body.sentences.map((s) => [s.sid, s.hash]));
	for (const lang of ['fa', 'zh']) {
		const t = await call('PUT', `/api/runner/jobs/${id}/translations`, { epoch: c.body.epoch, lang, items: ex.body.todo[lang].map((sid) => ({ sid, text: `${lang}:${sid}`, en_hash: bySid[sid] })) }, { runner: 'mini' });
		assert.equal(t.body.stored, 2);
	}
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'translating', ok: true }, { runner: 'mini' });
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(b.body.job.state, 'building');
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: b.body.epoch, stage: 'building', ok: true, data: { qa: { warnings: 0 } } }, { runner: 'mini' });
	return id;
}

test('an English edit while checking re-translates only that line, and a stale translation is discarded', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	let s = await call('GET', `/api/jobs/${id}/sentences`);
	const line = s.body.sentences.find((x) => x.sid === 's0003');
	assert.equal(line.tr.fa.text, 'fa:s0003');
	assert.equal(line.tr.fa.stale, false);
	// A person fixes the Farsi of line 1: it's theirs now.
	await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0001', field: 'fa', text: 'human fa', base_hash: s.body.sentences[0].tr.fa.hash }] });
	// And the English of line 3: the job goes back through translation.
	const e = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: line.hash }] });
	assert.deepEqual(e.body.applied, ['s0003']);
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'translating');
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	assert.deepEqual(ex.body.todo, { fa: ['s0003'], zh: ['s0003'] });
	// A late result for the OLD English is refused; the human Farsi is never overwritten.
	const old = await call(
		'PUT',
		`/api/runner/jobs/${id}/translations`,
		{ epoch: c.body.epoch, lang: 'fa', items: [{ sid: 's0003', text: 'old', en_hash: line.hash }, { sid: 's0001', text: 'machine', en_hash: s.body.sentences[0].hash }] },
		{ runner: 'mini' },
	);
	assert.equal(old.body.stored, 0);
	s = await call('GET', `/api/jobs/${id}/sentences`);
	assert.equal(s.body.sentences[0].tr.fa.text, 'human fa');
	assert.equal(s.body.sentences[2].tr.fa.stale, true);
});

test('Send refuses while lines are untranslated, then fixes the rendered revision; restyle keeps translations', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const send = await call('POST', `/api/jobs/${id}/advance`, { from: 'check' });
	assert.equal(send.status, 200);
	assert.equal(send.body.job.state, 'rendering');
	assert.equal(send.body.job.render_rev, send.body.job.rev);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 409, 'a double click is harmless');
	const r = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: r.body.epoch, kind: 'drive', key: 'x.mp4', state: 'intent' }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: r.body.epoch, stage: 'rendering', ok: true }, { runner: 'mini' });
	const d = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.equal(d.body.job.state, 'delivering');
	const dl = await call('GET', `/api/runner/jobs/${id}/deliveries`, undefined, { runner: 'mini', headers: { 'x-epoch': String(d.body.epoch) } });
	assert.equal(dl.body.deliveries[0].state, 'intent', 'a retry can see the intent and check before sending again');
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: d.body.epoch, stage: 'delivering', ok: true, data: { drive: 'Translated Sermons/x.mp4' } }, { runner: 'mini' });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'done');
	const big = { ...STYLE, subs: STYLE.subs.map((x) => ({ ...x, size: 'XL' })) };
	const rs = (await call('POST', `/api/jobs/${id}/restyle`, { style: big })).body.job;
	assert.equal(rs.state, 'rendering');
	assert.equal(rs.render_rev, send.body.job.render_rev + 1, 'a restyle is a new revision, so its delivery is not skipped');
	const one = { layout: 'custom', subs: [{ lang: 'fa', size: 'L', pos: 'bottom', look: 'box', color: 'yellow' }] };
	assert.equal((await call('POST', `/api/jobs/${id}/restyle`, { style: one })).status, 409, 'not in check/done now');
});

test('a failure keeps its stage and can be retried from there', async () => {
	const { call } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'fetching', ok: false, error: 'audio is silent' }, { runner: 'mini' });
	let j = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.equal(j.state, 'failed');
	assert.equal(j.failed_stage, 'fetching');
	j = (await call('POST', `/api/jobs/${id}/retry`)).body.job;
	assert.equal(j.state, 'fetching');
});

test('uploads go to R2 in parts and become a fetching job; artifacts serve byte ranges; source is hidden from pages', async () => {
	const { call, env } = await setup();
	assert.equal((await call('POST', '/api/uploads', { name: 'evil.exe', size: 10 })).status, 400);
	const u = await call('POST', '/api/uploads', { name: 'Service.MP4', size: 10, title: 'Sunday' });
	assert.equal(u.status, 201);
	const id = u.body.job_id;
	const p = await call('PUT', `/api/uploads/${id}/1`, undefined, { raw: '0123456789', headers: { 'content-length': '10' } });
	assert.equal(p.status, 200);
	const done = await call('POST', `/api/uploads/${id}/complete`, { parts: [{ n: 1, etag: p.body.etag }] });
	assert.equal(done.body.job.state, 'fetching');
	assert.equal(new TextDecoder().decode(env.MEDIA._store.get(`jobs/${id}/source.mp4`)), '0123456789');
	assert.equal((await call('GET', `/api/jobs/${id}/artifact/source.mp4`)).status, 404);
	await env.MEDIA.put(`jobs/${id}/audio-32k.m4a`, 'abcdefghij');
	const rr = await call('GET', `/api/jobs/${id}/artifact/audio-32k.m4a`, undefined, { headers: { range: 'bytes=2-5' } });
	assert.equal(rr.status, 206);
	assert.equal((await call('GET', `/api/jobs/${id}/artifact/..%2Fx`)).status, 400);
});
