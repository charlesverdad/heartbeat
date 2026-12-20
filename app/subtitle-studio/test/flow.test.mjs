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
	const r = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', remember: true, confirm: 1 });
	assert.equal(r.body.count, 1);
	const none = await call('POST', `/api/jobs/${id}/replace`, { find: 'Hell', replace: 'X', confirm: 0 });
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
	const fa1 = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0001', field: 'fa', text: 'human fa', base_hash: s.body.sentences[0].tr.fa.hash, en_hash: s.body.sentences[0].hash }] });
	assert.deepEqual(fa1.body.applied, ['s0001']);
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
	assert.equal(new TextDecoder().decode(env.MEDIA._store.get(`tmp/${id}/source.mp4`)), '0123456789');
	assert.equal((await call('GET', `/api/jobs/${id}/artifact/source.mp4`)).status, 404);
	await env.MEDIA.put(`tmp/${id}/audio-32k.m4a`, 'abcdefghij');
	const rr = await call('GET', `/api/jobs/${id}/artifact/audio-32k.m4a`, undefined, { headers: { range: 'bytes=2-5' } });
	assert.equal(rr.status, 206);
	assert.equal((await call('GET', `/api/jobs/${id}/artifact/..%2Fx`)).status, 400);
});

// ---------------------------------------------------------------- review fixes

/** Make the next D1 batch see a different world first: what another request would have done in between. */
function beforeNextBatch(env, sql, ...args) {
	const real = env.DB.batch;
	env.DB.batch = async (stmts) => {
		env.DB.batch = real;
		env.DB._db.prepare(sql).run(...args);
		return real(stmts);
	};
}

test('an edit that loses the race to Send writes nothing and gets 409 (no silently untranslated line)', async () => {
	const { call, env } = await setup();
	const id = await toCheck(call);
	const s = await call('GET', `/api/jobs/${id}/sentences`);
	const line = s.body.sentences.find((x) => x.sid === 's0003');
	const rev0 = (await call('GET', `/api/jobs/${id}`)).body.job.rev;
	// Send lands between the edit's state check and its writes.
	beforeNextBatch(env, `UPDATE jobs SET state = 'rendering', render_rev = rev WHERE id = ?`, id);
	const e = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: line.hash }] });
	assert.equal(e.status, 409);
	assert.equal(e.body.code, 'locked');
	const after = await call('GET', `/api/jobs/${id}/sentences`);
	assert.equal(after.body.sentences.find((x) => x.sid === 's0003').text, 'Jesus loved laser us.');
	const j = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.equal(j.state, 'rendering', 'the job was not sent back to translating');
	assert.equal(j.rev, rev0, 'the revision was not bumped either');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM edits WHERE job = ?').get(id).n, 0);
});

test('an English edit and its move to translating are one transaction; the audit row is written with it', async () => {
	const { call, env } = await setup();
	const id = await toCheck(call);
	const s = await call('GET', `/api/jobs/${id}/sentences`);
	const line = s.body.sentences.find((x) => x.sid === 's0003');
	const e = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: line.hash }] });
	assert.deepEqual(e.body.applied, ['s0003']);
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'translating');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM edits WHERE job = ? AND rev = ?').get(id, e.body.rev).n, 1);
	// A conflicting second edit leaves no audit row.
	const c = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'x', base_hash: line.hash }] });
	assert.equal(c.status, 409, 'translating: the English is locked');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM edits WHERE job = ?').get(id).n, 1);
});

test('a translation edit must carry the English it was written against', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const s = await call('GET', `/api/jobs/${id}/sentences`);
	const line = s.body.sentences.find((x) => x.sid === 's0001');
	const tr = line.tr.fa;
	const edit = { sid: 's0001', field: 'fa', text: 'human fa', base_hash: tr.hash };
	assert.equal((await call('POST', `/api/jobs/${id}/edits`, { edits: [edit] })).status, 400, 'en_hash is required');
	const old = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ ...edit, en_hash: await textHash('Hello church. (old)') }] });
	assert.equal(old.status, 409);
	assert.equal(old.body.code, 'conflict');
	const ok = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ ...edit, en_hash: line.hash }] });
	assert.deepEqual(ok.body.applied, ['s0001']);
	assert.equal((await call('GET', `/api/jobs/${id}/sentences`)).body.sentences[0].tr.fa.text, 'human fa');
});

test('Send and restyle in check both refuse while a line is untranslated', async () => {
	const { call, env } = await setup();
	const id = await toCheck(call);
	env.DB._db.exec(`DELETE FROM translations WHERE sid = 's0001' AND lang = 'fa'`);
	const send = await call('POST', `/api/jobs/${id}/advance`, { from: 'check' });
	assert.equal(send.status, 409);
	assert.equal(send.body.code, 'untranslated');
	const rs = await call('POST', `/api/jobs/${id}/restyle`, { style: STYLE });
	assert.equal(rs.status, 409);
	assert.equal(rs.body.code, 'untranslated');
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'check');
});

/** toCheck, then Send, then the runner claims the render. */
async function toRendering(call) {
	const id = await toCheck(call);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 200);
	const r = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(r.body.job.state, 'rendering');
	return { id, epoch: r.body.epoch };
}

