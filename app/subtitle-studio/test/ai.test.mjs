// src/server/ai.mjs: the prompt logic ported from youtube/zh_subs/provider.py, with a scripted `complete`.
// Cases mirror youtube/zh_subs/test_pipeline.py (translate_batch, head_matches, decide, resolve).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, OUT } from '../scripts/gen-briefs.mjs';
import { loadBrief, translateBatch, resolve, translationChoices, headMatches, decide, changedWords, jsonObject, ONE_LINE } from '../src/server/ai.mjs';

const batch = (n) => ({
	context_before: ['Earlier line.'],
	sentences: Array.from({ length: n }, (_, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i + 1, end: i + 2, en: `Line ${i + 1}.` })),
});
const head = (en) => en.split(/\s+/).slice(0, 3).join(' ');

/** A `complete` that answers from a script: a string is sent as is, an object {sid: text} becomes a good reply. */
function stub(script, lang = 'zh') {
	const s = { asked: [], systems: [], opts: [], script: [...script] };
	s.complete = async (system, user, opts) => {
		s.systems.push(system); s.opts.push(opts);
		const asked = JSON.parse(user); s.asked.push(asked);
		const r = s.script.shift();
		if (typeof r === 'string') return r;
		const en = Object.fromEntries(asked.sentences.map((x) => [x.id, x.en]));
		return JSON.stringify({ translations: Object.entries(r).map(([id, v]) => ({ id, [lang]: v, en_head: head(en[id] ?? '') })) });
	};
	return s;
}
const BRIEF = 'BRIEF TEXT', GLOSS = '{"Grace": "恩典"}';
const full = { s0001: '一', s0002: '二', s0003: '三' };

test('briefs.gen.mjs is up to date with the .md/.json sources (run scripts/gen-briefs.mjs)', () => {
	assert.equal(readFileSync(OUT, 'utf8'), render());
});

test('loadBrief: zh and fa carry their own brief and glossary; others are refused', () => {
	const zh = loadBrief('zh'), fa = loadBrief('fa');
	assert.ok(zh.brief.length > 500 && zh.glossary.includes('{'));
	assert.ok(fa.brief.includes('Persian') && fa.glossary.includes('bible_books'));
	assert.notEqual(zh.brief, fa.brief);
	assert.throws(() => loadBrief('vi'), /no brief/);
});

test('translateBatch: happy path returns {translations, missing: []}; the prompt carries brief, glossary and context', async () => {
	const st = stub([full]);
	const r = await translateBatch(st.complete, 'zh', batch(3), BRIEF, GLOSS);
	assert.deepEqual(r, { translations: full, missing: [] });
	assert.ok(st.systems[0].includes(BRIEF) && st.systems[0].includes(GLOSS));
	assert.deepEqual(st.asked[0].context_before, ['Earlier line.']);
	assert.deepEqual(st.asked[0].sentences.map((s) => s.id), ['s0001', 's0002', 's0003']);
	assert.deepEqual(st.opts[0], { kind: 'translate', max_tokens: 16000 });
});

test('translateBatch: a glossary object is serialised; missing ids are asked again, and only those', async () => {
	const st = stub([{ s0001: '一', s0003: '三' }, { s0002: '二' }]);
	const r = await translateBatch(st.complete, 'zh', batch(3), BRIEF, { Grace: '恩典' });
	assert.deepEqual(r.translations, full);
	assert.ok(st.systems[0].includes('"Grace": "恩典"'));
	assert.deepEqual(st.asked[1].sentences.map((s) => s.id), ['s0002']);
	assert.deepEqual(st.asked[1].context_before, ['Earlier line.']);
	assert.equal(st.systems[0], st.systems[1]);
});

test('translateBatch: a few missing lines go one by one with the ONE_LINE note, 2 rounds at most, then are reported missing', async () => {
	const st = stub([{ s0001: '一' }, {}, {}, {}, {}, { s0002: 'never asked a 3rd round' }]);
	const r = await translateBatch(st.complete, 'zh', batch(3), BRIEF, GLOSS);
	assert.deepEqual(r, { translations: { s0001: '一' }, missing: ['s0002', 's0003'] });
	assert.equal(st.asked.length, 5);
	for (const a of st.asked.slice(1)) {
		assert.equal(a.sentences.length, 1);
		assert.equal(a.instruction, ONE_LINE);
		assert.ok(a.instruction.includes('Right?'));
	}
});

