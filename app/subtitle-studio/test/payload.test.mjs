// The runner payload (0.6): the heartbeat names the published runner code; the archive comes only
// from the Worker's own bucket, under the runner's key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { MANIFEST_KEY, archiveKey } from '../src/payload.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';

async function setup() {
	const env = makeEnv();
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	const call = async (method, path, body, { auth = true } = {}) => {
		const headers = auth ? { authorization: `Bearer mini.${SECRET}` } : {};
		if (body !== undefined) headers['content-type'] = 'application/json';
		try {
			const res = await route(new Request(ORIGIN + '/video' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {}, 1_000_000);
			const type = res.headers.get('content-type') || '';
			return { status: res.status, type, body: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
			throw e;
		}
	};
	return { env, call };
}

test('payload: no manifest -> null; a published one is named in the heartbeat and served by version', async () => {
	const { env, call } = await setup();
	assert.equal((await call('POST', '/api/runner/heartbeat', { version: '0.6.0' })).body.payload, null);
	const bytes = new TextEncoder().encode('fake archive');
	const sha = await sha256hex('fake archive');
	await env.MEDIA.put(archiveKey('0.6.1'), bytes);
	await env.MEDIA.put(MANIFEST_KEY, JSON.stringify({ version: '0.6.1', sha256: sha, size: bytes.length }));
	assert.deepEqual((await call('POST', '/api/runner/heartbeat', { version: '0.6.0' })).body.payload, { version: '0.6.1', sha256: sha, size: bytes.length });
	const got = await call('GET', '/api/runner/payload/0.6.1');
	assert.equal(got.status, 200);
	assert.equal(new TextDecoder().decode(got.body), 'fake archive');
	assert.equal((await call('GET', '/api/runner/payload/0.6.9')).status, 404);
	assert.equal((await call('GET', '/api/runner/payload/..%2Fmanifest.json')).status, 400);
	assert.equal((await call('GET', '/api/runner/payload/0.6.1', undefined, { auth: false })).status, 401);
});

test('payload: a malformed manifest is ignored, never passed on', async () => {
	const { env, call } = await setup();
	for (const bad of ['not json', JSON.stringify({ version: '0.6.1', sha256: 'abc' }), JSON.stringify({ version: '../x', sha256: 'a'.repeat(64) })]) {
		await env.MEDIA.put(MANIFEST_KEY, bad);
		assert.equal((await call('POST', '/api/runner/heartbeat', { version: '0.6.0' })).body.payload, null, bad);
	}
});