test('report goto: rendering can send the job back to check with the QA issues; delivering back to rendering', async () => {
	const { call } = await setup();
	const { id, epoch } = await toRendering(call);
	const rep = (b, runner = 'mini') => call('POST', `/api/runner/jobs/${id}/report`, { epoch, ...b }, { runner });
	assert.equal((await rep({ stage: 'rendering', ok: true, goto: 'rendering' })).status, 400);
	assert.equal((await rep({ stage: 'rendering', ok: false, goto: 'check' })).status, 400);
	assert.equal((await rep({ stage: 'rendering', ok: true, goto: 'nowhere' })).status, 400);
	const back = await rep({ stage: 'rendering', ok: true, goto: 'check', data: { qa: { issues: ['line 3 too long'] } } });
	assert.equal(back.status, 200, JSON.stringify(back.body));
	assert.equal(back.body.job.state, 'check');
	assert.equal(back.body.job.render_rev, null);
	assert.deepEqual(back.body.job.data.qa, { issues: ['line 3 too long'] });
	// A person sends it again; the render is claimed; this time it renders and delivery needs it again.
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 200);
	const r2 = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: r2.body.epoch, stage: 'rendering', ok: true }, { runner: 'mini' });
	const d = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.equal(d.body.job.state, 'delivering');
	const before = d.body.job.render_rev;
	const bad = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: d.body.epoch, stage: 'delivering', ok: true, goto: 'check' }, { runner: 'mini' });
	assert.equal(bad.status, 400);
	const re = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: d.body.epoch, stage: 'delivering', ok: true, goto: 'rendering' }, { runner: 'mini' });
	assert.equal(re.body.job.state, 'rendering');
	assert.equal(re.body.job.render_rev, before, 'the revision stands');
	// Fenced like every report.
	assert.equal((await call('POST', `/api/runner/jobs/${id}/report`, { epoch: d.body.epoch, stage: 'rendering', ok: true, goto: 'check' }, { runner: 'mini' })).status, 409);
});

test('a job that failed while rendering is retried from check; other stages retry in place', async () => {
	const { call } = await setup();
	const { id, epoch } = await toRendering(call);
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'rendering', ok: false, error: 'text does not fit' }, { runner: 'mini' });
	const j = (await call('POST', `/api/jobs/${id}/retry`)).body.job;
	assert.equal(j.state, 'check');
	assert.equal(j.render_rev, null);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 200, 'a person can fix the text and Send again');
});

test('the epoch fence is in the write itself: a lease lost between the check and the write writes nothing', async () => {
	const { call, env } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	for (const stage of ['fetching', 'transcribing']) {
		const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
		if (stage === 'transcribing') {
			// The lease is taken over right after the early fence check passed.
			beforeNextBatch(env, `UPDATE jobs SET epoch = epoch + 1, runner = 'mac2' WHERE id = ?`, id);
			const w = await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch: c.body.epoch, sentences: sentences(['Hello.']) }, { runner: 'mini' });
			assert.equal(w.status, 409);
			assert.equal(w.body.code, 'stale_epoch');
			assert.equal(env.DB._db.prepare('SELECT count(*) n FROM sentences WHERE job = ?').get(id).n, 0);
		} else {
			await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage, ok: true }, { runner: 'mini' });
		}
	}
});

test('translations and delivery receipts are fenced in the statement too', async () => {
	const { call, env } = await setup();
	const id = await toEnglish(call);
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const h = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences[0].hash;
	beforeNextBatch(env, `UPDATE jobs SET epoch = epoch + 1 WHERE id = ?`, id);
	const t = await call('PUT', `/api/runner/jobs/${id}/translations`, { epoch: c.body.epoch, lang: 'fa', items: [{ sid: 's0001', text: 'x', en_hash: h }] }, { runner: 'mini' });
	assert.equal(t.status, 409);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM translations WHERE job = ?').get(id).n, 0);
	// Delivery receipt: the row is written only while the lease holds.
	const d = await call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: c.body.epoch, kind: 'drive', key: 'a.mp4', state: 'intent' }, { runner: 'mini' });
	assert.equal(d.status, 409);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM deliveries').get().n, 0);
});

test('runner artifact reads need the epoch and the lease; writes record the epoch and never overwrite a newer one', async () => {
	const { call, env, tick } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	const put = (runner, epoch, raw) => call('PUT', `/api/runner/jobs/${id}/artifact/frames/1.jpg`, undefined, { runner, headers: { 'x-epoch': String(epoch) }, raw });
	assert.equal((await put('mini', a.body.epoch, 'one')).status, 200);
	assert.equal(env.MEDIA._meta.get(`tmp/${id}/frames/1.jpg`).epoch, String(a.body.epoch));
	const get = (runner, headers) => call('GET', `/api/runner/jobs/${id}/artifact/frames/1.jpg`, undefined, { runner, headers });
	assert.equal((await get('mini', {})).status, 400, 'X-Epoch is required');
	assert.equal((await get('mini', { 'x-epoch': String(a.body.epoch) })).status, 200);
	tick(91_000);
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' });
	assert.equal((await get('mini', { 'x-epoch': String(a.body.epoch) })).status, 409, 'a runner that lost the lease cannot read');
	assert.equal((await put('mac2', b.body.epoch, 'two')).status, 200);
	// An object written at a higher epoch is not overwritten from a lower one, even if the fence passed.
	env.MEDIA._meta.set(`tmp/${id}/frames/1.jpg`, { epoch: String(b.body.epoch + 5) });
	const low = await put('mac2', b.body.epoch, 'three');
	assert.equal(low.status, 409);
	assert.equal(low.body.code, 'stale_epoch');
	assert.equal(new TextDecoder().decode(env.MEDIA._store.get(`tmp/${id}/frames/1.jpg`)), 'two');
});

test('multipart complete: the parts list must be exactly 1..N and the size must match', async () => {
	const { call, env } = await setup();
	const u = await call('POST', '/api/uploads', { name: 'a.mp4', size: 10, title: 'T' });
	const id = u.body.job_id;
	const p = await call('PUT', `/api/uploads/${id}/1`, undefined, { raw: '01234', headers: { 'content-length': '5' } });
	const part = { n: 1, etag: p.body.etag };
	assert.equal((await call('POST', `/api/uploads/${id}/complete`, { parts: [] })).status, 400);
	assert.equal((await call('POST', `/api/uploads/${id}/complete`, { parts: [part, part] })).status, 400, 'duplicates');
	assert.equal((await call('POST', `/api/uploads/${id}/complete`, { parts: [{ n: 2, etag: 'e2' }] })).status, 400, 'wrong number');
	// The part is 5 bytes but 10 were announced: the finished object is deleted and the upload is dropped.
	const bad = await call('POST', `/api/uploads/${id}/complete`, { parts: [part] });
	assert.equal(bad.status, 400);
	assert.equal(env.MEDIA._store.has(`tmp/${id}/source.mp4`), false);
	assert.equal((await call('GET', `/api/jobs/${id}`)).status, 404);
});

