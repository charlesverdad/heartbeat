// Two-way in the room: English and Vietnamese both spoken from the front, each sentence detected and captioned in the
// other language. From Azure's result to the cue the room stores, to what a phone and the projector show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { detectedLocale, FinalQueue, recognizerTargets, shapeHeard, SPOKEN, wantedLangs } from '../public/pipeline.mjs';
import { parsePublisherMessage } from '../src/protocol.mjs';
import { overlayLine, phoneLine, textFor } from '../public/viewer.mjs';
import { CaptionFlow } from '../public/captions.mjs';

// An Azure TranslationRecognizer result, as heard() in operator.js reads it.
const azure = (text, said, translations) => ({ text, said, get: (l) => translations[l] || '' });

// What the operator publishes for a settled line (publishFinal), through the room's validation.
const cueOf = (h) => {
	const msg = parsePublisherMessage(JSON.stringify({ t: 'final', seg: '1.0', en: h.en, tr: h.tr, ...(h.src !== 'en' ? { src: h.src } : {}) }));
	return { id: 1, ...msg };
};

// Azure, two-way with Vietnamese, translating to en (for the other side), vi and fa (someone reads Farsi).
const EN_SPOKEN = azure('God is close to the broken-hearted.', 'en-US', { en: 'God is close to the broken-hearted.', vi: 'Chúa ở gần những người có tấm lòng tan vỡ.', fa: 'خدا به دل‌شکستگان نزدیک است.' });
const VI_SPOKEN = azure('Cảm ơn mọi người đã đến hôm nay.', 'vi-VN', { en: 'Thank you all for coming today.', vi: 'Cảm ơn mọi người đã đến hôm nay.', fa: 'از همه برای آمدن امروز سپاسگزارم.' });
const TARGETS = ['vi', 'fa'];

test('Azure result → { en, tr, src } for both directions', () => {
	const en = shapeHeard({ ...EN_SPOKEN, pair: 'vi', targets: TARGETS });
	assert.equal(en.src, 'en');
	assert.equal(en.en, 'God is close to the broken-hearted.');
	assert.equal(en.tr.vi, 'Chúa ở gần những người có tấm lòng tan vỡ.');
	assert.equal(en.tr.fa, 'خدا به دل‌شکستگان نزدیک است.');

	const vi = shapeHeard({ ...VI_SPOKEN, pair: 'vi', targets: TARGETS });
	assert.equal(vi.src, 'vi');
	assert.equal(vi.en, 'Thank you all for coming today.', 'English: the translation');
	assert.equal(vi.tr.vi, 'Cảm ơn mọi người đã đến hôm nay.', 'Vietnamese: what was said');
	assert.equal(vi.tr.fa, 'از همه برای آمدن امروز سپاسگزارم.', 'Farsi: translated from the detected Vietnamese');
	// What was said wins over Azure's vi→vi "translation", whatever it returns.
	assert.equal(shapeHeard({ ...azure('Xin chào.', 'vi-VN', { en: 'Hello.', vi: 'Chào.' }), pair: 'vi', targets: ['vi'] }).tr.vi, 'Xin chào.');
});

test('detection: only the pair\'s own locale is the other side; anything else counts as English', () => {
	for (const said of ['en-US', 'en-AU', '', 'Unknown', 'fa-IR']) assert.equal(shapeHeard({ ...azure('Amen.', said, { vi: 'A-men.' }), pair: 'vi', targets: ['vi'] }).src, 'en', said);
	assert.equal(shapeHeard({ ...azure('A-men.', 'vi-VN', { en: 'Amen.' }), pair: 'vi', targets: ['vi'] }).src, 'vi');
	// One-way: no detection at all.
	assert.deepEqual(shapeHeard({ ...azure('Hello.', 'vi-VN', { vi: 'Xin chào.' }), pair: null, targets: ['vi'] }), { en: 'Hello.', tr: { vi: 'Xin chào.' }, src: 'en' });
	// Spoken Chinese is heard as Mandarin (Simplified); the Traditional translation is kept when there is one.
	const zh = shapeHeard({ ...azure('谢谢大家', 'zh-CN', { en: 'Thank you all', 'zh-Hant': '謝謝大家' }), pair: 'zh-Hant', targets: ['zh-Hant'] });
	assert.deepEqual([zh.src, zh.tr['zh-Hant'], zh.en], ['zh-Hant', '謝謝大家', 'Thank you all']);
	assert.equal(SPOKEN.vi, 'vi-VN');
});

test('the recogniser asks for English too in two-way, and only then', () => {
	assert.deepEqual(recognizerTargets(['vi', 'fa'], true), ['en', 'vi', 'fa']);
	assert.deepEqual(recognizerTargets(['vi'], false), ['vi']);
});

