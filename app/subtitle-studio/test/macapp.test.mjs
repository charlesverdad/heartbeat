// The Mac app download (/video/runner/SubtitleStudio.dmg, from R2) and the build script's guard rails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { route } from '../src/worker.mjs';
import { MAC_APP_PREFIX, MAC_APP_VERSION_KEY } from '../src/macapp.mjs';
import { HttpError } from '../src/util.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';

async function get(env, path, method = 'GET') {
	try {
		const res = await route(new Request(ORIGIN + '/video' + path, { method }), env, {}, 1);
		return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
	} catch (e) {
		if (e instanceof HttpError) return { status: e.status };
		throw e;
	}
}

test('the .dmg is served from R2 as a download, not cached, and 404s until it is published', async () => {
	const env = makeEnv();
	assert.equal((await get(env, '/runner/SubtitleStudio.dmg')).status, 404);
	// Stored in parts (wrangler's upload limit); served as one file, in order.
	await env.MEDIA.put(MAC_APP_PREFIX + '001', new Uint8Array([4, 5]));
	await env.MEDIA.put(MAC_APP_PREFIX + '000', new Uint8Array([1, 2, 3]));
	await env.MEDIA.put(MAC_APP_PREFIX + '002', new Uint8Array([6]));
	await env.MEDIA.put(MAC_APP_PREFIX + '002.tmp', new Uint8Array([9])); // not a part
	const r = await get(env, '/runner/SubtitleStudio.dmg');
	assert.equal(r.status, 200);
	assert.deepEqual([...r.bytes], [1, 2, 3, 4, 5, 6]);
	assert.equal(r.headers.get('content-length'), '6');
	assert.equal(r.headers.get('content-type'), 'application/x-apple-diskimage');
	assert.match(r.headers.get('content-disposition'), /attachment; filename="Subtitle Studio.dmg"/);
	assert.equal(r.headers.get('cache-control'), 'no-store');
	assert.equal((await get(env, '/runner/SubtitleStudio.dmg', 'HEAD')).bytes.length, 0);
});

test('the download is named with the published version, and a bad version is ignored', async () => {
	const env = makeEnv();
	await env.MEDIA.put(MAC_APP_PREFIX + '000', new Uint8Array([1]));
	await env.MEDIA.put(MAC_APP_VERSION_KEY, '0.5.1\n');
	const r = await get(env, '/runner/SubtitleStudio.dmg', 'HEAD');
	assert.match(r.headers.get('content-disposition'), /filename="Subtitle Studio 0\.5\.1\.dmg"/);
	assert.equal(r.headers.get('x-app-version'), '0.5.1');
	await env.MEDIA.put(MAC_APP_VERSION_KEY, '1"; x=y');
	const bad = await get(env, '/runner/SubtitleStudio.dmg', 'HEAD');
	assert.match(bad.headers.get('content-disposition'), /filename="Subtitle Studio\.dmg"/);
	assert.equal(bad.headers.get('x-app-version'), null);
});

test('the build pins every download by SHA-256 and never trusts the shell toolchain', () => {
	const s = readFileSync(new URL('../scripts/build-mac-app.sh', import.meta.url), 'utf8');
	for (const v of ['PY', 'FFMPEG', 'FFPROBE', 'DENO']) assert.match(s, new RegExp(`${v}_SHA=[0-9a-f]{64}\\n`), v);
	assert.match(s, /-I -m pip install/);
	assert.match(s, /unset SDKROOT/);
	const plist = readFileSync(new URL('../macapp/Info.plist.in', import.meta.url), 'utf8');
	assert.match(plist, /<key>LSUIElement<\/key><true\/>/);
});

test('the app never puts the runner key in argv: security -i on stdin only', () => {
	const s = readFileSync(new URL('../macapp/main.swift', import.meta.url), 'utf8');
	const calls = [...s.matchAll(/run\("\/usr\/bin\/security", \[([^\]]*)\]/g)].map((m) => m[1]);
	assert.ok(calls.length >= 2);
	for (const a of calls) assert.ok(!/key|-w/.test(a.replace(/keychainService/g, '')), a);
	assert.match(s, /run\("\/usr\/bin\/security", \["-i"\], stdin:/);
});

test('the Worker entry exports only functions (workerd refuses to start on an exported string)', async () => {
	const mod = await import('../src/worker.mjs');
	for (const [k, v] of Object.entries(mod)) if (k !== 'default') assert.equal(typeof v, 'function', k);
});