test('multipart complete recovers when R2 finished but D1 failed', async () => {
	const { call, env } = await setup();
	const u = await call('POST', '/api/uploads', { name: 'a.mp4', size: 10, title: 'T' });
	const id = u.body.job_id;
	const p = await call('PUT', `/api/uploads/${id}/1`, undefined, { raw: '0123456789', headers: { 'content-length': '10' } });
	const real = env.DB.batch;
	env.DB.batch = async () => {
		env.DB.batch = real;
		throw new Error('D1 unavailable');
	};
	await assert.rejects(call('POST', `/api/uploads/${id}/complete`, { parts: [{ n: 1, etag: p.body.etag }] }));
	assert.equal(env.MEDIA._store.has(`tmp/${id}/source.mp4`), true);
	// The retry needs no parts: the file is already there.
	const again = await call('POST', `/api/uploads/${id}/complete`, { parts: [] });
	assert.equal(again.status, 200, JSON.stringify(again.body));
	assert.equal(again.body.job.state, 'fetching');
	assert.equal((await call('POST', `/api/uploads/${id}/complete`, { parts: [] })).status, 200, 'and a repeat is harmless');
});

test('an upload can be aborted while uploading, and not once it is running', async () => {
	const { call, env } = await setup();
	const u = await call('POST', '/api/uploads', { name: 'a.mp4', size: 10, title: 'T' });
	const id = u.body.job_id;
	await call('PUT', `/api/uploads/${id}/1`, undefined, { raw: '0123456789', headers: { 'content-length': '10' } });
	assert.equal((await call('DELETE', `/api/uploads/${id}`)).status, 200);
	assert.equal((await call('GET', `/api/jobs/${id}`)).status, 404);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM uploads').get().n, 0);
	assert.equal((await call('PUT', `/api/uploads/${id}/1`, undefined, { raw: '0123456789', headers: { 'content-length': '10' } })).status, 404);
	const v = await call('POST', '/api/uploads', { name: 'a.mp4', size: 10, title: 'T' });
	const p = await call('PUT', `/api/uploads/${v.body.job_id}/1`, undefined, { raw: '0123456789', headers: { 'content-length': '10' } });
	await call('POST', `/api/uploads/${v.body.job_id}/complete`, { parts: [{ n: 1, etag: p.body.etag }] });
	assert.equal((await call('DELETE', `/api/uploads/${v.body.job_id}`)).status, 409);
});

test('a Drive file name belongs to one job: another job gets name_taken, the same job may repeat itself', async () => {
	const { call } = await setup();
	await seedRecording(call);
	const mk = async () => (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await mk();
	const b = await mk();
	const ca = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	const cb = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' });
	assert.equal(ca.body.job.id, a);
	assert.equal(cb.body.job.id, b);
	const send = (id, c, runner, b2) => call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: c.body.epoch, kind: 'drive', ...b2 }, { runner });
	assert.equal((await send(a, ca, 'mini', { key: 'Sermon.mp4', state: 'intent' })).status, 200);
	assert.equal((await send(a, ca, 'mini', { key: 'Sermon.mp4', state: 'done', ref: 'id1' })).status, 200, 'its own intent, then done');
	const taken = await send(b, cb, 'mac2', { key: 'Sermon.mp4', state: 'intent' });
	assert.equal(taken.status, 409);
	assert.equal(taken.body.code, 'name_taken');
	assert.equal((await send(b, cb, 'mac2', { key: `Sermon-${b.slice(0, 8)}.mp4`, state: 'intent' })).status, 200);
	// YouTube receipts are not unique across jobs.
	assert.equal((await send(b, cb, 'mac2', { kind: 'yt', lang: 'fa', key: 'fa', state: 'intent' })).status, 200);
});

test('stage affinity: a later stage waits for the runner that holds the files, unless it has gone quiet', async () => {
	const { call, tick } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' });
	// Transcribing is up for grabs, but mini is fresh and has the files.
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' })).status, 204);
	tick(5 * 60_000);
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' })).status, 204, 'still within ten minutes');
	tick(6 * 60_000);
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' });
	assert.equal(b.status, 200, 'mini has not been seen for ten minutes');
	assert.equal(b.body.job.id, id);
	assert.equal(b.body.job.home, undefined, 'home is not shown to pages');
});

test('a revoked home holds nothing: its lease goes at once and another runner takes the next stage without waiting', async () => {
	const { call, tick } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' });
	const t = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(t.body.job.state, 'transcribing');
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.wait, null, 'mini is working on it');
	await call('POST', '/api/runner/heartbeat', {}, { runner: 'mac2' });
	assert.equal((await call('DELETE', '/api/runners/mini')).status, 200);
	const page = (await call('GET', `/api/jobs/${id}`)).body;
	assert.equal(page.job.waiting_on, 'computer', 'the revoked runner no longer holds it');
	assert.equal(page.wait.reason, 'busy', 'mac2 is on and may take it now');
	tick(1000);
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mac2' });
	assert.equal(b.status, 200, 'no ten-minute wait for a removed computer');
	assert.equal(b.body.job.id, id);
	assert.ok(b.body.epoch > t.body.epoch, 'anything the revoked computer still sends is refused');
});

test('the job page says the home computer has gone quiet and when another takes over', async () => {
	const { call, tick } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.wait.reason, 'home');
	tick(3 * 60_000);
	await call('POST', '/api/runner/heartbeat', {}, { runner: 'mac2' });
	const r = (await call('GET', `/api/jobs/${id}`)).body;
	assert.equal(r.wait.reason, 'home_quiet');
	assert.equal(r.wait.home, 'mini');
	assert.equal(r.wait.others, true);
	assert.ok(r.wait.takeover_at > r.now);
});

