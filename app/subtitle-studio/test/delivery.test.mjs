// R2 delivery: the runner uploads the finished video through the Worker; the page downloads it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';
const ID = 'a'.repeat(32);
const PART = 10; // bytes: a tiny part size so a small "video" has several parts
const md5 = (u8) => createHash('md5').update(u8).digest('hex');
const video = new Uint8Array(Array.from({ length: 35 }, (_, i) => (i * 7) % 251)); // 4 parts: 10+10+10+5

async function setup() {
	const env = makeEnv({ VIDEO_PART_SIZE: String(PART) });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mac2', await sha256hex(SECRET + 'x')).run();
	// A job at delivering, held by mini at epoch 3, revision 2.
	await env.DB.prepare(
		`INSERT INTO jobs (id, title, state, source_kind, source_id, created_by, created_at, updated_at, runner, epoch, lease_until, rev, render_rev, langs)
		 VALUES (?, 'Sunday', 'delivering', 'drive', 'x', 'a@b', 1, 1, 'mini', 3, 9999999999, 2, 2, '["fa"]')`,
	).bind(ID).run();
	const call = async (method, path, body, { runner, headers = {}, raw } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer ${runner === 'mini' ? 'mini.' + SECRET : 'mac2.' + SECRET + 'x'}`;
		else if (method !== 'GET' && method !== 'HEAD') h.origin ??= ORIGIN;
		let b = raw;
		if (body !== undefined) (b = JSON.stringify(body)), (h['content-type'] = 'application/json');
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: b });
		try {
			const res = await route(req, env, {}, 1_000_000);
			const buf = new Uint8Array(await res.arrayBuffer());
			const isJson = res.headers.get('content-type')?.includes('json');
			return { status: res.status, headers: res.headers, bytes: buf, body: isJson && buf.length ? JSON.parse(new TextDecoder().decode(buf)) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	const base = `/api/runner/jobs/${ID}`;
	const start = (epoch = 3, over = {}, runner = 'mini') => call('POST', `${base}/video`, { epoch, name: 'Heartbeat-2026-12-13-sermon-fa-1080p.mp4', size: video.length, md5: md5(video), ...over }, { runner });
	const part = (n, epoch = 3, over = {}, runner = 'mini') => {
		const data = video.slice((n - 1) * PART, n * PART);
		return call('PUT', `${base}/video/parts/${n}`, undefined, { runner, raw: data, headers: { 'x-epoch': String(epoch), 'x-part-md5': md5(data), 'content-length': String(data.length), ...over } });
	};
	const complete = (epoch = 3, runner = 'mini') => call('POST', `${base}/video/complete`, { epoch }, { runner });
	return { env, call, start, part, complete };
}

const KEY = `jobs/${ID}/out/Heartbeat-2026-12-13-sermon-fa-1080p-r2.mp4`;

test('upload, resume, complete: the receipt carries size and MD5 and the object is under jobs/, not tmp/', async () => {
	const { env, start, part, complete } = await setup();
	const s = await start();
	assert.equal(s.status, 200, JSON.stringify(s.body));
	assert.equal(s.body.parts, 4);
	assert.equal(s.body.part_size, PART);
	assert.deepEqual(s.body.have, {});
	assert.equal(env.DB._db.prepare(`SELECT state FROM deliveries WHERE job = ? AND kind = 'r2'`).get(ID).state, 'intent');
	assert.equal((await part(1)).status, 200);
	assert.equal((await part(3)).status, 200);
	// The runner restarts: start again resumes and says which parts (and MD5s) are stored.
	const again = await start();
	assert.deepEqual(Object.keys(again.body.have), ['1', '3']);
	assert.equal(again.body.have[1], md5(video.slice(0, PART)));
	const early = await complete();
	assert.equal(early.status, 409);
	assert.equal(early.body.code, 'missing_parts');
	assert.match(early.body.error, /2,4/);
	assert.equal((await part(2)).status, 200);
	assert.equal((await part(4)).status, 200);
	const done = await complete();
	assert.equal(done.status, 200, JSON.stringify(done.body));
	assert.deepEqual(env.MEDIA._store.get(KEY), video);
	assert.equal(env.MEDIA._meta.get(KEY).md5, md5(video));
	assert.equal(env.MEDIA._meta.get(KEY).epoch, '3');
	const d = env.DB._db.prepare(`SELECT * FROM deliveries WHERE job = ? AND kind = 'r2'`).get(ID);
	assert.equal(d.state, 'done');
	assert.equal(d.rev, 2);
	assert.equal(d.key, `out/Heartbeat-2026-12-13-sermon-fa-1080p-r2.mp4`);
	assert.equal(d.size, video.length);
	assert.equal(d.md5, md5(video));
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_parts').get().n, 0, 'upload bookkeeping is cleaned up');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_uploads').get().n, 0);
	// A repeated complete, and a repeated start, are harmless.
	assert.equal((await complete()).status, 200);
	const restart = await start();
	assert.equal(restart.body.done, true);
});

test('a part with a wrong checksum, wrong size or number is refused and stores nothing', async () => {
	const { env, start, part } = await setup();
	await start();
	const bad = await part(1, 3, { 'x-part-md5': 'f'.repeat(32) });
	assert.equal(bad.status, 422);
	assert.equal(bad.body.code, 'part_md5');
	assert.equal((await part(1, 3, { 'x-part-md5': 'nope' })).status, 400);
	assert.equal((await part(5)).status, 400, 'only parts 1..4');
	const short = await part(4, 3, { 'content-length': '3' });
	assert.equal(short.status, 413);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_parts').get().n, 0);
});

test('every video write is fenced by the epoch and the job; a wrong or malformed name is refused', async () => {
	const { env, start, part, complete, call } = await setup();
	assert.equal((await start(2)).status, 409, 'an old epoch');
	assert.equal((await start(3, {}, 'mac2')).status, 409, 'a runner that does not hold the job');
	assert.equal((await start(3, { name: '../evil.mp4' })).status, 400);
	assert.equal((await start(3, { name: 'a/b.mp4' })).status, 400);
	assert.equal((await start(3, { md5: 'xyz' })).status, 400);
	assert.equal((await start(3, { size: 0 })).status, 400);
	assert.equal((await start(3, { size: 21 * 1024 ** 3 })).status, 400);
	assert.equal((await start()).status, 200);
	assert.equal((await part(1, 2)).status, 409);
	assert.equal((await part(1, 3, {}, 'mac2')).status, 409);
	assert.equal((await part(1, undefined, { 'x-epoch': undefined })).status, 409);
	assert.equal((await complete(2)).status, 409);
	assert.equal((await complete(3, 'mac2')).status, 409);
	// Not while the job is in another stage.
	env.DB._db.exec(`UPDATE jobs SET state = 'rendering'`);
	const s = await start();
	assert.equal(s.status, 409);
	assert.equal(s.body.code, 'wrong_stage');
	// r2 receipts only come from a real upload, never from the generic receipt call.
	env.DB._db.exec(`UPDATE jobs SET state = 'delivering'`);
	const sneak = await call('POST', `/api/runner/jobs/${ID}/delivery`, { epoch: 3, kind: 'r2', key: 'out/x.mp4', state: 'done' }, { runner: 'mini' });
	assert.equal(sneak.status, 400);
});

test('the fence is in the statements: a lease lost mid-upload writes no part and no receipt', async () => {
	const { env, start, part, complete } = await setup();
	await start();
	// The lease is taken over while R2 is still taking the part.
	const real = env.MEDIA.resumeMultipartUpload;
	env.MEDIA.resumeMultipartUpload = (key, uid) => {
		const mp = real(key, uid);
		return {
			...mp,
			uploadPart: async (n, b) => {
				env.DB._db.exec(`UPDATE jobs SET epoch = epoch + 1, runner = 'mac2'`);
				return mp.uploadPart(n, b);
			},
		};
	};
	const p = await part(1);
	assert.equal(p.status, 409);
	assert.equal(p.body.code, 'stale_epoch');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_parts').get().n, 0);
	env.MEDIA.resumeMultipartUpload = real;
	// The new holder (epoch 4) finishes: the old runner's complete is refused.
	assert.equal((await complete(3)).status, 409);
	assert.equal(env.DB._db.prepare(`SELECT state FROM deliveries WHERE kind = 'r2'`).get().state, 'intent');
});

test('a receipt for a file written at a higher epoch is not replaced from a lower one', async () => {
	const { env, start } = await setup();
	env.MEDIA._store.set(KEY, new Uint8Array([1]));
	env.MEDIA._meta.set(KEY, { epoch: '9', md5: 'a'.repeat(32) });
	const s = await start();
	assert.equal(s.status, 409);
	assert.equal(s.body.code, 'stale_epoch');
});

test('a changed file (re-render) restarts the upload; a finished identical object just gets its receipt', async () => {
	const { env, start, part } = await setup();
	await start();
	await part(1);
	const other = await start(3, { size: 12, md5: 'b'.repeat(32) });
	assert.equal(other.status, 200);
	assert.equal(other.body.parts, 2);
	assert.deepEqual(other.body.have, {}, 'old parts of the old file are gone');
	assert.equal(env.MEDIA._uploads.size, 1, 'the old multipart upload was aborted');
	// Died after R2 finished but before the receipt: same bytes at the key.
	env.MEDIA._store.set(KEY, video);
	env.MEDIA._meta.set(KEY, { epoch: '3', md5: md5(video) });
	const s = await start();
	assert.equal(s.body.done, true);
	const d = env.DB._db.prepare(`SELECT state, size FROM deliveries WHERE kind = 'r2'`).get();
	assert.deepEqual({ ...d }, { state: 'done', size: video.length });
});

async function uploaded(t) {
	const k = await setup();
	await k.start();
	for (const n of [1, 2, 3, 4]) await k.part(n);
	await k.complete();
	return k;
}

test('the page: size and name on the job, a download with a filename, ranges for big files, 416 past the end', async () => {
	const { call, env } = await uploaded();
	const j = await call('GET', `/api/jobs/${ID}`);
	assert.equal(j.body.video.size, video.length);
	assert.equal(j.body.video.name, 'Heartbeat-2026-12-13-sermon-fa-1080p-r2.mp4');
	assert.equal(j.body.video.current, true);
	const url = `/api/jobs/${ID}/artifact/out/${j.body.video.name}`;
	const full = await call('GET', url);
	assert.equal(full.status, 200);
	assert.equal(full.headers.get('content-disposition'), `attachment; filename="${j.body.video.name}"`);
	assert.equal(full.headers.get('content-type'), 'video/mp4');
	assert.equal(full.headers.get('accept-ranges'), 'bytes');
	assert.equal(full.headers.get('content-length'), String(video.length));
	assert.deepEqual(full.bytes, video);
	const mid = await call('GET', url, undefined, { headers: { range: 'bytes=5-14' } });
	assert.equal(mid.status, 206);
	assert.equal(mid.headers.get('content-range'), `bytes 5-14/${video.length}`);
	assert.deepEqual(mid.bytes, video.slice(5, 15));
	const open = await call('GET', url, undefined, { headers: { range: 'bytes=30-' } });
	assert.equal(open.headers.get('content-range'), `bytes 30-34/${video.length}`);
	assert.deepEqual(open.bytes, video.slice(30));
	const tail = await call('GET', url, undefined, { headers: { range: 'bytes=-4' } });
	assert.equal(tail.status, 206);
	assert.equal(tail.headers.get('content-range'), `bytes 31-34/${video.length}`);
	assert.deepEqual(tail.bytes, video.slice(31));
	const over = await call('GET', url, undefined, { headers: { range: 'bytes=20-999' } });
	assert.equal(over.headers.get('content-range'), `bytes 20-34/${video.length}`, 'an end past the file is clipped');
	assert.equal((await call('GET', url, undefined, { headers: { range: 'bytes=900-' } })).status, 416);
	const head = await call('HEAD', url);
	assert.equal(head.status, 200);
	assert.equal(head.headers.get('content-length'), String(video.length));
	assert.equal(head.bytes.length, 0);
	// Previews stay inline.
	env.MEDIA._store.set(`tmp/${ID}/previews/test-720p.mp4`, new Uint8Array([1, 2, 3]));
	const prev = await call('GET', `/api/jobs/${ID}/artifact/previews/test-720p.mp4`);
	assert.equal(prev.headers.get('content-disposition'), null);
});

test('the video needs the page sign-in: the runner bearer token is not a page credential', async () => {
	const { env, call } = await uploaded();
	env.DEV_NO_ACCESS = '';
	const res = await call('GET', `/api/jobs/${ID}/artifact/out/Heartbeat-2026-12-13-sermon-fa-1080p-r2.mp4`);
	assert.equal(res.status, 401);
});

test('delete: only a done job, removes the object, keeps a receipt marked deleted', async () => {
	const { call, env } = await uploaded();
	assert.equal((await call('DELETE', `/api/jobs/${ID}/video`)).status, 409, 'still delivering');
	env.DB._db.exec(`UPDATE jobs SET state = 'done'`);
	const r = await call('DELETE', `/api/jobs/${ID}/video`);
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.deleted, 1);
	assert.equal(env.MEDIA._store.has(KEY), false);
	assert.equal(env.DB._db.prepare(`SELECT state FROM deliveries WHERE kind = 'r2'`).get().state, 'deleted');
	const j = await call('GET', `/api/jobs/${ID}`);
	assert.equal(j.body.video, null);
	assert.equal((await call('GET', `/api/jobs/${ID}/artifact/out/Heartbeat-2026-12-13-sermon-fa-1080p-r2.mp4`)).status, 404);
	assert.equal((await call('DELETE', `/api/jobs/${ID}/video`, undefined, { headers: { origin: 'https://evil.example' } })).status, 403, 'a mutation must come from our own pages');
});

test('a runner reports what it can deliver; the page learns of Drive only while one is online', async () => {
	const { call } = await setup();
	let j = await call('GET', `/api/jobs/${ID}`);
	assert.deepEqual(j.body.delivers, [], 'nobody online');
	await call('POST', '/api/runner/heartbeat', { version: '0.2.0', delivers: ['r2'] }, { runner: 'mini' });
	j = await call('GET', `/api/jobs/${ID}`);
	assert.deepEqual(j.body.delivers, ['r2']);
	await call('POST', '/api/runner/heartbeat', { version: '0.2.0', delivers: ['r2', 'drive', 'bogus'] }, { runner: 'mini' });
	j = await call('GET', `/api/jobs/${ID}`);
	assert.deepEqual(j.body.delivers, ['drive', 'r2']);
});

test('a lease lost while the upload is opened leaves no upload row and no receipt, and the multipart is aborted', async () => {
	const { env, start } = await setup();
	const real = env.MEDIA.createMultipartUpload;
	env.MEDIA.createMultipartUpload = async (...a) => {
		const mp = await real(...a);
		env.DB._db.exec(`UPDATE jobs SET epoch = epoch + 1, runner = 'mac2'`);
		return mp;
	};
	const s = await start();
	assert.equal(s.status, 409);
	assert.equal(s.body.code, 'stale_epoch');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_uploads').get().n, 0);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM deliveries').get().n, 0);
	assert.equal(env.MEDIA._uploads.size, 0, 'the orphan multipart was aborted');
});

test('a multipart R2 has dropped: part and complete answer 410 upload_gone and clear the rows; start opens a new one', async () => {
	const { env, start, part, complete } = await setup();
	await start();
	await part(1);
	env.MEDIA._uploads.clear(); // R2's 7-day lifecycle abort
	const p = await part(2);
	assert.equal(p.status, 410);
	assert.equal(p.body.code, 'upload_gone');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_uploads').get().n, 0);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_parts').get().n, 0);
	const again = await start();
	assert.deepEqual(again.body.have, {}, 'restarts from nothing');
	for (const n of [1, 2, 3, 4]) assert.equal((await part(n)).status, 200);
	env.MEDIA._uploads.clear();
	const c = await complete();
	assert.equal(c.status, 410);
	assert.equal(c.body.code, 'upload_gone');
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_uploads').get().n, 0);
	// Fenced: a stale runner's 410 path does not clear the new holder's rows.
	await start();
	env.MEDIA._uploads.clear();
	env.DB._db.exec(`UPDATE jobs SET epoch = epoch + 1, runner = 'mac2'`);
	assert.equal((await part(1, 3)).status, 409);
	assert.equal(env.DB._db.prepare('SELECT count(*) n FROM video_uploads').get().n, 1);
});

test('start: an upload row older than 6 days is aborted and replaced', async () => {
	const { env, start, part } = await setup();
	await start();
	await part(1);
	const old = env.DB._db.prepare('SELECT upload_id FROM video_uploads').get().upload_id;
	env.DB._db.exec('UPDATE video_uploads SET created_at = -1000000000');
	const s = await start();
	assert.equal(s.status, 200);
	const row = env.DB._db.prepare('SELECT upload_id FROM video_uploads').get();
	assert.notEqual(row.upload_id, old);
	assert.deepEqual(s.body.have, {});
	assert.equal(env.MEDIA._uploads.has(old), false);
});

test('delete: receipts are marked first, and an object whose receipt is not done is kept', async () => {
	const { call, env } = await uploaded();
	env.DB._db.exec(`UPDATE jobs SET state = 'done'`);
	// The receipt is no longer 'done' by the time delete runs (a re-render took it over): its object stays.
	env.DB._db.exec(`UPDATE deliveries SET state = 'intent'`);
	const r = await call('DELETE', `/api/jobs/${ID}/video`);
	assert.equal(r.body.deleted, 0);
	assert.equal(env.MEDIA._store.has(KEY), true);
	// The receipt already reads 'deleted' when R2 is asked to delete.
	env.DB._db.exec(`UPDATE deliveries SET state = 'done'`);
	let seen;
	const realDel = env.MEDIA.delete;
	env.MEDIA.delete = async (k) => {
		seen = env.DB._db.prepare(`SELECT state FROM deliveries WHERE kind = 'r2'`).get().state;
		return realDel(k);
	};
	const r2 = await call('DELETE', `/api/jobs/${ID}/video`);
	assert.equal(r2.body.deleted, 1);
	assert.equal(seen, 'deleted');
});
