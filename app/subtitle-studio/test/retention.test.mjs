// Privacy retention: a finished job's text and R2 objects are deleted 30 days after it is done (or failed),
// by the runner heartbeat and by the hourly Cron Trigger; "Delete now" does it at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { DAY_MS } from '../src/limits.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';
const T0 = 1_800_000_000_000;
const idOf = (c) => c.repeat(32);

/** Fire the Cron Trigger at a chosen time (the handler reads the real clock, so hold it still). */
async function cron(env, at) {
	const real = Date.now;
	Date.now = () => at;
	try {
		await worker.scheduled({ cron: '17 * * * *' }, env, {});
	} finally {
		Date.now = real;
	}
}

async function setup(vars = {}) {
	const env = makeEnv({ MIN_RUNNER_VERSION: '0.1.0', ...vars });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	let clock = T0;
	const call = async (method, path, body, { runner, headers = {} } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer mini.${SECRET}`;
		else if (method !== 'GET') h.origin ??= ORIGIN;
		if (body !== undefined) h['content-type'] = 'application/json';
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		try {
			const res = await route(req, env, {}, clock);
			const text = await res.text();
			return { status: res.status, body: text ? (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	return { env, call, tick: (ms) => (clock += ms), now: () => clock };
}

/** A finished job with text, edit history, a delivery receipt of each kind, and R2 files. */
async function seedJob(env, id, { state = 'done', updated = T0 } = {}) {
	const db = env.DB;
	await db
		.prepare(
			`INSERT INTO jobs (id, title, date, source_kind, source_id, state, error, created_by, created_at, updated_at, langs, style, rev, render_rev, duration, tokens_used, data)
			 VALUES (?, 'Private elders meeting', '2026-11-01', 'upload', 'source.mp4', ?, ?, 'a@b', ?, ?, '["fa","zh"]', '{"font":"x"}', 3, 3, 3600, 1234, '{"qa":{"issues":["secret words"]},"delivered":{"local":"/Users/x/Private elders meeting.mp4"}}')`,
		)
		.bind(id, state, state === 'failed' ? 'could not read: private words' : null, updated - DAY_MS, updated)
		.run();
	await db.prepare(`INSERT INTO sentences (job, sid, idx, start, end, kind, base, text, hash, suggest) VALUES (?, 's1', 0, 0, 2, 'speech', 'hello secret', 'hello secret', 'h1', '{"x":"y"}')`).bind(id).run();
	await db.prepare(`INSERT INTO translations (job, sid, lang, text, en_hash, source, hash) VALUES (?, 's1', 'fa', 'secret fa', 'h1', 'mt', 'h2')`).bind(id).run();
	await db.prepare(`INSERT INTO edits (job, sid, field, text, base_hash, rev, author, at) VALUES (?, 's1', 'en', 'hello secret', 'h0', 1, 'a@b', 1)`).bind(id).run();
	await db.prepare(`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at, size, md5) VALUES (?, 'local', '', 3, 'Private elders meeting.mp4', 'done', '/Users/x/Private elders meeting.mp4', 1, 999, ?)`).bind(id, 'd'.repeat(32)).run();
	await db.prepare(`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at, size, md5) VALUES (?, 'r2', '', 3, 'out/v-r3.mp4', 'done', 'out/v-r3.mp4', 1, 5, ?)`).bind(id, 'e'.repeat(32)).run();
	for (const k of [`tmp/${id}/audio-32k.m4a`, `tmp/${id}/frames/1.jpg`, `tmp/${id}/previews/a.jpg`, `tmp/${id}/qa/q.json`, `tmp/${id}/source.mp4`, `jobs/${id}/out/v-r3.mp4`, `jobs/${id}/captions.json`]) await env.MEDIA.put(k, 'x');
}

const row = (env, id) => env.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first();
const count = async (env, table, id) => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${table} WHERE job = ?`).bind(id).first()).n;
const keysOf = (env, id) => [...env.MEDIA._store.keys()].filter((k) => k.includes(id));

test('text is deleted 30 days after done, not before', async () => {
	const { env, call, tick } = await setup();
	const id = idOf('a');
	await seedJob(env, id);
	tick(29 * DAY_MS + 23 * 3600_000);
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	assert.equal((await row(env, id)).purged_at, null);
	assert.equal(await count(env, 'sentences', id), 1);
	assert.equal(keysOf(env, id).length, 7);
	tick(2 * 3600_000);
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	assert.ok((await row(env, id)).purged_at);
	assert.equal(await count(env, 'sentences', id), 0);
});