test('the home runner claims its own next stage straight away', async () => {
	const { call } = await setup();
	await seedRecording(call);
	await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' });
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${a.body.job.id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' });
	assert.equal((await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' })).body.job.state, 'transcribing');
});

test('report data is merged whole, usage included', async () => {
	const { call } = await setup();
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'S' })).body.job.id;
	const a = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	const r = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: a.body.epoch, stage: 'fetching', ok: true, data: { usage: { input_tokens: 10, output_tokens: 5 } } }, { runner: 'mini' });
	assert.deepEqual(r.body.job.data.usage, { input_tokens: 10, output_tokens: 5 });
});

test('/video without the slash redirects to the pages at /video/', async () => {
	const res = await route(new Request(ORIGIN + '/video?x=1'), makeEnv(), {});
	assert.equal(res.status, 301);
	assert.equal(res.headers.get('location'), '/video/?x=1');
});

// ---------------------------------------------------------------- 0.5.1: the AI check decides, and may run again

/** Fetch → transcribe → resolving, with the runner's claim for resolving returned (not reported yet). */
async function toResolving(call, texts = ['Hello church.', 'La la la.', 'Jesus loved laser us.', 'Turn to Romans eleven.', 'Amen.']) {
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday' })).body.job.id;
	for (const stage of ['fetching', 'transcribing']) {
		const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
		if (stage === 'transcribing') await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch: c.body.epoch, sentences: sentences(texts) }, { runner: 'mini' });
		await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage, ok: true, data: stage === 'transcribing' ? { duration: 30, span_guess: [0, 30] } : {} }, { runner: 'mini' });
	}
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(c.body.job.state, 'resolving');
	return { id, epoch: c.body.epoch };
}

test('AI fixes go the way of an edit: applied only over the text it saw, audited as by AI, the original kept, undone with one edit', async () => {
	const { env, call } = await setup();
	const { id, epoch } = await toResolving(call);
	const r = await call('PUT', `/api/runner/jobs/${id}/suggestions`, {
		epoch,
		items: [
			{ sid: 's0003', suggest: { words: ['laser us'], decision: 'fix', suggest: 'Jesus loved Lazarus.', from: 'Jesus loved laser us.', confidence: 'high' } },
			{ sid: 's0004', suggest: { words: ['eleven'], decision: 'ask', suggest: 'Turn to Romans 12.', options: ['Turn to Romans 11.'], meaning_changes: true } },
			{ sid: 's0001', suggest: { words: ['church'], decision: 'keep' } },
		],
		fixes: [
			{ sid: 's0003', from: 'Jesus loved laser us.', text: 'Jesus loved Lazarus.' },
			{ sid: 's0005', from: 'Amen?', text: 'Amen!' }, // not what the line says: a conflict, never applied
		],
	}, { runner: 'mini' });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.deepEqual(r.body.fixed, ['s0003']);
	assert.deepEqual(r.body.conflicts, ['s0005']);
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'resolving', ok: true }, { runner: 'mini' });
	const s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	const l3 = s.find((x) => x.sid === 's0003');
	assert.equal(l3.text, 'Jesus loved Lazarus.');
	assert.equal(l3.base, 'Jesus loved laser us.', 'the original is kept');
	assert.equal(l3.hash, await textHash('Jesus loved Lazarus.'));
	assert.equal(s.find((x) => x.sid === 's0005').text, 'Amen.');
	const audit = (await env.DB.prepare('SELECT sid, field, text, base_hash, author FROM edits WHERE job = ?').bind(id).all()).results;
	assert.deepEqual(audit, [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: await textHash('Jesus loved laser us.'), author: 'AI' }]);
	// Undo is one ordinary edit back to the original.
	const u = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: l3.base, base_hash: l3.hash }] });
	assert.deepEqual(u.body.applied, ['s0003']);
	assert.equal((await call('GET', `/api/jobs/${id}/sentences`)).body.sentences.find((x) => x.sid === 's0003').text, 'Jesus loved laser us.');
	// Fixes are refused outside resolving.
	assert.equal((await call('PUT', `/api/runner/jobs/${id}/suggestions`, { epoch, items: [], fixes: [{ sid: 's0001', from: 'Hello church.', text: 'Hi.' }] }, { runner: 'mini' })).status, 409);
});

test('the translation uses the English the AI fixed', async () => {
	const { call } = await setup();
	const { id, epoch } = await toResolving(call);
	await call('PUT', `/api/runner/jobs/${id}/suggestions`, { epoch, items: [], fixes: [{ sid: 's0003', from: 'Jesus loved laser us.', text: 'Jesus loved Lazarus.' }] }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'resolving', ok: true }, { runner: 'mini' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	const l3 = ex.body.sentences.find((x) => x.sid === 's0003');
	assert.equal(l3.text, 'Jesus loved Lazarus.');
	assert.equal(l3.hash, await textHash('Jesus loved Lazarus.'), 'translations are tied to the fixed English');
});

test('"Run the AI check again": back to resolving with a new epoch; a person\'s edits stay, open suggestions go', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	const before = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	const l1 = before.find((x) => x.sid === 's0001');
	await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0001', field: 'en', text: 'Hello, church!', base_hash: l1.hash }] });
	const r = await call('POST', `/api/jobs/${id}/recheck`, {});
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.job.state, 'resolving');
	const s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s.find((x) => x.sid === 's0001').text, 'Hello, church!', "the person's edit survives");
	assert.equal(s.find((x) => x.sid === 's0003').suggest, null, 'the unaccepted suggestion is dropped: the new check replaces it');
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(c.body.job.state, 'resolving');
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	const mine = ex.body.sentences.find((x) => x.sid === 's0001');
	assert.notEqual(mine.text, mine.base, "the runner sees the line is a person's, and leaves it alone");
	await call('PUT', `/api/runner/jobs/${id}/suggestions`, { epoch: c.body.epoch, items: [{ sid: 's0003', suggest: { decision: 'ask', suggest: 'Jesus loved Lazarus.', meaning_changes: true } }] }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'resolving', ok: true }, { runner: 'mini' });
	assert.equal((await call('GET', `/api/jobs/${id}/sentences`)).body.sentences.find((x) => x.sid === 's0003').suggest.decision, 'ask');
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'english');
});