test('translateBatch: a lost part (more than 10 missing) is asked again as a part, not line by line', async () => {
	const many = batch(14);
	const st = stub([{}, Object.fromEntries(many.sentences.map((x) => [x.sid, '好']))]);
	const r = await translateBatch(st.complete, 'zh', many, BRIEF, GLOSS);
	assert.equal(Object.keys(r.translations).length, 14);
	assert.equal(st.asked.length, 2);
	assert.equal(st.asked[1].sentences.length, 14);
	assert.equal(st.asked[1].instruction, undefined);
});

test('translateBatch: bad JSON counts as an attempt; a code fence is tolerated; maxRetries 0 means one call', async () => {
	const fenced = JSON.stringify({ translations: [{ id: 's0001', zh: '一', en_head: head('Line 1.') }] });
	const st = stub(['not json at all', '```json\n' + fenced + '\n```']);
	const r = await translateBatch(st.complete, 'zh', batch(1), BRIEF, GLOSS);
	assert.deepEqual(r.translations, { s0001: '一' });
	const none = stub(['[1,2]', full]);
	const r0 = await translateBatch(none.complete, 'zh', batch(3), BRIEF, GLOSS, { maxRetries: 0 });
	assert.equal(none.asked.length, 1);
	assert.deepEqual(r0, { translations: {}, missing: ['s0001', 's0002', 's0003'] });
});

test('translateBatch: unknown ids are ignored, blank text is missing, a repeated id keeps the first', async () => {
	const st = stub([{ s0001: '一', s9999: 'stray', s0002: '  ' }, { s0002: '二' }]);
	const r = await translateBatch(st.complete, 'zh', batch(2), BRIEF, GLOSS);
	assert.deepEqual(r.translations, { s0001: '一', s0002: '二' });
	const dup = JSON.stringify({ translations: [{ id: 's0001', zh: 'first', en_head: 'Line 1.' }, { id: 's0001', zh: 'second', en_head: 'Line 1.' }] });
	const r2 = await translateBatch(stub([dup]).complete, 'zh', batch(1), BRIEF, GLOSS);
	assert.deepEqual(r2.translations, { s0001: 'first' });
});

test('translateBatch: a reply shifted by a line is caught by en_head and those ids are asked again', async () => {
	const en = batch(3).sentences.map((x) => x.en);
	const shifted = JSON.stringify({ translations: [
		{ id: 's0001', zh: '一', en_head: head(en[0]) },
		{ id: 's0002', zh: '三', en_head: head(en[2]) },
		{ id: 's0003', zh: '?', en_head: 'Something else entirely' }] });
	const st = stub([shifted, { s0002: '二' }, { s0003: '三' }]);
	const r = await translateBatch(st.complete, 'zh', batch(3), BRIEF, GLOSS);
	assert.deepEqual(r.translations, full);
	assert.deepEqual(st.asked.slice(1).map((a) => a.sentences.map((x) => x.id)), [['s0002'], ['s0003']]);
});

test('headMatches: lenient on case and punctuation, strict on words', () => {
	assert.ok(headMatches("Grace, it's free!", 'GRACE it\'s'));
	assert.ok(!headMatches("Grace, it's free!", 'grace is'));
	assert.ok(!headMatches('Grace is free', ''));
	assert.ok(headMatches('', 'anything'));
	assert.ok(!headMatches('a b c d e f g', 'a b c d e f'));
});

test('translateBatch: lang picks the output key (fa); ids may come as `id`; a throwing complete propagates', async () => {
	const st = stub([JSON.stringify({ translations: [{ id: 's0001', fa: 'یک', en_head: head('Line 1.') }] })]);
	const b = { sentences: [{ id: 's0001', start: 1, end: 2, en: 'Line 1.' }] };
	assert.deepEqual((await translateBatch(st.complete, 'fa', b, BRIEF, GLOSS)).translations, { s0001: 'یک' });
	await assert.rejects(translateBatch(async () => { throw new Error('boom'); }, 'zh', batch(1), BRIEF, GLOSS), /boom/);
});