test('the cue the room stores, both directions', () => {
	const en = cueOf(shapeHeard({ ...EN_SPOKEN, pair: 'vi', targets: TARGETS }));
	assert.equal(en.src, undefined, 'English speech has no src');
	assert.equal(en.en, 'God is close to the broken-hearted.');
	const vi = cueOf(shapeHeard({ ...VI_SPOKEN, pair: 'vi', targets: TARGETS }));
	assert.equal(vi.src, 'vi');
	assert.deepEqual(Object.keys(vi.tr).sort(), ['fa', 'vi']);
});

test('phones: each reader sees every line in their own language, never blank, never twice', () => {
	const en = cueOf(shapeHeard({ ...EN_SPOKEN, pair: 'vi', targets: TARGETS }));
	const vi = cueOf(shapeHeard({ ...VI_SPOKEN, pair: 'vi', targets: TARGETS }));
	// Vietnamese reader
	assert.deepEqual(phoneLine(en, 'vi'), { main: 'Chúa ở gần những người có tấm lòng tan vỡ.', under: '' });
	assert.deepEqual(phoneLine(vi, 'vi'), { main: 'Cảm ơn mọi người đã đến hôm nay.', under: '' });
	// ...with "English under each line": the original under a translation, the translation under an original.
	assert.deepEqual(phoneLine(en, 'vi', true), { main: 'Chúa ở gần những người có tấm lòng tan vỡ.', under: 'God is close to the broken-hearted.' });
	assert.deepEqual(phoneLine(vi, 'vi', true), { main: 'Cảm ơn mọi người đã đến hôm nay.', under: 'Thank you all for coming today.' });
	// English reader (the option changes nothing: the line is already English)
	for (const showEn of [false, true]) {
		assert.deepEqual(phoneLine(en, 'en', showEn), { main: 'God is close to the broken-hearted.', under: '' });
		assert.deepEqual(phoneLine(vi, 'en', showEn), { main: 'Thank you all for coming today.', under: '' });
	}
	// Farsi reader, when the operator offers Farsi: both directions translated.
	assert.equal(phoneLine(en, 'fa').main, 'خدا به دل‌شکستگان نزدیک است.');
	assert.equal(phoneLine(vi, 'fa').main, 'از همه برای آمدن امروز سپاسگزارم.');
	// Azure gave no English for a Vietnamese sentence: an English reader sees "…", a Vietnamese reader no empty line.
	const noEn = cueOf({ en: '', tr: { vi: 'Amen.' }, src: 'vi' });
	assert.equal(textFor(noEn, 'en'), '');
	assert.deepEqual(phoneLine(noEn, 'en'), { main: '…', under: '' });
	assert.deepEqual(phoneLine(noEn, 'vi', true), { main: 'Amen.', under: '' });
});

test('projector: each line in the language it was not spoken in, what was said underneath', () => {
	const en = cueOf(shapeHeard({ ...EN_SPOKEN, pair: 'vi', targets: TARGETS }));
	const vi = cueOf(shapeHeard({ ...VI_SPOKEN, pair: 'vi', targets: TARGETS }));
	assert.deepEqual(overlayLine(en, 'vi'), { text: 'Chúa ở gần những người có tấm lòng tan vỡ.', lang: 'vi', under: 'God is close to the broken-hearted.', underLang: 'en' });
	assert.deepEqual(overlayLine(vi, 'vi'), { text: 'Thank you all for coming today.', lang: 'en', under: 'Cảm ơn mọi người đã đến hôm nay.', underLang: 'vi' });
	// pair=0: every line in the overlay's language, as before two-way.
	assert.equal(overlayLine(vi, 'vi', { flip: false }).text, 'Cảm ơn mọi người đã đến hôm nay.');
	// An English overlay: English for every line.
	assert.deepEqual(overlayLine(vi, 'en'), { text: 'Thank you all for coming today.', lang: 'en', under: '', underLang: 'en' });
	assert.equal(overlayLine(en, 'en').text, 'God is close to the broken-hearted.');
	// A Farsi overlay: Farsi for both directions.
	assert.equal(overlayLine(vi, 'fa').text, 'از همه برای آمدن امروز سپاسگزارم.');
	// No English for a Vietnamese line: it stays in Vietnamese rather than going blank.
	assert.equal(overlayLine(cueOf({ en: '', tr: { vi: 'Amen.' }, src: 'vi' }), 'vi').text, 'Amen.');
	// One-way lines (no src) are unchanged.
	assert.deepEqual(overlayLine({ en: 'Hi.', tr: { vi: 'Chào.' } }, 'vi'), { text: 'Chào.', lang: 'vi', under: 'Hi.', underLang: 'en' });
});