test('"Run the AI check again" is refused once the video has moved past the English check', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const r = await call('POST', `/api/jobs/${id}/recheck`, {});
	assert.equal(r.status, 409);
	assert.equal(r.body.code, 'wrong_state');
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'check');
});

test('languages and look can be chosen while the machine stages run, without disturbing the runner', async () => {
	const { call } = await setup();
	const { id, epoch } = await toResolving(call);
	const r = await call('PUT', `/api/jobs/${id}/choices`, { style: STYLE });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.deepEqual(r.body.job.langs, ['fa', 'zh']);
	assert.equal(r.body.job.runner, 'mini', 'the running stage keeps its lease');
	assert.equal((await call('PUT', `/api/jobs/${id}/choices`, { style: { ...STYLE, layout: 'nope' } })).status, 400);
	// The runner's next write still lands: same epoch.
	assert.equal((await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'resolving', ok: true }, { runner: 'mini' })).status, 200);
	// Changed again in the English check: the last choice is the one used.
	const one = { layout: 'custom', subs: [STYLE.subs[1]] };
	const r2 = await call('PUT', `/api/jobs/${id}/choices`, { style: one });
	assert.equal(r2.status, 200, JSON.stringify(r2.body));
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	const st = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.equal(st.state, 'style');
	assert.deepEqual(st.langs, ['zh'], 'the style step opens with what was chosen');
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: st.style });
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.deepEqual(c.body.job.langs, ['zh'], 'translating reads the last choice');
	assert.equal((await call('PUT', `/api/jobs/${id}/choices`, { style: STYLE })).status, 409, 'fixed once translating starts');
});

// ---------------------------------------------------------------- 0.5.2: going back, doing a step again

async function toDone(call) {
	const { id, epoch } = await toRendering(call);
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'rendering', ok: true }, { runner: 'mini' });
	const d = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.equal(d.body.job.state, 'delivering');
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: d.body.epoch, stage: 'delivering', ok: true }, { runner: 'mini' });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'done');
	return id;
}

test('going back to the English from done keeps every edit and re-translates only the lines whose English changes', async () => {
	const { env, call } = await setup();
	const id = await toDone(call);
	let j = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.deepEqual(j.rewind, { back: ['trim', 'english', 'style', 'check'], redo: ['download', 'english', 'translate', 'burn'] });
	const rev = j.rev;
	const back = await call('POST', `/api/jobs/${id}/back`, { to: 'english' });
	assert.equal(back.status, 200, JSON.stringify(back.body));
	j = back.body.job;
	assert.equal(j.state, 'english');
	assert.equal(j.render_rev, null);
	assert.equal(j.rev, rev + 1, 'a new revision: a new render is a new delivery');
	assert.deepEqual(j.langs, ['fa', 'zh'], 'the languages and look are kept');
	let s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s[0].tr.fa.text, 'fa:s0001', 'translations are kept');
	// Change one line, then on through languages & style.
	const line = s.find((x) => x.sid === 's0003');
	assert.deepEqual((await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'en', text: 'Jesus loved Lazarus.', base_hash: line.hash }] })).body.applied, ['s0003']);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'english' })).status, 200);
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE })).status, 200);
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	assert.deepEqual(ex.body.todo, { fa: ['s0003'], zh: ['s0003'] });
	const { results } = await env.DB.prepare('SELECT text FROM job_activity WHERE job = ?').bind(id).all();
	assert.ok(results.some((r) => r.text.startsWith('Went back to the English check (from done)')), JSON.stringify(results));
});

test('going back stops a running stage: its lease is gone and its writes are refused', async () => {
	const { call } = await setup();
	const { id, epoch } = await toRendering(call);
	const back = await call('POST', `/api/jobs/${id}/back`, { to: 'check' });
	assert.equal(back.body.job.state, 'check');
	assert.equal((await call('POST', `/api/runner/jobs/${id}/renew`, { epoch }, { runner: 'mini' })).status, 409);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/report`, { epoch, stage: 'rendering', ok: true }, { runner: 'mini' })).status, 409);
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'check');
	// Back to style, on to translating, and back again mid-translation: the late translations are refused.
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'style' })).body.job.state, 'style');
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE })).status, 200);
	const t = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	assert.equal(t.body.job.state, 'translating');
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'english' })).body.job.state, 'english');
	const late = await call('PUT', `/api/runner/jobs/${id}/translations`, { epoch: t.body.epoch, lang: 'fa', items: [] }, { runner: 'mini' });
	assert.equal(late.status, 409);
});

test('back to the sermon start and end: nothing is downloaded or heard again, and the English waits for a new span', async () => {
	const { env, call } = await setup();
	const id = await toDone(call);
	const b = await call('POST', `/api/jobs/${id}/back`, { to: 'trim' });
	assert.equal(b.status, 200, JSON.stringify(b.body));
	let j = b.body.job;
	assert.equal(j.state, 'english', 'the start and end are set in the English check state');
	assert.equal(j.data.span_open, true);
	assert.equal(j.render_rev, null);
	assert.deepEqual(j.data.redo, undefined, 'no machine step is done again');
	let s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s[0].tr.fa.text, 'fa:s0001', 'translations are kept');
	// Next on the English is held until the span is set again.
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'english' })).status, 400);
	const sp = await call('POST', `/api/jobs/${id}/span`, { start: 1, end: 20 });
	assert.equal(sp.status, 200);
	j = sp.body.job;
	assert.equal(j.span_start, 1);
	assert.equal(j.data.span_open, undefined, 'setting the span closes it');
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'english' })).status, 200);
	const { results } = await env.DB.prepare('SELECT text FROM job_activity WHERE job = ?').bind(id).all();
	assert.ok(results.some((r) => r.text.startsWith('Went back to the sermon start and end (from done)')), JSON.stringify(results));
});

test('the sermon start and end can be opened again only once past the English check', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'trim' })).status, 409, 'at the English check the picker is open anyway');
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	assert.deepEqual((await call('GET', `/api/jobs/${id}`)).body.job.rewind.back, ['trim', 'english']);
	const b = await call('POST', `/api/jobs/${id}/back`, { to: 'trim' });
	assert.equal(b.body.job.data.span_open, true);
	// Going back somewhere else clears it.
	await call('POST', `/api/jobs/${id}/span`, { start: 0, end: 14 });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/back`, { to: 'trim' });
	await call('POST', `/api/jobs/${id}/redo`, { what: 'download' });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.data.span_open, undefined);
});

