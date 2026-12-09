import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargeLlm, chargeSpeech, releaseSpeech, sessionCost, sydneyDay, TOKEN_SPAN_MS } from '../src/budget-core.mjs';
import { buildMessages, parseCorrection, worthCorrecting } from '../src/correct.mjs';
import { FinalQueue, worthCorrecting as clientWorth } from '../public/pipeline.mjs';

const T0 = Date.parse('2026-12-13T00:00:00Z'); // 11 am Sunday in Sydney
const MIN = 60000;

test('Sydney day boundaries', () => {
	assert.equal(sydneyDay(T0), '2026-12-13');
	assert.equal(sydneyDay(Date.parse('2026-12-13T13:30:00Z')), '2026-12-14'); // 00:30 Monday, Sydney
});

test('each token reserves 10 minutes; the next token or a stop gives back what was not used', () => {
	let r = chargeSpeech(null, T0, 240, 'a');
	assert.ok(r.ok);
	assert.equal(r.usage.speechMs, TOKEN_SPAN_MS);
	r = chargeSpeech(r.usage, T0 + 8 * MIN, 240, 'a'); // refresh after 8 min: 8 used + 10 reserved
	assert.equal(r.usage.speechMs, 8 * MIN + TOKEN_SPAN_MS);
	const u = releaseSpeech(r.usage, T0 + 11 * MIN, 'a'); // stopped 3 min later
	assert.equal(u.speechMs, 11 * MIN);
	assert.deepEqual(u.open, {});
});

test('concurrent sessions are each counted', () => {
	let u = null;
	for (let t = 0; t < 60 * MIN; t += 9 * MIN) {
		for (const s of ['a', 'b', 'c']) u = chargeSpeech(u, T0 + t, 1000, s).usage;
	}
	for (const s of ['a', 'b', 'c']) u = releaseSpeech(u, T0 + 60 * MIN, s);
	assert.equal(u.speechMs, 3 * 60 * MIN);
});

test('a failed or one-token session is charged only what it used; short sessions are not free', () => {
	let u = chargeSpeech(null, T0, 240, 'x').usage;
	u = releaseSpeech(u, T0, 'x'); // token could not be issued
	assert.equal(u.speechMs, 0);
	u = chargeSpeech(u, T0, 240, 'y').usage;
	u = releaseSpeech(u, T0 + 5 * MIN, 'y'); // a 5-minute session
	assert.equal(u.speechMs, 5 * MIN);
});

test('the daily speech cap refuses new tokens; a new Sydney day starts from zero', () => {
	let u = null;
	let t = T0;
	let refused = 0;
	for (let i = 0; i < 40; i++, t += 8 * MIN) {
		const r = chargeSpeech(u, t, 60, 's');
		u = r.usage;
		if (!r.ok) refused += 1;
	}
	assert.ok(refused > 0, 'refused past the cap');
	assert.ok(u.speechMs <= 60 * MIN);
	// Last token of the evening, then a morning start: nothing from last night lands on the new day.
	const tomorrow = chargeSpeech(u, Date.parse('2026-12-13T22:00:00Z'), 60, 's');
	assert.ok(tomorrow.ok);
	assert.equal(tomorrow.usage.day, '2026-12-14');
	assert.equal(tomorrow.usage.speechMs, TOKEN_SPAN_MS);
});

test('the daily LLM cap', () => {
	let u = null;
	for (let i = 0; i < 3; i++) u = chargeLlm(u, T0, 3).usage;
	assert.equal(chargeLlm(u, T0, 3).ok, false);
});

test('session cost from audio time and tokens', () => {
	const p = { speechPerHour: 2.5, llmInPerM: 0.4, llmOutPerM: 1.6 };
	assert.deepEqual(sessionCost({ audioSec: 5400, promptTokens: 300000, completionTokens: 50000 }, p), { speechUsd: 3.75, llmUsd: 0.2, totalUsd: 3.95 });
});

test('no LLM call for silence, "Mmm" or fragments', () => {
	for (const s of ['', 'Mmm.', 'Amen.', 'Death.', '32 15', 'And saw him?'.slice(0, 7)]) {
		assert.equal(worthCorrecting(s), false, s);
		assert.equal(clientWorth(s), false, s);
	}
	assert.ok(worthCorrecting('And saw him.'));
	assert.ok(worthCorrecting(null) === false);
});

test('correction prompt carries context, rules and only the chosen languages', () => {
	const { messages, langs } = buildMessages({ en: 'she won', prev: ['a', 'b', 'c'], targets: ['vi', 'xx'], passage: 'John 11', names: ['Wonki'] });
	assert.deepEqual(langs, ['vi']);
	assert.match(messages[0].content, /Ngài/);
	assert.match(messages[1].content, /PREVIOUS: a b c/);
	assert.match(messages[1].content, /John 11/);
	assert.match(messages[1].content, /Wonki/);
	const withNotes = buildMessages({ en: 'x', prev: ['1', '2', '3', '4', '5', '6'], notes: 'Memorial for Sarah' });
	assert.match(withNotes.messages[1].content, /PREVIOUS: 3 4 5 6\n/);
	assert.match(withNotes.messages[1].content, /Notes from the operator: Memorial for Sarah/);
});

test('church rules and the target language glossary go in the prompt', () => {
	const glossary = { vi: { church: { 'Pastor Josh': 'Mục sư Josh' }, _ambiguous: { shepherd: 'trưởng nhóm, never mục sư' } }, fa: { church: { pastor: 'کشیش' } } };
	const { messages } = buildMessages({ en: 'x', targets: ['vi'], glossary });
	assert.match(messages[0].content, /only Pastor Josh holds/);
	assert.match(messages[0].content, /Pastor Josh = Mục sư Josh/);
	assert.match(messages[0].content, /shepherd = trưởng nhóm/);
	assert.doesNotMatch(messages[0].content, /کشیش/, 'only the chosen languages');
	const fa = buildMessages({ en: 'x', targets: ['fa'], glossary }).messages[0].content;
	assert.match(fa, /New Millennium Version/);
	assert.doesNotMatch(fa, /Old Version/);
});