test('only the text goes: metadata, receipts and token counts stay; R2 is emptied', async () => {
	const { env, tick, now } = await setup();
	const id = idOf('a');
	const other = idOf('b');
	await seedJob(env, id);
	await seedJob(env, other, { updated: T0 + 40 * DAY_MS });
	await env.DB.prepare(`INSERT INTO uploads (job, upload_id, r2_key, size, done) VALUES (?, 'u-gone', ?, 1, 1)`).bind(id, `tmp/${id}/source.mp4`).run();
	const mp = await env.MEDIA.createMultipartUpload(`jobs/${id}/out/next.mp4`);
	await env.DB.prepare(`INSERT INTO video_uploads (job, rev, upload_id, r2_key, size, md5, part_size, created_at) VALUES (?, 4, ?, ?, 1, 'm', 1, 1)`).bind(id, mp.uploadId, `jobs/${id}/out/next.mp4`).run();
	await env.DB.prepare(`INSERT INTO video_parts (job, rev, n, etag, md5) VALUES (?, 4, 1, 'e', 'm')`).bind(id).run();
	tick(31 * DAY_MS);
	await cron(env, now());
	const j = await row(env, id);
	assert.equal(j.title, 'Deleted after 30 days');
	assert.equal(j.source_id, '');
	assert.equal(j.data, '{}');
	assert.equal(j.error, null);
	assert.equal(j.purge_pending, 0);
	// Kept: who/when, state, languages, style, duration, tokens, dates.
	assert.deepEqual([j.state, j.date, j.created_by, j.langs, j.style, j.duration, j.tokens_used, j.rev], ['done', '2026-11-01', 'a@b', '["fa","zh"]', '{"font":"x"}', 3600, 1234, 3]);
	for (const t of ['sentences', 'translations', 'edits', 'uploads', 'video_uploads', 'video_parts']) assert.equal(await count(env, t, id), 0, t);
	// Receipts: the local one is untouched, the R2 one says its copy is gone.
	const d = (await env.DB.prepare('SELECT kind, key, state, size, md5 FROM deliveries WHERE job = ? ORDER BY kind').bind(id).all()).results;
	assert.deepEqual(d, [
		{ kind: 'local', key: `deleted-${id}`, state: 'done', size: 999, md5: 'd'.repeat(32) },
		{ kind: 'r2', key: `deleted-${id}`, state: 'deleted', size: 5, md5: 'e'.repeat(32) },
	]);
	// Names and paths are gone from every receipt column.
	const refs = (await env.DB.prepare('SELECT ref FROM deliveries WHERE job = ?').bind(id).all()).results;
	assert.ok(refs.every((r) => r.ref === 'deleted'));
	assert.ok(!JSON.stringify((await env.DB.prepare('SELECT * FROM deliveries WHERE job = ?').bind(id).all()).results).includes('elders'));
	assert.deepEqual(keysOf(env, id), []);
	assert.equal(env.MEDIA._uploads.has(mp.uploadId), false);
	// A job that is not old enough keeps everything.
	assert.equal(keysOf(env, other).length, 7);
	assert.equal(await count(env, 'sentences', other), 1);
});

test('failed jobs are purged too; an expired one keeps its "expired" reason', async () => {
	const { env, tick, now } = await setup();
	await seedJob(env, idOf('a'), { state: 'failed' });
	await seedJob(env, idOf('b'), { state: 'failed' });
	await env.DB.prepare(`UPDATE jobs SET error = 'expired' WHERE id = ?`).bind(idOf('b')).run();
	tick(31 * DAY_MS);
	await cron(env, now());
	assert.equal((await row(env, idOf('a'))).error, null);
	assert.equal((await row(env, idOf('b'))).error, 'expired');
	assert.ok((await row(env, idOf('a'))).purged_at);
});

test('unfinished jobs are never purged, however old', async () => {
	const { env, tick, now } = await setup({ JOB_IDLE_DAYS: '1000' });
	await seedJob(env, idOf('a'), { state: 'check' });
	tick(100 * DAY_MS);
	await cron(env, now());
	assert.equal((await row(env, idOf('a'))).purged_at, null);
	assert.equal(await count(env, 'sentences', idOf('a')), 1);
});