test('projector: a change of language starts a new line, so no line mixes the two', () => {
	const f = new CaptionFlow({ maxChars: 60 });
	f.addFinal('Chúa ở gần.');
	f.breakLine();
	f.addFinal('Thank you all.');
	assert.deepEqual(f.lines(3).map((l) => l.join(' ')), ['Chúa ở gần.', 'Thank you all.']);
	f.setInterim('Đó là');
	f.breakLine(); // the other side again: the live English sentence was not theirs
	assert.deepEqual(f.lines(3).map((l) => l.join(' ')), ['Chúa ở gần.', 'Thank you all.']);
	f.breakLine(); // nothing settled since: no empty line
	assert.equal(f.lines(5).length, 2);
});

test('only languages being read are translated; in two-way the language spoken back always is', () => {
	const offered = ['vi', 'fa'];
	// Only English readers: Vietnamese still runs (the room needs Vietnamese speech recognised and English translated).
	assert.deepEqual(wantedLangs({ offered, langCounts: { en: 3 }, viewers: 3, keepFirst: true }), ['vi']);
	// Farsi readers only: Farsi, plus Vietnamese for two-way.
	assert.deepEqual(wantedLangs({ offered, langCounts: { fa: 2 }, viewers: 2, keepFirst: true }), ['vi', 'fa']);
	assert.deepEqual(wantedLangs({ offered, langCounts: { fa: 2 }, viewers: 2 }), ['fa'], 'one-way: Farsi alone');
	// A viewer that has not said (an old page), "always", "caption anyway", or no word from the room: everything.
	assert.deepEqual(wantedLangs({ offered, langCounts: { vi: 1 }, viewers: 2 }), offered);
	assert.deepEqual(wantedLangs({ offered, langCounts: { vi: 1 }, viewers: 1, always: true }), offered);
	assert.deepEqual(wantedLangs({ offered, langCounts: { vi: 1 }, viewers: 1, force: true }), offered);
	assert.deepEqual(wantedLangs({ offered, langCounts: null }), offered);
});

test('lines of both sides reach the screens in spoken order', () => {
	const out = [];
	const q = new FinalQueue((i) => out.push(`${i.src}:${i.out.en}`));
	const a = Object.assign(q.add('1', 'He was a faithful man.', { vi: 'Ông là người trung tín.' }), { src: 'en' });
	const b = Object.assign(q.add('2', 'Thank you.', { vi: 'Cảm ơn.' }), { src: 'vi' });
	q.settle(b, null); // Vietnamese goes out as heard at once
	assert.deepEqual(out, [], 'waits for the English sentence still with the AI');
	q.settle(a, { en: 'He was a faithful man.', tr: { vi: 'Ông là người trung tín.' } });
	assert.deepEqual(out, ['en:He was a faithful man.', 'vi:Thank you.']);
});

test('live words: the detected language is read from a partial result too (the SDK helper throws there)', () => {
	const SDK = createRequire(import.meta.url)('microsoft-cognitiveservices-speech-sdk');
	const fromResult = (r) => SDK.AutoDetectSourceLanguageResult.fromResult(r);
	// A partial result as Azure sends it in two-way mode: the language in the JSON, no confidence until it settles.
	const partial = {
		properties: new SDK.PropertyCollection(),
		json: JSON.stringify({ Text: 'Xin chào tất cả mọi', PrimaryLanguage: { Language: 'vi-VN' } }),
	};
	assert.throws(() => fromResult(partial), 'the SDK still throws on partials (if this fails, the fallback can go)');
	assert.equal(detectedLocale(partial, fromResult), 'vi-VN');
	// A settled result: the SDK's own answer wins.
	assert.equal(detectedLocale({ json: '{"PrimaryLanguage":{"Language":"vi-VN"}}' }, () => ({ language: 'en-US' })), 'en-US');
	// Nothing to go on: '' (treated as English).
	assert.equal(detectedLocale({ json: 'not json' }, () => { throw new Error('no'); }), '');
	// And the live line comes out as Vietnamese spoken, English translated.
	const h = shapeHeard({ text: 'Xin chào tất cả mọi', said: detectedLocale(partial, fromResult), get: (l) => ({ en: 'Hello everyone' })[l] || '', pair: 'vi', targets: ['vi'] });
	assert.deepEqual(h, { en: 'Hello everyone', tr: { vi: 'Xin chào tất cả mọi' }, src: 'vi' });
});
