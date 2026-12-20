// The names pass (src/server/ai.mjs names()/applyNames()), mirroring youtube/zh_subs/test_pipeline.py.
// Names here are invented ("Zorbo", "Quillan"): the repo is public.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { names, applyNames, mergeNameFixes, nameOnlyChange, decide, resolve, serviceBlock, namesBlock, NAMES_SYSTEM, RESOLVER_NAMES, FIX_MAX_CHANGED_WORDS } from '../src/server/ai.mjs';
import { route } from '../src/worker.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';
import { HttpError, sha256hex } from '../src/util.mjs';

const seq = (replies) => {
	const s = { seen: [], opts: [], replies: [...replies] };
	s.complete = async (system, user, opts) => { s.seen.push([system, user]); s.opts.push(opts); const r = s.replies.shift(); if (r instanceof Error) throw r; return r; };
	return s;
};
const NAMES = [
	{ right: 'Zorbo', heard: ['Zorbow', 'Zor Bo', 'Zorboo'], always: true, why: '' },
	{ right: 'Quillan', heard: ['Killian'], always: false, why: '' },
];
const L = [{ sid: 's0001', start: 1, text: 'Zorbow is here.' }, { sid: 's0002', start: 2, text: 'We pray.' }];

test('names: one call over the whole transcript; prompt carries vocab and service; reply is parsed and cleaned', async () => {
	const o = seq([JSON.stringify({ names: [
		{ right: 'Zorbo', heard: ['Zorbow', ' Zor Bo ', 'Zorbo', 7, "Zorbow's"], always: true, why: 'speaker' },
		{ right: 'Quillan', heard: [], always: true },
		{ right: '', heard: ['x'] }, 'junk'] })]);
	const got = await names(o.complete, L, ['Heartbeat Church'], serviceBlock('Sunday Zorbo', 'Speakers: Zorbo'));
	assert.deepEqual(got, [{ right: 'Zorbo', heard: ['Zorbow', 'Zor Bo'], always: true, why: 'speaker' }]);
	assert.equal(o.seen.length, 1);
	assert.ok(o.seen[0][0].startsWith(NAMES_SYSTEM) && o.seen[0][0].includes('Heartbeat Church'));
	assert.ok(o.seen[0][0].includes('## This service') && o.seen[0][0].includes('Sunday Zorbo') && o.seen[0][0].includes('Speakers: Zorbo'));
	assert.equal(o.seen[0][1], 's0001 Zorbow is here.\ns0002 We pray.');
	assert.deepEqual(o.opts[0], { kind: 'names', max_tokens: 16000 });
});

test('names: bad JSON gives [] and a thrown error propagates (the caller skips the pass)', async () => {
	assert.deepEqual(await names(seq(['sorry']).complete, L), []);
	await assert.rejects(names(seq([new Error('503')]).complete, L), /503/);
});

test('the prompt text is the same as provider.py (NAMES_SYSTEM, RESOLVER_NAMES)', () => {
	const py = fs.readFileSync(new URL('../../../youtube/zh_subs/provider.py', import.meta.url), 'utf8');
	const grab = (name) => new RegExp(`${name} = """([\\s\\S]*?)"""`).exec(py)[1];
	assert.equal(NAMES_SYSTEM, grab('NAMES_SYSTEM'));
	assert.equal(RESOLVER_NAMES, grab('RESOLVER_NAMES'));
});

test('applyNames: whole words, possessive, multi-word, case; only always:true', () => {
	assert.equal(applyNames("Zorbow's here and Zor Bo and zor-bo.", NAMES), "Zorbo's here and Zorbo and Zorbo.");
	assert.equal(applyNames('ZORBOW SAID', NAMES), 'ZORBO SAID');
	assert.equal(applyNames('Zorbowing is a word; azorbow too', NAMES), 'Zorbowing is a word; azorbow too', 'not inside other words');
	assert.equal(applyNames('Killian came', NAMES), 'Killian came', 'always:false is left to the resolver');
	assert.equal(applyNames('Zorbo is right', NAMES), 'Zorbo is right');
	assert.equal(applyNames('Zorbo and Zorbow', [{ right: 'Zorbo', heard: ['Zorbo', 'Zorbow'], always: true }]), 'Zorbo and Zorbo');
});

test('mergeNameFixes: plain fix on any line, locked lines are not in `lines`, a resolver fix is kept and cleaned', () => {
	const res = { s0002: { suggest: 'We pray, Zor Bo.', decision: 'fix', why: 'x' } };
	const out = mergeNameFixes(res, [...L, { sid: 's0003', start: 3, text: 'Killian too.' }], NAMES);
	assert.equal(out.s0001.decision, 'fix');
	assert.equal(out.s0001.suggest, 'Zorbo is here.');
	assert.equal(out.s0002.suggest, 'We pray, Zorbo.');
	assert.equal(out.s0003, undefined);
	// a line the resolver only asked about gets the certain replacement instead
	const asked = mergeNameFixes({ s0001: { suggest: 'x', decision: 'ask', options: ['a', 'b'] } }, L, NAMES);
	assert.equal(asked.s0001.decision, 'fix');
	assert.deepEqual(asked.s0001.options, []);
});