test('JOB_TEXT_DAYS is a Worker var', async () => {
	const { env, tick, now } = await setup({ JOB_TEXT_DAYS: '3' });
	await seedJob(env, idOf('a'));
	tick(2 * DAY_MS);
	await cron(env, now());
	assert.equal((await row(env, idOf('a'))).purged_at, null);
	tick(2 * DAY_MS);
	await cron(env, now());
	assert.ok((await row(env, idOf('a'))).purged_at);
});

test('one job failing does not stop the batch; the unfinished R2 cleanup is retried', async () => {
	const { env, tick, now } = await setup();
	await seedJob(env, idOf('a'));
	await seedJob(env, idOf('b'));
	tick(31 * DAY_MS);
	const realList = env.MEDIA.list;
	env.MEDIA.list = async (o) => {
		if (o.prefix.includes(idOf('a'))) throw new Error('R2 is down');
		return realList(o);
	};
	const errors = [];
	const realErr = console.error;
	console.error = (...a) => errors.push(a.join(' '));
	try {
		await cron(env, now());
	} finally {
		console.error = realErr;
	}
	assert.ok(errors.some((e) => e.includes('R2 cleanup incomplete')));
	// B is fully purged. A's text is gone (privacy first) and its R2 side is marked pending.
	const b = await row(env, idOf('b'));
	assert.ok(b.purged_at && b.purge_pending === 0);
	assert.deepEqual(keysOf(env, idOf('b')), []);
	const a = await row(env, idOf('a'));
	assert.ok(a.purged_at && a.purge_pending === 1);
	assert.equal(await count(env, 'sentences', idOf('a')), 0);
	assert.equal(keysOf(env, idOf('a')).length, 7);
	// R2 comes back: the next sweep finishes A.
	env.MEDIA.list = realList;
	tick(3600_000);
	await cron(env, now());
	assert.equal((await row(env, idOf('a'))).purge_pending, 0);
	assert.deepEqual(keysOf(env, idOf('a')), []);
});

test('a failure in the sweep itself costs neither the heartbeat nor the cron', async () => {
	const { env, call, tick, now } = await setup();
	await seedJob(env, idOf('a'));
	tick(31 * DAY_MS);
	const realPrepare = env.DB.prepare;
	env.DB.prepare = (sql) => {
		if (/FROM jobs WHERE \(purged_at IS NULL/.test(sql)) throw new Error('D1 hiccup');
		return realPrepare(sql);
	};
	const realErr = console.error;
	console.error = () => {};
	try {
		assert.equal((await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true })).status, 200);
		await cron(env, now()); // does not throw
	} finally {
		console.error = realErr;
		env.DB.prepare = realPrepare;
	}
	assert.equal((await row(env, idOf('a'))).purged_at, null);
});

test('the cron handler needs no runner: it expires idle jobs and purges old ones', async () => {
	const { env, tick, now } = await setup({ MAX_OPEN_JOBS: '1000' });
	await seedJob(env, idOf('a'));
	await seedJob(env, idOf('c'), { state: 'check', updated: T0 });
	tick(31 * DAY_MS);
	await cron(env, now());
	assert.ok((await row(env, idOf('a'))).purged_at);
	const c = await row(env, idOf('c'));
	assert.equal(c.state, 'failed');
	assert.equal(c.error, 'expired');
	assert.equal(c.purged_at, null); // expired just now: its own 30 days start now
});

test('wrangler.jsonc: a route and an hourly cron together, JOB_TEXT_DAYS 30', async () => {
	const { readFileSync } = await import('node:fs');
	const cfg = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
	const j = JSON.parse(cfg);
	assert.ok(j.routes?.length && j.triggers.crons.length === 1);
	assert.match(j.triggers.crons[0], /^\d+ \* \* \* \*$/);
	assert.equal(j.vars.JOB_TEXT_DAYS, '30');
});

// ------------------------------------------------------------ delete now

