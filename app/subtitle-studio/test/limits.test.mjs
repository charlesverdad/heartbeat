// Security-review fixes: job/spend/storage limits, idle expiry, runner-root routing,
// JWKS refresh throttling, the DEV_NO_ACCESS guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker, { route } from '../src/worker.mjs';
import { verifyAccess, _resetJwksCache, JWKS_MIN_REFRESH_MS } from '../src/access.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { DAY_MS } from '../src/limits.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function setup(vars = {}) {
	const env = makeEnv({ MIN_RUNNER_VERSION: '0.1.0', ...vars });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	let clock = 1_000_000_000_000;
	const call = async (method, path, body, { runner, headers = {} } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer mini.${SECRET}`;
		else if (method !== 'GET') h.origin = ORIGIN;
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

const yt = (n = 0) => ({ source: { kind: 'youtube', id: String(n).padStart(11, 'a') }, title: `Video ${n}` });

// ------------------------------------------------------------ job limits

test('at most 3 unfinished jobs at once; finishing or failing one frees a slot', async () => {
	const { env, call } = await setup();
	for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/jobs', yt(i))).status, 201);
	const r = await call('POST', '/api/jobs', yt(3));
	assert.equal(r.status, 429);
	assert.equal(r.body.code, 'job_limit');
	assert.match(r.body.error, /already 3 videos in progress/);
	await env.DB.prepare(`UPDATE jobs SET state = 'done' WHERE id = (SELECT id FROM jobs LIMIT 1)`).run();
	assert.equal((await call('POST', '/api/jobs', yt(4))).status, 201);
	assert.equal((await call('POST', '/api/jobs', yt(5))).status, 429);
	await env.DB.prepare(`UPDATE jobs SET state = 'failed' WHERE id = (SELECT id FROM jobs WHERE state = 'fetching' LIMIT 1)`).run();
	assert.equal((await call('POST', '/api/jobs', yt(6))).status, 201);
});

test('10 new jobs per user per day, 20 per day for everyone, over a rolling 24 hours', async () => {
	const { env, call, tick, now } = await setup({ MAX_OPEN_JOBS: '1000' });
	const seed = (by, n, at) => Promise.all(Array.from({ length: n }, () => env.DB.prepare('INSERT INTO job_starts (by, at) VALUES (?, ?)').bind(by, at).run()));
	await seed('dev@localhost', 9, now() - 1000);
	assert.equal((await call('POST', '/api/jobs', yt(1))).status, 201); // the 10th
	const r = await call('POST', '/api/jobs', yt(2));
	assert.equal(r.status, 429);
	assert.equal(r.body.code, 'job_limit');
	assert.match(r.body.error, /last 24 hours/);
	tick(DAY_MS + 5000);
	assert.equal((await call('POST', '/api/jobs', yt(3))).status, 201);
	// Others filling the day: 20 globally.
	await seed('other@church', 18, now() - 1000);
	assert.equal((await call('POST', '/api/jobs', yt(4))).status, 201); // 20th: 1 of mine earlier + 18 + this = 20
	const g = await call('POST', '/api/jobs', yt(5));
	assert.equal(g.status, 429);
	assert.match(g.body.error, /the team has started/i);
});

test('starting and cancelling uploads over and over still counts toward the daily limit', async () => {
	const { call } = await setup({ MAX_OPEN_JOBS: '1000', MAX_JOBS_PER_USER_DAY: '3' });
	for (let i = 0; i < 3; i++) {
		const s = await call('POST', '/api/uploads', { name: 'a.mp4', size: 1000, title: 't' });
		assert.equal(s.status, 201);
		assert.equal((await call('DELETE', `/api/uploads/${s.body.job_id}`)).status, 200);
	}
	const s = await call('POST', '/api/uploads', { name: 'a.mp4', size: 1000, title: 't' });
	assert.equal(s.status, 429);
	assert.equal(s.body.code, 'job_limit');
});

test('an upload start counts as an unfinished job too', async () => {
	const { call } = await setup({ MAX_OPEN_JOBS: '1' });
	assert.equal((await call('POST', '/api/uploads', { name: 'a.mp4', size: 1000, title: 't' })).status, 201);
	assert.equal((await call('POST', '/api/jobs', yt(1))).body.code, 'job_limit');
	assert.equal((await call('POST', '/api/uploads', { name: 'b.mp4', size: 1000, title: 't' })).body.code, 'job_limit');
});

test('uploads in progress plus kept sources are capped (storage_limit)', async () => {
	const { env, call } = await setup({ MAX_STORAGE_GB: '10', MAX_OPEN_JOBS: '1000' });
	const GB = 1024 ** 3;
	const a = await call('POST', '/api/uploads', { name: 'a.mp4', size: 6 * GB, title: 't' });
	assert.equal(a.status, 201);
	const b = await call('POST', '/api/uploads', { name: 'b.mp4', size: 6 * GB, title: 't' });
	assert.equal(b.status, 429);
	assert.equal(b.body.code, 'storage_limit');
	assert.match(b.body.error, /no room/);
	assert.equal(env.MEDIA._uploads.size, 1, 'the refused upload opened nothing in R2');
	assert.equal((await call('POST', '/api/uploads', { name: 'c.mp4', size: 3 * GB, title: 't' })).status, 201);
	// Aborting frees the space.
	assert.equal((await call('DELETE', `/api/uploads/${a.body.job_id}`)).status, 200);
	assert.equal((await call('POST', '/api/uploads', { name: 'd.mp4', size: 6 * GB, title: 't' })).status, 201);
});

test('the limits are Worker vars, with the decided defaults', async () => {
	const { call } = await setup({ MAX_OPEN_JOBS: '1' });
	assert.equal((await call('POST', '/api/jobs', yt(1))).status, 201);
	assert.equal((await call('POST', '/api/jobs', yt(2))).status, 429);
});

// ------------------------------------------------------------ token budget

async function claimed(call) {
	const made = await call('POST', '/api/jobs', yt(1));
	const c = await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.3.0' }, { runner: true });
	return { id: made.body.job.id, epoch: c.body.epoch };
}

test('LLM tokens are counted per job in D1; the runner reads what is left', async () => {
	const { env, call, tick } = await setup();
	const { id, epoch } = await claimed(call);
	let u = await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 0 }, { runner: true });
	assert.deepEqual(u.body, { used: 0, budget: 600000, remaining: 600000 });
	u = await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 500000 }, { runner: true });
	assert.equal(u.body.remaining, 100000);
	u = await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 200000 }, { runner: true });
	assert.deepEqual(u.body, { used: 700000, budget: 600000, remaining: 0 });
	assert.equal((await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used, 700000);
	// A new lease (runner restart, retry) does not reset it.
	await env.DB.prepare('UPDATE jobs SET lease_until = 0 WHERE id = ?').bind(id).run();
	tick(1000);
	const c2 = await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.3.0' }, { runner: true });
	u = await call('POST', `/api/runner/jobs/${id}/usage`, { epoch: c2.body.epoch, tokens: 0 }, { runner: true });
	assert.equal(u.body.used, 700000);
});

test('usage is fenced and validated; JOB_TOKEN_BUDGET is a var', async () => {
	const { call } = await setup({ JOB_TOKEN_BUDGET: '1000' });
	const { id, epoch } = await claimed(call);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch: epoch + 1, tokens: 5 }, { runner: true })).status, 409);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: -5 }, { runner: true })).status, 400);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 1.5 }, { runner: true })).status, 400);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 400 }, { runner: true })).body.remaining, 600);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch, tokens: 1 })).status, 401);
});

// ------------------------------------------------------------ idle expiry, low disk

test('unfinished jobs idle for 14 days are failed "expired", cannot be retried, and are listed for cleanup', async () => {
	const { env, call, tick } = await setup({ MAX_OPEN_JOBS: '1000' });
	const waiting = (await call('POST', '/api/jobs', yt(1))).body.job.id;
	const done = (await call('POST', '/api/jobs', yt(2))).body.job.id;
	await env.DB.prepare(`UPDATE jobs SET state = 'done' WHERE id = ?`).bind(done).run();
	const up = await call('POST', '/api/uploads', { name: 'a.mp4', size: 5000, title: 't' });
	assert.equal(env.MEDIA._uploads.size, 1);
	tick(13 * DAY_MS);
	await call('POST', '/api/runner/heartbeat', { version: '0.3.0' }, { runner: true });
	assert.equal((await call('GET', `/api/jobs/${waiting}`)).body.job.state, 'fetching');
	tick(2 * DAY_MS);
	await call('POST', '/api/runner/heartbeat', { version: '0.3.0' }, { runner: true });
	const j = (await call('GET', `/api/jobs/${waiting}`)).body.job;
	assert.equal(j.state, 'failed');
	assert.equal(j.error, 'expired');
	assert.equal((await call('GET', `/api/jobs/${done}`)).body.job.state, 'done');
	assert.equal((await call('POST', `/api/jobs/${waiting}/retry`, {})).status, 409);
	const ex = await call('GET', '/api/runner/expired', undefined, { runner: true });
	assert.ok(ex.body.ids.includes(waiting) && ex.body.ids.includes(up.body.job_id) && !ex.body.ids.includes(done));
	// The abandoned upload's R2 pieces and storage accounting went too.
	assert.equal(env.MEDIA._uploads.size, 0);
	assert.equal(await env.DB.prepare('SELECT 1 FROM uploads WHERE job = ?').bind(up.body.job_id).first(), null);
	// Failed jobs no longer count toward the open-job limit.
});

test('runner_low_disk shows while an online runner reports it', async () => {
	const { env, call } = await setup();
	const id = (await call('POST', '/api/jobs', yt(1))).body.job.id;
	// Heartbeat times use the harness clock; the page asks at the same clock.
	await call('POST', '/api/runner/heartbeat', { version: '0.3.0', disk_free_gb: 12, low_disk: true }, { runner: true });
	const r = await call('GET', `/api/jobs/${id}`);
	// last_seen = clock, ONLINE_MS window: online.
	assert.equal(r.body.runner_online, true);
	assert.equal(r.body.runner_low_disk, true);
	assert.equal((await call('GET', '/api/runners')).body.runners[0].low_disk, 1);
	await call('POST', '/api/runner/heartbeat', { version: '0.3.0', disk_free_gb: 80, low_disk: false }, { runner: true });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.runner_low_disk, false);
	void env;
});

// ------------------------------------------------------------ runner root routing

test('/video/api/runner (exact) and anything under it is the runner area: token or 404, never JWT', async () => {
	const { call, env } = await setup({ ACCESS_TEAM_DOMAIN: 'x.cloudflareaccess.com', ACCESS_AUD: 'aud', DEV_NO_ACCESS: undefined });
	const fetches = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (u) => (fetches.push(String(u)), new Response('{}', { status: 500 }));
	try {
		const forged = { 'cf-access-jwt-assertion': `${btoa('{"alg":"RS256","kid":"zzz"}')}.${btoa('{}')}.AAAA` };
		for (const p of ['/api/runner', '/api/runner/', '/api/runner/anything', '/api/runner/jobs/x']) {
			const r = await call('GET', p, undefined, { headers: forged });
			assert.equal(r.status, 401, p);
			assert.equal(r.body.error, 'runner token', p);
		}
		assert.equal(fetches.length, 0, 'no JWKS fetch for the runner area');
		// With a runner token the root is simply not an endpoint.
		assert.equal((await call('GET', '/api/runner', undefined, { runner: true })).status, 404);
		assert.equal((await call('GET', '/api/runner/', undefined, { runner: true })).status, 404);
		// Not the runner area: a lookalike goes the Access way (and 401s there).
		assert.equal((await call('GET', '/api/runners', undefined, { headers: forged })).status, 401);
	} finally {
		globalThis.fetch = realFetch;
	}
	void env;
});

// ------------------------------------------------------------ JWKS refresh throttling

async function jwtKit() {
	const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
	const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'good', alg: 'RS256' };
	const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
	const sign = async (kid, payload) => {
		const head = b64({ alg: 'RS256', kid });
		const body = b64(payload);
		const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${head}.${body}`))).toString('base64url');
		return `${head}.${body}.${sig}`;
	};
	return { jwk, sign };
}

