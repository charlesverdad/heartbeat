// The Mac app download (/video/runner/SubtitleStudio.dmg, from R2) and the build script's guard rails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { route, MAC_APP_KEY } from '../src/worker.mjs';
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
	await env.MEDIA.put(MAC_APP_KEY, new Uint8Array([1, 2, 3]));
	const r = await get(env, '/runner/SubtitleStudio.dmg');
	assert.equal(r.status, 200);
	assert.deepEqual([...r.bytes], [1, 2, 3]);
	assert.equal(r.headers.get('content-type'), 'application/x-apple-diskimage');
	assert.match(r.headers.get('content-disposition'), /attachment; filename="Subtitle Studio.dmg"/);
	assert.equal(r.headers.get('cache-control'), 'no-store');
	assert.equal((await get(env, '/runner/SubtitleStudio.dmg', 'HEAD')).bytes.length, 0);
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