test('the model can decline audio it cannot make sense of', () => {
	const d = parseCorrection('{"drop": true}', ['vi'], 'Like comforting, the closer to the Star Wars.');
	assert.equal(d.drop, true);
	assert.deepEqual(d.parts, []);
	// A long line always holds something real: never dropped, Azure's version stands.
	const long = 'God. Yes, vodka. Father God, we thank You for the visa that came through for the family, the mother, father, and two sisters.';
	assert.equal(parseCorrection('{"drop": true}', ['vi'], long), null);
});

test('correction answers are parsed defensively', () => {
	const en = 'Although he know whats gonna happen, but it hurts him.';
	assert.deepEqual(parseCorrection('{"en":"Although He knows, it hurts Him.","vi":"Dù Ngài biết"}', ['vi'], en).parts, [{ en: 'Although He knows, it hurts Him.', tr: { vi: 'Dù Ngài biết' } }]);
	const two = parseCorrection(JSON.stringify({ parts: [{ en: 'Although He knows what will happen,', vi: 'Dù Ngài biết,' }, { en: 'it hurts Him.', vi: 'Ngài đau lòng.' }] }), ['vi'], en);
	assert.equal(two.parts.length, 2);
	assert.equal(two.en, 'Although He knows what will happen, it hurts Him.');
	assert.equal(two.tr.vi, 'Dù Ngài biết, Ngài đau lòng.');
	assert.equal(parseCorrection(JSON.stringify({ parts: [{ en: 'Although He knows what will happen, it hurts' }] }), ['vi'], en), null, 'a part without its translation');
	assert.equal(parseCorrection('not json', ['vi'], en), null);
	assert.equal(parseCorrection('{"vi":"x"}', ['vi'], en), null);
	assert.equal(parseCorrection(JSON.stringify({ en: 'x'.repeat(500), vi: 'y' }), ['vi'], en), null, 'a rewrite, not a correction');
	assert.equal(parseCorrection('{"en":"ok"}', ['vi'], en), null, 'too short to be the same sentence');
});

test('sentences reach the screens in spoken order, whatever order corrections return', () => {
	const out = [];
	const q = new FinalQueue((i) => out.push(i.out.en));
	const a = q.add('1', 'one two three', { vi: 'một' });
	const b = q.add('2', 'four five six', { vi: 'bốn' });
	assert.deepEqual(q.compose({ en: 'seven', tr: { vi: 'bảy' } }, ['vi']), { en: 'one two three four five six seven', tr: { vi: 'một bốn bảy' } });
	q.settle(b, { en: 'FOUR', tr: {} });
	assert.deepEqual(out, []);
	q.settle(a, null);
	assert.deepEqual(out, ['one two three', 'FOUR']);
	assert.equal(q.size, 0);
	assert.deepEqual(FinalQueue.context(['p0', 'p1', 'p2', 'p3'], [a, b], b), ['p1', 'p2', 'p3', 'one two three']);
});

test('long Azure sentences are split at sentence ends only when languages line up', async () => {
	const { splitLong } = await import('../public/pipeline.mjs');
	const en = 'No, none of them matter. She would just be crying. I felt like saying that I just want her to walk through the door and say hi one more time. I just want to hold her. I just want to hug her.';
	const vi = 'Không, không điều gì quan trọng. Cô ấy chỉ khóc. Tôi muốn nói rằng tôi chỉ muốn cô ấy bước qua cửa và chào thêm một lần nữa. Tôi chỉ muốn ôm cô ấy. Tôi chỉ muốn ôm chặt cô ấy.';
	const parts = splitLong(en, { vi }, 20);
	assert.ok(parts.length >= 2);
	assert.equal(parts.map((p) => p.en).join(' '), en);
	assert.equal(parts.map((p) => p.tr.vi).join(' '), vi);
	for (const p of parts) assert.ok(p.en.split(' ').length <= 25 || !p.en.includes('. '));
	assert.equal(splitLong(en, { vi: 'Một câu dài không có dấu chấm' }, 20).length, 1, 'mismatched counts stay whole');
	assert.equal(splitLong('short one.', { vi: 'ngắn.' }).length, 1);
});

test('while the speaker keeps going, an unfinished last part is carried to the next result', () => {
	const heard = 'It gave you an opportunity. To realize what is the.';
	const two = JSON.stringify({ parts: [{ en: 'It gave you an opportunity.', vi: 'Nó cho bạn một cơ hội.' }, { en: 'To realize what is the', vi: 'Để nhận ra điều gì là' }] });
	const c = parseCorrection(two, ['vi'], heard, { carry: true });
	assert.equal(c.rest, 'To realize what is the');
	assert.equal(c.parts.length, 1);
	assert.equal(c.tr.vi, 'Nó cho bạn một cơ hội.');
	const whole = parseCorrection(JSON.stringify({ parts: [{ en: 'To realize what is the', vi: 'x' }] }), ['vi'], 'To realize what is the.', { carry: true });
	assert.deepEqual(whole.parts, []);
	assert.equal(whole.rest, 'To realize what is the');
	// Not carrying (the speaker paused): the unfinished part is captioned as it is.
	assert.equal(parseCorrection(two, ['vi'], heard).parts.length, 2);
	assert.equal(parseCorrection(JSON.stringify({ parts: [{ en: 'Done.', vi: 'Xong.' }] }), ['vi'], 'Done.', { carry: true }).rest, undefined);
});