test('the fix cap: name-only rewrites may exceed it, other rewrites may not', () => {
	const many = Array.from({ length: FIX_MAX_CHANGED_WORDS + 2 }, () => 'Zorbow');
	const before = 'a ' + many.join(' and ') + ' b';
	const after = 'a ' + many.map(() => 'Zorbo').join(' and ') + ' b';
	const f = { decision: 'fix', confidence: 'high', en: after, meaning_changes: false };
	assert.equal(decide(f, before), 'note', 'without the names list the cap holds');
	assert.equal(decide(f, before, NAMES), 'fix');
	assert.equal(nameOnlyChange('a Zor Bo b', 'a Zorbo b', NAMES), true);
	assert.equal(nameOnlyChange("Zorbow's hat", "Zorbo's hat", NAMES), true);
	const other = 'x1 x2 x3 x4 x5 x6 x7 x8'.split(' ').join(' ');
	assert.equal(nameOnlyChange(before, before.replace('b', 'c'), NAMES), false, 'a non-name change is not name-only');
	assert.equal(decide({ decision: 'fix', confidence: 'high', en: other.toUpperCase() }, other, NAMES), 'note');
});

test('resolve: every part gets the names and the service; a name-only fix over the cap is applied', async () => {
	const many = Array.from({ length: 300 }, (_, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i, text: `line ${i} word` }));
	many[0].text = Array.from({ length: 8 }, () => 'Zorbow').join(' ');
	const reply = JSON.stringify({ fixes: [{ id: 's0001', decision: 'fix', confidence: 'high', en: Array.from({ length: 8 }, () => 'Zorbo').join(' '), why: 'name' }] });
	const o = seq([reply, '{"fixes":[]}']);
	const res = await resolve(o.complete, many, [], { chunk: 250, names: NAMES, service: serviceBlock('T', 'Speakers: Zorbo') });
	assert.equal(o.seen.length, 2);
	for (const [system] of o.seen) {
		assert.ok(system.includes('## Names in this sermon (from the whole transcript)') && system.includes('- Zorbo: heard as "Zorbow", "Zor Bo", "Zorboo"'));
		assert.ok(system.includes('- Quillan: heard as "Killian" (only where the sentence fits)'));
		assert.ok(system.includes('## This service') && system.includes('Speakers: Zorbo'));
	}
	assert.equal(res.s0001.decision, 'fix');
	assert.ok(namesBlock(NAMES).includes('Zorbo'));
});

// ---------------------------------------------------------------- notes endpoint

async function setup() {
	const env = makeEnv();
	const call = async (method, path, body) => {
		const h = method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {};
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
		try {
			const res = await route(req, env, {}, 1_000_000);
			const text = await res.text();
			return { status: res.status, body: text ? JSON.parse(text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	return { env, call };
}

test('PUT /jobs/:id/notes saves plain text on job.data, keeps other data, limits length, refuses a purged job', async () => {
	const { env, call } = await setup();
	const secret = 'test-secret-abcdefghijklmnop';
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(secret)).run();
	env.MIN_RUNNER_VERSION = '0.1.0';
	const rec = new Request(ORIGIN + '/video/api/runner/recordings', { method: 'PUT', headers: { authorization: `Bearer mini.${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ id: 'driveFileId_0123456789', name: 'Sunday.mp4', size: 123 }] }) });
	assert.equal((await route(rec, env, {}, 1_000_000)).status, 200);
	const created = await call('POST', '/api/jobs', { source: { kind: 'drive', id: 'driveFileId_0123456789' }, title: 'Sunday Zorbo' });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.job.id;
	await env.DB.prepare(`UPDATE jobs SET data = '{"duration":12}' WHERE id = ?`).bind(id).run();
	const r = await call('PUT', `/api/jobs/${id}/notes`, { notes: '  Speakers: Zorbo\r\nand Quillan  ' });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.job.data.notes, 'Speakers: Zorbo\nand Quillan');
	assert.equal(r.body.job.data.duration, 12, 'other data is kept');
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.data.notes, 'Speakers: Zorbo\nand Quillan');
	assert.equal((await call('PUT', `/api/jobs/${id}/notes`, { notes: 'x'.repeat(1001) })).status, 400);
	assert.equal((await call('PUT', `/api/jobs/${id}/notes`, { notes: 5 })).status, 400);
	assert.equal((await call('PUT', `/api/jobs/${id}/notes`, { notes: '' })).body.job.data.notes, '');
	await env.DB.prepare(`UPDATE jobs SET purged_at = 5 WHERE id = ?`).bind(id).run();
	assert.ok([409, 410].includes((await call('PUT', `/api/jobs/${id}/notes`, { notes: 'hi' })).status));
});