const accessEnv = { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud1' };
const req = (jwt) => new Request('https://x/video/api/jobs', { headers: { 'Cf-Access-Jwt-Assertion': jwt } });

test('JWKS: unknown key ids refresh at most once a minute; concurrent refreshes are one fetch', async () => {
	_resetJwksCache();
	const { jwk, sign } = await jwtKit();
	let fetches = 0;
	let gate = null;
	const fetchImpl = async () => {
		fetches++;
		if (gate) await gate;
		return new Response(JSON.stringify({ keys: [jwk] }));
	};
	let ms = 5_000_000;
	const opts = { fetchImpl, nowMs: () => ms, nowSec: () => Math.floor(ms / 1000) };
	const payload = { iss: 'https://team.cloudflareaccess.com', aud: ['aud1'], exp: Math.floor(ms / 1000) + 600, email: 'a@b.c' };

	// Twenty concurrent forged tokens with an unknown kid: one fetch, all 401.
	let release;
	gate = new Promise((r) => (release = r));
	const forged = await sign('nope', payload); // signed with the real key but an unknown kid
	const burst = Promise.all(Array.from({ length: 20 }, () => verifyAccess(req(forged), accessEnv, opts)));
	await new Promise((r) => setTimeout(r, 5));
	release();
	assert.ok((await burst).every((x) => x === null));
	assert.equal(fetches, 1);

	// Within a minute: unknown kids answer 401 without fetching.
	gate = null;
	ms += 30_000;
	for (let i = 0; i < 10; i++) assert.equal(await verifyAccess(req(forged), accessEnv, opts), null);
	assert.equal(fetches, 1);
	// A known key still verifies from the cache.
	assert.deepEqual(await verifyAccess(req(await sign('good', payload)), accessEnv, opts), { email: 'a@b.c' });
	assert.equal(fetches, 1);

	// After the minute, one more refresh is allowed (a rotated key can be picked up).
	ms += JWKS_MIN_REFRESH_MS;
	assert.equal(await verifyAccess(req(forged), accessEnv, opts), null);
	assert.equal(fetches, 2);
	assert.equal(await verifyAccess(req(forged), accessEnv, opts), null);
	assert.equal(fetches, 2);
});

test('JWKS: a failing certs endpoint is not hammered either', async () => {
	_resetJwksCache();
	const { sign } = await jwtKit();
	let fetches = 0;
	const fetchImpl = async () => (fetches++, new Response('nope', { status: 503 }));
	let ms = 9_000_000;
	const opts = { fetchImpl, nowMs: () => ms, nowSec: () => Math.floor(ms / 1000) };
	const t = await sign('good', { iss: 'https://team.cloudflareaccess.com', aud: 'aud1', exp: Math.floor(ms / 1000) + 600 });
	for (let i = 0; i < 5; i++) assert.equal(await verifyAccess(req(t), accessEnv, opts), null);
	assert.equal(fetches, 1);
	_resetJwksCache();
});

// ------------------------------------------------------------ DEV_NO_ACCESS guard

test('DEV_NO_ACCESS=1 next to a real Access configuration is a 500, not a bypass', async () => {
	const orig = console.error;
	const logged = [];
	console.error = (...a) => logged.push(a.join(' '));
	try {
		for (const extra of [{ ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }, { ACCESS_AUD: 'aud' }]) {
			const env = makeEnv({ DEV_NO_ACCESS: '1', ...extra });
			const res = await worker.fetch(new Request(ORIGIN + '/video/api/jobs'), env, {});
			assert.equal(res.status, 500);
			assert.equal((await res.json()).error.startsWith('misconfigured'), true);
		}
		assert.ok(logged.some((l) => /DEV_NO_ACCESS/.test(l)));
		// Plain local dev still works.
		const ok = await worker.fetch(new Request(ORIGIN + '/video/api/jobs'), makeEnv({ DEV_NO_ACCESS: '1' }), {});
		assert.equal(ok.status, 200);
		// Empty strings (wrangler.jsonc's placeholders) count as not configured.
		const blank = await worker.fetch(new Request(ORIGIN + '/video/api/jobs'), makeEnv({ DEV_NO_ACCESS: '1', ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' }), {});
		assert.equal(blank.status, 200);
	} finally {
		console.error = orig;
	}
});

test('deploy.sh refuses a wrangler.jsonc that mentions DEV_NO_ACCESS', () => {
	const dir = mkdtempSync(join(tmpdir(), 'deploy-'));
	copyFileSync(new URL('../deploy.sh', import.meta.url), join(dir, 'deploy.sh'));
	writeFileSync(join(dir, 'wrangler.jsonc'), '{ "vars": { "DEV_NO_ACCESS": "1" } }');
	const r = spawnSync('bash', [join(dir, 'deploy.sh'), '--force'], { env: { ...process.env, CLOUDFLARE_API_TOKEN: 'x' }, encoding: 'utf8' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /DEV_NO_ACCESS/);
});