test('going back is only to an earlier step', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	assert.deepEqual((await call('GET', `/api/jobs/${id}`)).body.job.rewind, { back: [], redo: ['download', 'english'] });
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'english' })).status, 409);
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'nowhere' })).status, 400);
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'check' })).status, 409);
	assert.equal((await call('POST', `/api/jobs/${id}/back`, { to: 'english' })).body.job.state, 'english');
	assert.equal((await call('POST', `/api/jobs/${id}/redo`, { what: 'burn' })).status, 409);
});

test('a job made before 0.5.2 that is past the English check can go back', async () => {
	const { env, call } = await setup();
	const id = await toCheck(call);
	// As 0.5.1 left it: no rewind data anywhere, a failed delivery.
	await env.DB.prepare(`UPDATE jobs SET state = 'failed', failed_stage = 'delivering', data = '{"duration":30}' WHERE id = ?`).bind(id).run();
	const j = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.deepEqual(j.rewind.back, ['trim', 'english', 'style', 'check']);
	const b = await call('POST', `/api/jobs/${id}/back`, { to: 'english' });
	assert.equal(b.status, 200);
	assert.equal(b.body.job.state, 'english');
	assert.equal(b.body.job.failed_stage, null);
});

test('download again: fetching bypasses the cache, then the job comes back to the step it was at', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const r = await call('POST', `/api/jobs/${id}/redo`, { what: 'download' });
	assert.equal(r.body.job.state, 'fetching');
	assert.equal(r.body.job.data.return_to, 'check');
	assert.ok(r.body.job.data.redo.fetching);
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.ok(c.body.job.data.redo.fetching, 'the runner sees the bypass');
	const done = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'fetching', ok: true }, { runner: 'mini' });
	assert.equal(done.body.job.state, 'check');
	assert.equal(done.body.job.data.redo, undefined);
	assert.equal(done.body.job.data.return_to, undefined);
	const s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s[0].tr.fa.text, 'fa:s0001', 'the English and translations are untouched');
});

test("write the English again: replaces the English; keep-my-edits puts a person's edit back where the line still matches", async () => {
	const { env, call } = await setup();
	const id = await toCheck(call);
	await call('POST', `/api/jobs/${id}/back`, { to: 'english' });
	let s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	// Two person edits: s0001 will still match, s0004 will be gone from the new pass.
	for (const [sid, text] of [['s0001', 'Hello, church!'], ['s0004', 'Amen and amen.']]) {
		const line = s.find((x) => x.sid === sid);
		assert.deepEqual((await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid, field: 'en', text, base_hash: line.hash }] })).body.applied, [sid]);
	}
	const r = await call('POST', `/api/jobs/${id}/redo`, { what: 'english', keep_edits: true });
	assert.equal(r.body.job.state, 'transcribing');
	assert.equal(r.body.job.data.keep_edits, true);
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	assert.equal(c.body.job.state, 'transcribing');
	const put = await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch: c.body.epoch, sentences: sentences(['Hello church', 'La la la.', 'Jesus loved Lazarus.']) }, { runner: 'mini' });
	assert.deepEqual(put.body, { count: 3, kept: 1, lost: 1 });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'transcribing', ok: true }, { runner: 'mini' });
	const j = (await call('GET', `/api/jobs/${id}`)).body.job;
	assert.equal(j.state, 'resolving', 'then the AI check, on the new English');
	assert.equal(j.data.keep_edits, undefined);
	s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s[0].text, 'Hello, church!');
	assert.equal(s[0].base, 'Hello church');
	// Without keep_edits the new English replaces everything.
	await env.DB.prepare(`UPDATE jobs SET state = 'english', runner = NULL WHERE id = ?`).bind(id).run();
	await call('POST', `/api/jobs/${id}/redo`, { what: 'english' });
	const c2 = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	const put2 = await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch: c2.body.epoch, sentences: sentences(['Hello church', 'La la la.']) }, { runner: 'mini' });
	assert.deepEqual(put2.body, { count: 2, kept: 0, lost: 0 });
	assert.equal((await call('GET', `/api/jobs/${id}/sentences`)).body.sentences[0].text, 'Hello church');
});

test("translate again: only the untouched lines keeps a person's translation; all lines does not", async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0001', field: 'fa', text: 'human fa', base_hash: s[0].tr.fa.hash, en_hash: s[0].hash }] });
	const todo = async () => {
		const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
		assert.equal(c.body.job.state, 'translating');
		const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
		return { todo: ex.body.todo, epoch: c.body.epoch };
	};
	assert.equal((await call('POST', `/api/jobs/${id}/redo`, { what: 'translate', lines: 'untouched' })).body.job.state, 'translating');
	let t = await todo();
	assert.deepEqual(t.todo, { fa: ['s0003'], zh: ['s0001', 's0003'] });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: t.epoch, stage: 'translating', ok: true }, { runner: 'mini' });
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: b.body.epoch, stage: 'building', ok: true }, { runner: 'mini' });
	assert.equal((await call('POST', `/api/jobs/${id}/redo`, { what: 'translate', lines: 'all' })).status, 200);
	t = await todo();
	assert.deepEqual(t.todo, { fa: ['s0001', 's0003'], zh: ['s0001', 's0003'] });
});

test('burn again: a new revision for rendering, the render cache bypassed, the same text', async () => {
	const { call } = await setup();
	const id = await toDone(call);
	const before = (await call('GET', `/api/jobs/${id}`)).body.job;
	const r = await call('POST', `/api/jobs/${id}/redo`, { what: 'burn' });
	assert.equal(r.body.job.state, 'rendering');
	assert.equal(r.body.job.render_rev, before.rev + 1);
	assert.equal(r.body.job.rev, before.rev + 1);
	assert.ok(r.body.job.data.redo.rendering);
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	const done = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'rendering', ok: true }, { runner: 'mini' });
	assert.equal(done.body.job.state, 'delivering');
	assert.equal(done.body.job.data.redo, undefined);
});