test('jsonObject: object only, optional fence', () => {
	assert.deepEqual(jsonObject('```\n{"a":1}\n```'), { a: 1 });
	assert.throws(() => jsonObject('[1]'));
	assert.throws(() => jsonObject('sorry'));
});

// ---------------------------------------------------------------- resolve

const lines = [
	{ sid: 's0001', start: 5, text: 'Welcome to Harpete Church.', low: [[2, 'Harpete', 0.2]], alts: { 'turbo+vocab': 'Welcome to Heartbeat Church.' } },
	{ sid: 's0002', start: 9, text: 'We open the book.' },
];
const seq = (replies) => {
	const s = { seen: [], opts: [], replies: [...replies] };
	s.complete = async (system, user, opts) => { s.seen.push([system, user]); s.opts.push(opts); const r = s.replies.shift(); if (r instanceof Error) throw r; return r; };
	return s;
};

test('resolve: fix applied; unchanged lines and unknown ids dropped; prompt is the brief with suspects marked', async () => {
	const o = seq([JSON.stringify({ fixes: [
		{ id: 's0001', en: 'Welcome to Heartbeat Church.', confidence: 'high', why: 'church name' },
		{ id: 's0002', en: 'We open the book.', confidence: 'low', why: 'unchanged' },
		{ id: 's7777', en: 'nope', confidence: 'high', why: 'unknown id' }] })]);
	const res = await resolve(o.complete, lines, ['Heartbeat Church']);
	assert.deepEqual(Object.keys(res), ['s0001']);
	assert.equal(res.s0001.suggest, 'Welcome to Heartbeat Church.');
	assert.equal(res.s0001.decision, 'fix');
	assert.equal(res.s0001.why, 'church name');
	assert.equal(res.s0001.reason, 'church name');
	assert.deepEqual(res.s0001.options, []);
	assert.ok(o.seen[0][0].includes('ASR resolver brief') && o.seen[0][0].includes('Heartbeat Church'));
	assert.ok(o.seen[0][1].includes('s0001 [0:05] ** Welcome to {?Harpete?} Church.'));
	assert.ok(o.seen[0][1].includes('alt turbo+vocab:') && o.seen[0][1].includes('s0002 [0:09] We open'));
	assert.deepEqual(o.opts[0], { kind: 'resolve', max_tokens: 16000 });
});

test('resolve: ask carries 2-3 options and a reason; keep is left out; a low-confidence note carries options too', async () => {
	const o = seq([JSON.stringify({ fixes: [
		{ id: 's0001', decision: 'ask', en: 'Welcome to Heartbeat Church.', confidence: 'low', meaning_changes: true, why: 'name or noise?',
			options: ['Welcome to Hardbeat Church.', 'Welcome to Heartbeat Church.', 'Welcome to Harpete Church.', 'a fourth'] },
		{ id: 's0002', decision: 'keep', confidence: 'high', why: 'reads fine' }] })]);
	const res = await resolve(o.complete, lines);
	assert.deepEqual(Object.keys(res), ['s0001']);
	assert.equal(res.s0001.decision, 'ask');
	assert.deepEqual(res.s0001.options, ['Welcome to Heartbeat Church.', 'Welcome to Hardbeat Church.', 'Welcome to Harpete Church.']);
	assert.equal(res.s0001.reason, 'name or noise?');
	assert.equal(res.s0001.meaning_changes, true);
	// one option only: the line as heard is added so the reviewer has two to choose from
	const one = seq([JSON.stringify({ fixes: [{ id: 's0002', decision: 'ask', en: 'We open the books.', confidence: 'low', meaning_changes: true, why: 'singular?' }] })]);
	const r1 = await resolve(one.complete, lines);
	assert.deepEqual(r1.s0002.options, ['We open the books.', 'We open the book.']);
	const note = seq([JSON.stringify({ fixes: [{ id: 's0002', decision: 'ask', en: 'We opened the book.', confidence: 'low', meaning_changes: false }] })]);
	const r2 = await resolve(note.complete, lines);
	assert.equal(r2.s0002.decision, 'note');
	assert.equal(r2.s0002.options.length, 2);
	assert.equal(r2.s0002.why, '');
});

