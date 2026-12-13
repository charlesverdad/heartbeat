// What the church computer is doing: activity lines on the job page (migration 0009).
import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { purgeJob } from '../src/retention.mjs';
import { ACTIVITY_KEEP, activityLines } from '../src/store.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';
const ID = 'a'.repeat(32);

async function setup() {
	const env = makeEnv({ MIN_RUNNER_VERSION: '0.1.0' });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	await env.DB.prepare(
		`INSERT INTO jobs (id, title, source_kind, source_id, state, created_by, created_at, updated_at) VALUES (?, 'Sunday', 'youtube', 'abcdefghijk', 'fetching', 'a@b', 1, 1)`,
	)
		.bind(ID)
		.run();
	let clock = 1_000_000;
	const call = async (method, path, body, { runner } = {}) => {
		const h = {};
		if (runner) h.authorization = `Bearer mini.${SECRET}`;
		else if (method !== 'GET') h.origin = ORIGIN;
		if (body !== undefined) h['content-type'] = 'application/json';
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		try {
			const res = await route(req, env, {}, clock);
			const text = await res.text();
			return { status: res.status, body: text ? JSON.parse(text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	return { env, call, tick: (ms) => (clock += ms) };
}

const page = async (call) => (await call('GET', `/api/jobs/${ID}`)).body;

test('the claim, the runner lines and the finish show on the job page, oldest first, with the last-heard time', async () => {
	const { call, tick } = await setup();
	await call('POST', '/api/runner/heartbeat', { version: '0.5.0' }, { runner: true });
	const { epoch } = (await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.0' }, { runner: true })).body;
	tick(1000);
	const r = await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', progress: 0.25, activity: 'Downloading: 25% of 1.2 GB at 8 MB/s', data: { now: 'Downloading: 25%\n' } }, { runner: true });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	let p = await page(call);
	assert.equal(p.job.progress, 0.25);
	assert.equal(p.job.data.now, 'Downloading: 25%');
	assert.deepEqual(
		p.activity.map((a) => a.text),
		['The church computer (mini) started getting the video.', 'Downloading: 25% of 1.2 GB at 8 MB/s'],
	);
	assert.equal(p.activity[1].stage, 'fetching');
	assert.equal(typeof p.runner_seen_at, 'number');
	assert.equal(typeof p.now, 'number');

	// A line alone leaves the bar where it was.
	await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', activity: ['Checking the video', 'Taking out the sound'] }, { runner: true });
	p = await page(call);
	assert.equal(p.job.progress, 0.25);
	assert.equal(p.activity.length, 4);

	await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', ok: true, data: { duration: 60 } }, { runner: true });
	p = await page(call);
	assert.equal(p.job.state, 'transcribing');
	assert.equal(p.activity.at(-1).text, 'Finished: getting the video.');
	assert.equal(p.job.data.now, undefined, 'the live line ends with the stage');
});

test('a failure leaves a "Stopped" line next to the error', async () => {
	const { call } = await setup();
	const { epoch } = (await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.0' }, { runner: true })).body;
	await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', ok: false, error: 'yt-dlp: 403', activity: 'YouTube refused the download' }, { runner: true });
	const p = await page(call);
	assert.deepEqual(p.activity.slice(-2).map((a) => a.text), ['YouTube refused the download', 'Stopped while getting the video.']);
});

test('a runner that lost its lease writes no activity', async () => {
	const { env, call } = await setup();
	const { epoch } = (await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.0' }, { runner: true })).body;
	await env.DB.prepare('UPDATE jobs SET epoch = epoch + 1 WHERE id = ?').bind(ID).run();
	const r = await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', activity: 'stale words' }, { runner: true });
	assert.equal(r.status, 409);
	assert.ok(!(await page(call)).activity.some((a) => a.text === 'stale words'));
});

test(`only the last ${ACTIVITY_KEEP} lines are kept`, async () => {
	const { env, call } = await setup();
	const { epoch } = (await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.0' }, { runner: true })).body;
	for (let i = 0; i < 15; i++) {
		await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', activity: [1, 2, 3, 4, 5].map((k) => `line ${i * 5 + k}`) }, { runner: true });
	}
	const n = (await env.DB.prepare('SELECT COUNT(*) n FROM job_activity WHERE job = ?').bind(ID).first()).n;
	assert.equal(n, ACTIVITY_KEEP);
	const p = await page(call);
	assert.equal(p.activity.at(-1).text, 'line 75');
	assert.equal(p.activity[0].text, `line ${75 - ACTIVITY_KEEP + 1}`);
});

test('lines are plain, capped text: control characters go, at most 5 per report, 300 characters each', () => {
	assert.deepEqual(activityLines('a\u0000b\nc'), ['a b c']);
	assert.equal(activityLines(['1', '2', '3', '4', '5', '6']).length, 5);
	assert.equal(activityLines('x'.repeat(999))[0].length, 300);
	assert.deepEqual(activityLines({ text: 'no' }), []);
	assert.deepEqual(activityLines([' ', 7, 'ok']), ['ok']);
});

test('the 30-day purge deletes the activity lines with the rest of the text', async () => {
	const { env, call } = await setup();
	const { epoch } = (await call('POST', '/api/runner/claim', { heavy_ok: true, version: '0.5.0' }, { runner: true })).body;
	await call('POST', `/api/runner/jobs/${ID}/report`, { epoch, stage: 'fetching', activity: 'Saved Private meeting.mp4' }, { runner: true });
	await env.DB.prepare(`UPDATE jobs SET state = 'done', runner = NULL WHERE id = ?`).bind(ID).run();
	assert.equal(await purgeJob(env, ID, 2_000_000), true);
	const n = (await env.DB.prepare('SELECT COUNT(*) n FROM job_activity WHERE job = ?').bind(ID).first()).n;
	assert.equal(n, 0);
});