// ---------------------------------------------------------------- 0.5.2: change it everywhere, safely

async function toEnglishWith(call, texts) {
	await seedRecording(call);
	const id = (await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday' })).body.job.id;
	for (const stage of ['fetching', 'transcribing', 'resolving']) {
		const c = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
		if (stage === 'transcribing') await call('PUT', `/api/runner/jobs/${id}/sentences`, { epoch: c.body.epoch, sentences: sentences(texts) }, { runner: 'mini' });
		await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage, ok: true, data: stage === 'transcribing' ? { duration: 60, span_guess: [0, 60] } : {} }, { runner: 'mini' });
	}
	return id;
}

test('change it everywhere: a preview first, then only the count the person saw; common words never go on the word list', async () => {
	const { call } = await setup();
	const id = await toEnglishWith(call, ['We can go.', 'La la la.', 'You can see laser us.', 'Then laser us rose.', 'I can.']);
	const pv = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', preview: true });
	assert.equal(pv.status, 200);
	assert.equal(pv.body.count, 2);
	assert.equal(pv.body.name_like, true);
	assert.deepEqual(pv.body.sample.map((x) => x.after), ['You can see Lazarus.', 'Then Lazarus rose.']);
	// A page from before 0.5.2 (no confirm) changes nothing.
	const stale = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', remember: true });
	assert.equal(stale.status, 409);
	assert.equal(stale.body.code, 'confirm_count');
	// "can" -> "can't" may be replaced if a person insists, but never remembered.
	const common = await call('POST', `/api/jobs/${id}/replace`, { find: 'can', replace: "can't", remember: true, confirm: 3 });
	assert.equal(common.status, 400);
	assert.equal(common.body.code, 'common_word');
	assert.equal((await call('POST', `/api/jobs/${id}/replace`, { find: 'can', replace: "can't", preview: true })).body.name_like, false);
	const ok = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', remember: true, confirm: 2 });
	assert.equal(ok.status, 200);
	assert.equal(ok.body.applied.length, 2);
	assert.ok(ok.body.op);
	const words = (await call('GET', '/api/words')).body.words;
	assert.deepEqual(words.map((w) => w.to_text), ['Lazarus']);
	assert.ok(words[0].id && words[0].added_by);
	assert.equal((await call('DELETE', `/api/words/${words[0].id}`)).status, 200);
	assert.deepEqual((await call('GET', '/api/words')).body.words, []);
	assert.equal((await call('DELETE', `/api/words/${words[0].id}`)).status, 404);
});

test('undo a change-everywhere: lines go back unless someone changed them since; old replaces are found by (author, at)', async () => {
	const { env, call } = await setup();
	const id = await toEnglishWith(call, ['Ezra spoke.', 'La la la.', 'And is ra wrote.', 'Then is ra read.', 'Amen.']);
	const r = await call('POST', `/api/jobs/${id}/replace`, { find: 'is ra', replace: 'Ezra', confirm: 2 });
	assert.deepEqual(r.body.applied, ['s0003', 's0004']);
	// Someone fixes s0004 again afterwards: undo must leave it alone and say so.
	let s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0004', field: 'en', text: 'Then Ezra read it.', base_hash: s[3].hash }] });
	const list = (await call('GET', `/api/jobs/${id}/replaces`)).body.replaces;
	assert.equal(list.length, 1);
	assert.deepEqual([list[0].find, list[0].replace, list[0].lines], ['is ra', 'Ezra', 2]);
	const u = await call('POST', `/api/jobs/${id}/replaces/${encodeURIComponent(list[0].op)}/undo`, {});
	assert.equal(u.status, 200, JSON.stringify(u.body));
	assert.deepEqual(u.body.restored, ['s0003']);
	assert.deepEqual(u.body.changed_since.map((x) => x.sid), ['s0004']);
	s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s[2].text, 'And is ra wrote.');
	assert.equal(s[3].text, 'Then Ezra read it.');
	assert.equal((await call('POST', `/api/jobs/${id}/replaces/${encodeURIComponent(list[0].op)}/undo`, {})).status, 409, 'once only');
	assert.ok((await call('GET', `/api/jobs/${id}/replaces`)).body.replaces[0].undone_at);

	// A replace made before 0.5.2: English edits by one person at one instant, no op.
	const t = 1_234_567;
	for (const [sid, text] of [['s0001', 'Ezra spoke!'], ['s0005', 'Amen!']]) {
		const cur = s.find((x) => x.sid === sid);
		await env.DB.prepare('UPDATE sentences SET text = ?, hash = ? WHERE job = ? AND sid = ?').bind(text, await textHash(text), id, sid).run();
		await env.DB.prepare(`INSERT INTO edits (job, sid, field, text, base_hash, rev, author, at) VALUES (?, ?, 'en', ?, ?, 1, 'someone@example.org', ?)`).bind(id, sid, text, cur.hash, t).run();
	}
	const legacy = (await call('GET', `/api/jobs/${id}/replaces`)).body.replaces.find((x) => x.legacy);
	assert.equal(legacy.lines, 2);
	const lu = await call('POST', `/api/jobs/${id}/replaces/${encodeURIComponent(legacy.op)}/undo`, {});
	assert.deepEqual(lu.body.restored.sort(), ['s0001', 's0005']);
	s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.deepEqual([s[0].text, s[4].text], ['Ezra spoke.', 'Amen.']);
	assert.ok((await call('GET', `/api/jobs/${id}/replaces`)).body.replaces.find((x) => x.op === legacy.op).undone_at);
});