test('resolve: malformed JSON yields no suggestions but the part still counts as checked', async () => {
	const done = new Set();
	assert.deepEqual(await resolve(seq(['sorry, I cannot']).complete, lines, null, { checked: done }), {});
	assert.deepEqual([...done].sort(), ['s0001', 's0002']);
});

const many = Array.from({ length: 250 }, (_, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i + 1, text: `line ${i + 1} word` }));
function parts(fail = []) {
	const p = { users: [] };
	p.complete = async (_s, user) => {
		p.users.push(user);
		if (fail.includes(p.users.length)) throw new Error('HTTP 503: the AI service did not answer in time');
		const asked = user.split('Lines to check:').at(-1).split('Context only (after)')[0].split('\n').filter((l) => l.startsWith('s')).map((l) => l.split(' ')[0]);
		const ctx = p.users.length === 1 ? 's0121' : asked[0]; // the model "fixes" a context-only line too
		return JSON.stringify({ fixes: [...asked, ctx].map((id) => ({ id, en: 'fixed ' + id, confidence: 'high' })) });
	};
	return p;
}

test('resolve: 250 lines go as 3 parts of at most 120, with 6 context lines either side; context-only fixes are ignored', async () => {
	const p = parts(), seen = [];
	const res = await resolve(p.complete, many, [], { chunk: 120, context: 6, onPart: (i, n, e) => seen.push([i, n, e]) });
	assert.equal(p.users.length, 3);
	assert.deepEqual(seen.map((s) => s.slice(0, 2)), [[1, 3], [2, 3], [3, 3]]);
	assert.ok(p.users[0].includes('Context only (after):\ns0121') && p.users[1].includes('Context only (before):\ns0115'));
	assert.ok(!p.users[0].includes('s0127'));
	assert.equal(Object.keys(res).length, 250);
	assert.equal(res.s0121.suggest, 'fixed s0121');
});

test('resolve: a part whose call throws is skipped and reported; a fatal error stops the stage', async () => {
	const p = parts([2]), seen = [], done = new Set();
	const res = await resolve(p.complete, many, [], { chunk: 120, onPart: (i, n, e) => seen.push(e), checked: done });
	assert.equal(p.users.length, 3);
	assert.ok(seen[1] instanceof Error && seen[0] === null);
	assert.ok(res.s0001 && !res.s0130 && res.s0241);
	assert.ok(done.has('s0001') && !done.has('s0130'));
	const stale = Object.assign(new Error('stale epoch'), { fatal: true });
	await assert.rejects(resolve(async () => { throw stale; }, many), /stale epoch/);
});

test('resolve: 200 suspect lines, the model asks about all of them; only 20 need a look, 60 are fixed', async () => {
	const over = Array.from({ length: 200 }, (_, i) => ({ sid: `s${String(i + 1).padStart(4, '0')}`, start: i + 1, text: `line ${i + 1} word`, low: [[1, String(i + 1), 0.2]] }));
	const eager = async (_s, user) => JSON.stringify({ fixes: user.split('\n').filter((l) => l.startsWith('s') && l.includes('**')).map((l) => {
		const sid = l.split(' ')[0], i = Number(sid.slice(1));
		if (i % 10 === 0) return { id: sid, decision: 'ask', en: `line ${i} ward`, confidence: 'low', meaning_changes: true, options: [`line ${i} word`] };
		if (i % 3 === 0) return { id: sid, decision: 'fix', en: `line ${i} world`, confidence: 'high' };
		return { id: sid, decision: 'ask', en: `line ${i} words`, confidence: 'low', meaning_changes: false };
	}) });
	const done = new Set();
	const res = await resolve(eager, over, [], { checked: done });
	const asks = Object.values(res).filter((v) => v.decision === 'ask');
	assert.equal(asks.length, 20);
	assert.equal(Object.values(res).filter((v) => v.decision === 'fix').length, 60);
	assert.equal(done.size, 200);
	assert.ok(asks.every((a) => a.options.length >= 2 && a.options.length <= 3));
});