test('Delete now: Access user with our Origin, done or failed jobs only', async () => {
	const { env, call } = await setup();
	await seedJob(env, idOf('a'));
	await seedJob(env, idOf('b'), { state: 'failed' });
	await seedJob(env, idOf('c'), { state: 'check' });
	assert.equal((await call('POST', `/api/jobs/${idOf('a')}/purge`, {}, { headers: { origin: 'https://evil.example' } })).status, 403);
	assert.equal((await call('POST', `/api/jobs/${idOf('a')}/purge`, {}, { headers: { origin: '' } })).status, 403);
	assert.equal((await row(env, idOf('a'))).purged_at, null);
	const c = await call('POST', `/api/jobs/${idOf('c')}/purge`, {});
	assert.equal(c.status, 409);
	assert.equal(c.body.code, 'wrong_state');
	assert.equal((await call('POST', `/api/jobs/${'f'.repeat(32)}/purge`, {})).status, 404);
	const ok = await call('POST', `/api/jobs/${idOf('a')}/purge`, {});
	assert.equal(ok.status, 200);
	assert.ok(ok.body.job.purged_at);
	assert.equal(ok.body.job.title, 'Deleted');
	assert.equal(await count(env, 'sentences', idOf('a')), 0);
	assert.deepEqual(keysOf(env, idOf('a')), []);
	assert.equal((await call('POST', `/api/jobs/${idOf('b')}/purge`, {})).status, 200);
	const again = await call('POST', `/api/jobs/${idOf('a')}/purge`, {});
	assert.equal(again.status, 409);
	assert.equal(again.body.code, 'purged');
	// A runner token is not a person: the runner area does not offer it.
	assert.equal((await call('POST', `/api/runner/jobs/${idOf('c')}/purge`, {}, { runner: true })).status, 404);
	assert.equal((await row(env, idOf('c'))).purged_at, null);
});

test('a purged job refuses edits, restyle, retry, advance, span, publish and replace with a clear 409', async () => {
	const { env, call } = await setup();
	for (const [c, state] of [['a', 'done'], ['b', 'failed']]) {
		await seedJob(env, idOf(c), { state });
		await env.DB.prepare(`UPDATE jobs SET failed_stage = ? WHERE id = ?`).bind(state === 'failed' ? 'translating' : null, idOf(c)).run();
		await call('POST', `/api/jobs/${idOf(c)}/purge`, {});
	}
	const style = { layout: 'split', subs: [{ lang: 'fa', size: 'L', pos: 'top', look: 'outline', color: 'white' }, { lang: 'zh', size: 'L', pos: 'bottom', look: 'outline', color: 'white' }] };
	for (const id of [idOf('a'), idOf('b')]) {
		const attempts = [
			['POST', `/api/jobs/${id}/edits`, { edits: [{ sid: 's1', field: 'en', text: 'x', base_hash: 'h1' }] }],
			['POST', `/api/jobs/${id}/replace`, { find: 'a', replace: 'b' }],
			['POST', `/api/jobs/${id}/span`, { start: 0, end: 5 }],
			['POST', `/api/jobs/${id}/advance`, { from: 'english' }],
			['POST', `/api/jobs/${id}/retry`, {}],
			['POST', `/api/jobs/${id}/restyle`, { style }],
			['POST', `/api/jobs/${id}/publish-tracks`, {}],
		];
		for (const [m, p, b] of attempts) {
			const r = await call(m, p, b);
			assert.equal(r.status, 409, `${p} -> ${r.status}`);
			assert.equal(r.body.code, 'purged', p);
			assert.match(r.body.error, /deleted/);
		}
		const j = await row(env, id);
		assert.ok(['done', 'failed'].includes(j.state));
	}
	// The job page still opens, and lists show it as purged.
	const page = await call('GET', `/api/jobs/${idOf('a')}`);
	assert.ok(page.body.job.purged_at);
	assert.ok((await call('GET', '/api/jobs')).body.jobs.every((j) => j.purged_at));
});

test('the runner is told to delete the working folders of purged jobs (and still of expired ones)', async () => {
	const { env, call, tick } = await setup();
	await seedJob(env, idOf('a'));
	await seedJob(env, idOf('b'));
	await seedJob(env, idOf('c'), { state: 'failed' });
	await env.DB.prepare(`UPDATE jobs SET error = 'expired' WHERE id = ?`).bind(idOf('c')).run();
	await call('POST', `/api/jobs/${idOf('a')}/purge`, {});
	const ex = (await call('GET', '/api/runner/expired', undefined, { runner: true })).body.ids;
	assert.ok(ex.includes(idOf('a')) && ex.includes(idOf('c')) && !ex.includes(idOf('b')));
	// A purge long past is no longer listed.
	tick(61 * DAY_MS);
	await env.DB.prepare(`UPDATE jobs SET updated_at = ? WHERE id = ?`).bind(T0 + 61 * DAY_MS, idOf('c')).run();
	assert.ok(!(await call('GET', '/api/runner/expired', undefined, { runner: true })).body.ids.includes(idOf('a')));
});