test('undo while checking translations re-translates only the restored lines; outside the English it says go back', async () => {
	const { call } = await setup();
	const id = await toCheck(call);
	const r = await call('POST', `/api/jobs/${id}/replace`, { find: 'laser us', replace: 'Lazarus', confirm: 1 });
	assert.equal(r.status, 200);
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	assert.deepEqual(ex.body.todo, { fa: ['s0003'], zh: ['s0003'] });
	const op = (await call('GET', `/api/jobs/${id}/replaces`)).body.replaces[0].op;
	const locked = await call('POST', `/api/jobs/${id}/replaces/${encodeURIComponent(op)}/undo`, {});
	assert.equal(locked.status, 409);
	assert.match(locked.body.error, /go back to the English check/);
});

// ---------------------------------------------------------------- 0.5.2: a line with no translation

test('a line the model never translated: translating still finishes, Send waits, a person types the first translation', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	const c = await call('POST', '/api/runner/claim', { heavy_ok: false }, { runner: 'mini' });
	const ex = await call('GET', `/api/runner/jobs/${id}/export`, undefined, { runner: 'mini', headers: { 'x-epoch': String(c.body.epoch) } });
	const bySid = Object.fromEntries(ex.body.sentences.map((s) => [s.sid, s.hash]));
	await call('PUT', `/api/runner/jobs/${id}/translations`, { epoch: c.body.epoch, lang: 'fa', items: ['s0001', 's0003'].map((sid) => ({ sid, text: `fa:${sid}`, en_hash: bySid[sid] })) }, { runner: 'mini' });
	await call('PUT', `/api/runner/jobs/${id}/translations`, { epoch: c.body.epoch, lang: 'zh', items: [{ sid: 's0001', text: 'zh:s0001', en_hash: bySid.s0001 }] }, { runner: 'mini' });
	const rep = await call('POST', `/api/runner/jobs/${id}/report`, { epoch: c.body.epoch, stage: 'translating', ok: true, data: { untranslated: { zh: ['s0003'] } } }, { runner: 'mini' });
	assert.equal(rep.body.job.state, 'building');
	const b = await call('POST', '/api/runner/claim', { heavy_ok: true }, { runner: 'mini' });
	await call('POST', `/api/runner/jobs/${id}/report`, { epoch: b.body.epoch, stage: 'building', ok: true }, { runner: 'mini' });
	const send = await call('POST', `/api/jobs/${id}/advance`, { from: 'check' });
	assert.equal(send.status, 409);
	assert.equal(send.body.code, 'untranslated');
	const typed = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'zh', text: '對吧？', base_hash: '', en_hash: bySid.s0003 }] });
	assert.deepEqual(typed.body.applied, ['s0003']);
	const again = await call('POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's0003', field: 'zh', text: '是吧？', base_hash: '', en_hash: bySid.s0003 }] });
	assert.deepEqual(again.body.conflicts.map((x) => x.sid), ['s0003'], 'a second "first translation" is a conflict, not a duplicate');
	const s = (await call('GET', `/api/jobs/${id}/sentences`)).body.sentences;
	assert.equal(s.find((x) => x.sid === 's0003').tr.zh.text, '對吧？');
	assert.equal((await call('POST', `/api/jobs/${id}/advance`, { from: 'check' })).status, 200);
});

// ---------------------------------------------------------------- pause and resume (2026-12-20)

test('pause stops the running stage at once; resume starts the same stage again', async () => {
	const { env, call } = await setup();
	const { id, epoch } = await toRendering(call);
	const p = await call('POST', `/api/jobs/${id}/pause`);
	assert.equal(p.status, 200, JSON.stringify(p.body));
	assert.equal(p.body.job.state, 'failed');
	assert.equal(p.body.job.failed_stage, 'rendering');
	assert.ok(p.body.job.data.paused);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/renew`, { epoch }, { runner: 'mini' })).status, 409, 'the running stage loses its lease');
	assert.equal((await call('POST', `/api/jobs/${id}/pause`)).status, 409, 'already paused');
	const r = await call('POST', `/api/jobs/${id}/resume`);
	assert.equal(r.body.job.state, 'rendering', 'a paused render resumes rendering (not the check, as a failed one would)');
	assert.equal(r.body.job.data.paused, undefined);
	assert.equal((await call('POST', `/api/jobs/${id}/resume`)).status, 409);
	const { results } = await env.DB.prepare('SELECT text FROM job_activity WHERE job = ?').bind(id).all();
	assert.ok(results.some((x) => x.text.startsWith('Paused (by')));
	assert.ok(results.some((x) => x.text.startsWith('Resumed (by')));
});

test('the church computer can pause and resume too; a person step cannot be paused', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	assert.equal((await call('POST', `/api/jobs/${id}/pause`)).status, 409, 'nothing is running at the English check');
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	const p = await call('POST', `/api/runner/jobs/${id}/pause`, {}, { runner: 'mini' });
	assert.equal(p.status, 200, JSON.stringify(p.body));
	assert.equal(p.body.job.failed_stage, 'translating');
	assert.equal((await call('POST', `/api/runner/jobs/${id}/resume`, {}, { runner: 'mini' })).body.job.state, 'translating');
	assert.equal((await call('POST', `/api/runner/jobs/${id}/pause`, {})).status, 401, 'needs a runner key');
});

test('going back from a paused job forgets the pause; notes saved meanwhile survive the move and reports', async () => {
	const { call } = await setup();
	const id = await toEnglish(call);
	await call('POST', `/api/jobs/${id}/advance`, { from: 'english' });
	await call('POST', `/api/jobs/${id}/advance`, { from: 'style', style: STYLE });
	assert.equal((await call('POST', `/api/jobs/${id}/pause`)).status, 200);
	assert.equal((await call('PUT', `/api/jobs/${id}/notes`, { notes: 'Speakers: Zorbo' })).status, 200);
	const back = await call('POST', `/api/jobs/${id}/back`, { to: 'english' });
	assert.equal(back.status, 200, JSON.stringify(back.body));
	assert.equal(back.body.job.state, 'english');
	assert.equal(back.body.job.data.paused, undefined, 'the pause does not ride along');
	assert.equal(back.body.job.data.notes, 'Speakers: Zorbo');
});
