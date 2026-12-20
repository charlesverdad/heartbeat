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
	assert.equal(applyNames("Zorbow's here and Zor Bo and Zor-Bo.", NAMES), "Zorbo's here and Zorbo and Zorbo.");
	assert.equal(applyNames('zorbow is not the heard form (case-sensitive)', NAMES), 'zorbow is not the heard form (case-sensitive)');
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
	assert.equal(asked.s0001.decision, 'ask', 'the unrelated doubt is not lost');
	assert.deepEqual(asked.s0001.options, ['Zorbo is here.', 'a', 'b']);
	assert.equal(asked.s0001.suggest, 'x');
	const asked2 = mergeNameFixes({ s0001: { suggest: 'Zorbow is here!', decision: 'ask', options: ['Zorbow is here!', 'Zorbow is near.'], meaning_changes: true } }, L, NAMES);
	assert.deepEqual(asked2.s0001.options, ['Zorbo is here.', 'Zorbo is here!', 'Zorbo is near.']);
	assert.equal(asked2.s0001.suggest, 'Zorbo is here!');
	assert.equal(asked2.s0001.meaning_changes, true);
	// a note gives way to the certain fix
	assert.equal(mergeNameFixes({ s0001: { suggest: 'x', decision: 'note', options: ['x'] } }, L, NAMES).s0001.decision, 'fix');
});

test('mergeNameFixes: a resolver fix that the names turn back into the heard line is dropped (the Worker refuses fix text === from)', () => {
	const res = mergeNameFixes({ s0001: { suggest: 'Zorbo is here.', decision: 'fix' } }, [{ sid: 's0001', start: 1, text: 'Zorbo is here.' }], NAMES);
	assert.equal(res.s0001, undefined);
	const res2 = mergeNameFixes({ s0001: { suggest: 'Zorbow is here.', decision: 'fix', options: ['Zorbo is here.'] } }, [{ sid: 's0001', start: 1, text: 'Zorbo is here.' }], NAMES);
	assert.equal(res2.s0001, undefined);
});

test('applyNames: ordinary words are never replaced, longest form first across names, plural keeps its s', () => {
	const joy = [{ right: 'Joi', heard: ['Joy', 'Joyy'], always: true }];
	assert.equal(applyNames('Joy and Joyy', joy), 'Joy and Joi', 'a real word is refused, an invented form is not');
	const nm = [{ right: 'Aaa', heard: ['Zork'], always: true }, { right: 'Bbb', heard: ['Zork Bix'], always: true }];
	assert.equal(applyNames('Zork Bix and Zork', nm), 'Bbb and Aaa', 'global longest first');
	const pl = [{ right: 'Zorbo', heard: ['Zorbow', 'Zorbows'], always: true }];
	assert.equal(applyNames('Zorbows and Zorbow', pl), 'Zorbos and Zorbo');
	assert.equal(applyNames('ZORBOWS', pl), 'ZORBOS');
});

test('names: a heard form already spelled right (vocab, title, notes) is dropped', async () => {
	const o = seq([JSON.stringify({ names: [{ right: 'Zorbo', heard: ['Zorbow', 'Quillan', 'Vexa Lune'], always: true }] })]);
	const got = await names(o.complete, L, ['Quillan'], serviceBlock('Sunday', 'Guest: Vexa Lune'));
	assert.deepEqual(got[0].heard, ['Zorbow']);
});

test('python parity: apply_names and name_only_change agree with the JS', async () => {
	const { execFileSync } = await import('node:child_process');
	const cases = [["Zorbow's here and Zor Bo and Zor-Bo.", 0], ['ZORBOWS said Zorbows and Zorbow', 0], ['Joy and Joyy', 0], ['Zork Bix and Zork', 0]];
	const sets = [[{ right: 'Zorbo', heard: ['Zorbow', 'Zor Bo', 'Zorbows'], always: true }, { right: 'Aaa', heard: ['Zork'], always: true }, { right: 'Bbb', heard: ['Zork Bix'], always: true }, { right: 'Joi', heard: ['Joy', 'Joyy'], always: true }]];
	const only = [['a Zor Bo b', 'a Zorbo b'], ['a one two three four five six Zorbow b', 'a Zorbo b']];
	const py = JSON.parse(execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, '../../youtube/zh_subs')
import provider as P
d = json.load(sys.stdin)
print(json.dumps({"apply": [P.apply_names(t, d["names"]) for t, _ in d["cases"]], "only": [P.name_only_change(a, b, d["names"]) for a, b in d["only"]]}))
`], { input: JSON.stringify({ names: sets[0], cases, only }), encoding: 'utf8', cwd: new URL('..', import.meta.url) }));
	assert.deepEqual(py.apply, cases.map(([t]) => applyNames(t, sets[0])));
	assert.deepEqual(py.only, only.map(([a, b]) => nameOnlyChange(a, b, sets[0])));
	assert.deepEqual(py.only, [true, false]);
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
	// the cap cannot be bypassed by hiding a long deletion/rewrite next to a name word
	assert.equal(nameOnlyChange('a one two three four five six Zorbow b', 'a Zorbo b', NAMES), false, 'a long deletion plus a name word is over the cap');
	assert.equal(nameOnlyChange('a one two three four five six seven Zorbow b', 'a Zorbo b', NAMES), false);
	assert.equal(nameOnlyChange('a totally different words here b', 'a Zorbo b', NAMES), false, 'the old side must be a heard form of that name');
	assert.equal(nameOnlyChange('a Zorbow b', 'a Quillan b', NAMES), false, 'old side of one name, new spelling of another');
	assert.equal(nameOnlyChange('a Zorbowe b', 'a Zorbo b', NAMES), false, 'an unlisted form is held to the cap');
	assert.equal(nameOnlyChange('a very Zorbow b', 'a Zorbo b', NAMES), true, 'one extra word is still within the heard form + 1');
	const other = 'x1 x2 x3 x4 x5 x6 x7 x8'.split(' ').join(' ');
	assert.equal(nameOnlyChange(before, before.replace('b', 'c'), NAMES), false, 'a non-name change is not name-only');
	assert.equal(decide({ decision: 'fix', confidence: 'high', en: other.toUpperCase() }, other, NAMES), 'note');
});

test('resolve: every part gets the names and the service; a name-only fix over the cap is applied', async () => {
	const many = Array.from({ length: 300 }, (_, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i, text: `line ${i} word` }));
	many[0].text = Array.from({ length: 8 }, () => 'Zorbow').join(' and ');
	const reply = JSON.stringify({ fixes: [{ id: 's0001', decision: 'fix', confidence: 'high', en: Array.from({ length: 8 }, () => 'Zorbo').join(' and '), why: 'name' }] });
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