test('decide: the runner enforces the AI-check rules', () => {
	const t = 'We read Romans twelve verse two.';
	assert.equal(decide({ decision: 'fix', en: 'We read Romans 12:2.', confidence: 'high' }, t), 'fix');
	assert.equal(decide({ decision: 'fix', en: 'We read Romans 12:3.', confidence: 'low' }, t), 'note');
	assert.equal(decide({ decision: 'fix', en: 'We read Romans 11:2.', confidence: 'low', meaning_changes: true }, t), 'ask');
	assert.equal(decide({ decision: 'ask', en: 'We read Romans twelve, verse two.', confidence: 'low', meaning_changes: false }, t), 'note');
	const big = 'Today we are going to read together from the book of Romans.';
	assert.equal(decide({ decision: 'fix', en: big, confidence: 'high', meaning_changes: true }, t), 'ask');
	assert.equal(decide({ decision: 'fix', en: big, confidence: 'high' }, t), 'note');
	assert.equal(decide({ decision: 'keep', confidence: 'high' }, t), 'keep');
	assert.equal(decide({ en: 'We read Romans 12:2.', confidence: 'high' }, t), 'fix');
	assert.equal(decide({ en: 'We read Romans 12:3.', confidence: 'low' }, t), 'note');
});

test('changedWords: the larger side of every changed span, like difflib', () => {
	assert.equal(changedWords('a b c', 'a b c'), 0);
	assert.equal(changedWords('We read Romans twelve verse two.', 'We read Romans 12:2.'), 3);
	assert.equal(changedWords('a b c d', 'a x y d'), 2);
	assert.equal(changedWords('a b', 'a b c d e'), 3);
	assert.equal(changedWords('', 'a b'), 2);
});

// ---------------------------------------------------------------- translationChoices

const ctx = { prev: 'Earlier.', line: 'Grace is free.', next: 'Next.', current: '恩典是免费的。', problem: 'too literal' };
const choices = (replies) => {
	const s = { users: [], systems: [], replies: [...replies] };
	s.complete = async (system, user) => { s.systems.push(system); s.users.push(JSON.parse(user)); return s.replies.shift(); };
	return s;
};

test('translationChoices: up to 3 distinct strings, never `current`, plus a reason; the prompt carries the brief and the line', async () => {
	const s = choices([JSON.stringify({ options: ['恩典是白白的。', '  恩典是免费的。 ', '恩典是白白的。', 7, '', '恩典不用钱。', '恩典是礼物。'], reason: 'differ in tone' })]);
	const r = await translationChoices(s.complete, 'zh', ctx, BRIEF, GLOSS);
	assert.deepEqual(r, { options: ['恩典是白白的。', '恩典不用钱。', '恩典是礼物。'], reason: 'differ in tone' });
	assert.ok(s.systems[0].includes(BRIEF) && s.systems[0].includes(GLOSS) && s.systems[0].includes('zh'));
	assert.deepEqual(s.users[0], { context_before: ['Earlier.'], line: 'Grace is free.', context_after: ['Next.'], current: '恩典是免费的。', problem: 'too literal' });
});

test('translationChoices: a line with no translation; malformed JSON is retried once; then empty options', async () => {
	const s = choices(['nope', '```json\n{"options": ["一", "二"], "reason": "x"}\n```']);
	const r = await translationChoices(s.complete, 'zh', { line: 'Amen.', current: '', problem: 'no translation' }, BRIEF, GLOSS);
	assert.deepEqual(r, { options: ['一', '二'], reason: 'x' });
	assert.deepEqual(s.users[0].context_before, []);
	const bad = choices(['nope', '{"options": [1, "  "], "reason": 3}']);
	assert.deepEqual(await translationChoices(bad.complete, 'zh', ctx, BRIEF, GLOSS), { options: [], reason: '' });
	assert.equal(bad.replies.length, 0);
});