test('a job restyled while the sweep runs is left alone (the claim is guarded)', async () => {
	const { env, tick, now } = await setup();
	await seedJob(env, idOf('a'));
	tick(31 * DAY_MS);
	await env.DB.prepare(`UPDATE jobs SET state = 'rendering', updated_at = ? WHERE id = ?`).bind(T0 + 31 * DAY_MS, idOf('a')).run();
	await cron(env, now());
	assert.equal((await row(env, idOf('a'))).purged_at, null);
	assert.equal(await count(env, 'sentences', idOf('a')), 1);
});

test('receipt names and paths are scrubbed for every kind, including Drive (unique key per job)', async () => {
	const { env, call } = await setup();
	for (const c of ['a', 'b']) {
		await seedJob(env, idOf(c));
		await env.DB.prepare(`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at) VALUES (?, 'drive', '', 3, 'Elders-private.mp4', 'done', 'Drive/Elders-private.mp4', 1)`).bind(idOf(c)).run().catch(() => {});
		await env.DB.prepare(`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at) VALUES (?, 'yt', 'fa', 3, 'fa', 'done', 'trackid', 1)`).bind(idOf(c)).run();
	}
	// Two jobs cannot share a Drive name, so only 'a' has the Drive receipt; both are purged without a unique clash.
	assert.equal((await call('POST', `/api/jobs/${idOf('a')}/purge`, {})).status, 200);
	assert.equal((await call('POST', `/api/jobs/${idOf('b')}/purge`, {})).status, 200);
	const all = (await env.DB.prepare('SELECT kind, key, ref FROM deliveries').all()).results;
	assert.ok(all.length >= 6 && all.every((r) => r.key.startsWith('deleted-') && r.ref === 'deleted'), JSON.stringify(all));
});

test('the heartbeat answers first: the purge goes to ctx.waitUntil, expiry stays awaited', async () => {
	const { env, tick } = await setup({ MAX_OPEN_JOBS: '1000' });
	await seedJob(env, idOf('a'));
	await seedJob(env, idOf('c'), { state: 'check', updated: T0 });
	tick(31 * DAY_MS);
	const pending = [];
	const ctx = { waitUntil: (p) => pending.push(p) };
	const mk = () => new Request(ORIGIN + '/video/api/runner/heartbeat', { method: 'POST', headers: { authorization: `Bearer mini.${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ version: '0.4.0' }) });
	const res = await route(mk(), env, ctx, T0 + 31 * DAY_MS);
	assert.equal(res.status, 200);
	// Expiry is visible at once; the purge was only handed to waitUntil.
	assert.equal((await row(env, idOf('c'))).error, 'expired');
	assert.equal(pending.length, 1);
	await Promise.all(pending);
	assert.ok((await row(env, idOf('a'))).purged_at);
	// An error in the deferred purge is logged, never thrown.
	const realPrepare = env.DB.prepare;
	env.DB.prepare = (sql) => {
		if (/purged_at IS NULL AND/.test(sql)) throw new Error('boom');
		return realPrepare(sql);
	};
	const realErr = console.error;
	console.error = () => {};
	try {
		const p2 = [];
		await route(mk(), env, { waitUntil: (p) => p2.push(p) }, T0 + 32 * DAY_MS);
		await Promise.all(p2);
	} finally {
		console.error = realErr;
		env.DB.prepare = realPrepare;
	}
});

test('deleting the stored video of a purged job is refused with 409 purged', async () => {
	const { env, call } = await setup();
	await seedJob(env, idOf('a'));
	await call('POST', `/api/jobs/${idOf('a')}/purge`, {});
	const r = await call('DELETE', `/api/jobs/${idOf('a')}/video`);
	assert.equal(r.status, 409);
	assert.equal(r.body.code, 'purged');
});

test('"remember" stores only words in the shared word list, never a per-job sentence', async () => {
	const { env, call } = await setup();
	await seedJob(env, idOf('a'), { state: 'english' });
	await env.DB.prepare(`UPDATE sentences SET text = 'Wongi spoke', hash = 'hx' WHERE job = ?`).bind(idOf('a')).run();
	assert.equal((await call('POST', `/api/jobs/${idOf('a')}/replace`, { find: 'Wongi', replace: 'Wonki', remember: true, confirm: 1 })).status, 200);
	const w = (await env.DB.prepare('SELECT from_text, to_text FROM words').all()).results;
	assert.deepEqual(w, [{ from_text: 'Wongi', to_text: 'Wonki' }]);
	await env.DB.prepare(`UPDATE jobs SET state = 'done' WHERE id = ?`).bind(idOf('a')).run();
	await call('POST', `/api/jobs/${idOf('a')}/purge`, {});
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM words').first()).n, 1);
});
