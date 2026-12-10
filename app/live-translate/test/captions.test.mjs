import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CaptionFlow, continueAfter, diffTokens, tokenize, wrapTokens } from '../public/captions.mjs';

const text = (lines) => lines.map((l) => l.join(' '));

test('greedy wrap respects the width and is prefix-stable', () => {
	const toks = tokenize('một hai ba bốn năm sáu bảy tám chín mười mười một mười hai');
	const a = wrapTokens(toks, 16);
	for (const l of text(a)) assert.ok(l.length <= 16, l);
	// Appending words never changes earlier lines.
	const b = wrapTokens(toks.concat(['thêm', 'nữa']), 16);
	assert.deepEqual(b.slice(0, a.length - 1), a.slice(0, a.length - 1));
});

test('settled lines are committed and never reflow; only the tail changes', () => {
	const f = new CaptionFlow({ maxChars: 20 });
	f.addFinal('Chúa yêu thương chúng ta rất nhiều và Ngài');
	const committed = text(f.committed);
	f.setInterim('đã ban Con một của Ngài');
	f.setInterim('đã ban Con một của Ngài cho thế gian');
	assert.deepEqual(text(f.committed), committed);
	const shown = text(f.lines(2));
	assert.ok(shown.join(' ').endsWith('thế gian'), shown.join(' | '));
	for (const l of text(f.lines(10))) assert.ok(l.length <= 20, l);
});

test('a revised interim only animates from the first changed word', () => {
	const f = new CaptionFlow({ maxChars: 40 });
	f.setInterim('hôm nay chúng ta đọc');
	const before = f.lines(2);
	f.setInterim('hôm nay chúng ta cùng đọc Giô-suê');
	const after = f.lines(2);
	const fresh = diffTokens(before, after).flat();
	const words = after.flat();
	assert.deepEqual(words.filter((_, i) => fresh[i]), ['cùng', 'đọc', 'Giô-suê']);
});

test('scrolling lines away does not re-animate words still on screen', () => {
	const prev = [['a', 'b'], ['c', 'd']];
	const next = [['c', 'd'], ['e']];
	assert.deepEqual(diffTokens(prev, next), [[false, false], [true]]);
	assert.deepEqual(diffTokens([], [['x']]), [[true]]);
});

test('Chinese is wrapped by character with no spaces', () => {
	const f = new CaptionFlow({ maxChars: 6, spaced: false });
	f.addFinal('我们领受恩典而不是赚取恩典');
	for (const l of f.lines(5)) assert.ok(l.join('').length <= 6);
	assert.equal(f.lines(5).map((l) => l.join('')).join(''), '我们领受恩典而不是赚取恩典');
});

test('a re-made translation only changes the bottom line once the sentence fills more than one', () => {
	const f = new CaptionFlow({ maxChars: 20, freeze: true });
	f.setInterim('aa bb cc dd ee ff gg hh');
	const top = text(f.lines(2))[0];
	assert.equal(top, 'aa bb cc dd ee ff gg');
	// The translator re-makes the sentence: early words change and move about.
	f.setInterim('xx bb yy dd ee ff gg hh ii jj');
	assert.equal(text(f.lines(2))[0], top, 'the top line stays as it was');
	assert.equal(text(f.lines(2))[1], 'hh ii jj', 'and the new words carry on after it');
	// The sentence settles with yet another wording: the frozen line still stands, the rest follows the final.
	f.addFinal('zz bb yy dd ee ff gg hh ii jj kk');
	assert.deepEqual(text(f.lines(2)), [top, 'hh ii jj kk']);
	assert.deepEqual(f.frozen, []);
});

test('without freeze (the default) every line can change', () => {
	const f = new CaptionFlow({ maxChars: 20 });
	f.setInterim('aa bb cc dd ee ff gg hh');
	f.setInterim('xx bb yy dd ee ff gg hh ii jj');
	assert.equal(text(f.lines(2))[0], 'xx bb yy dd ee ff gg');
});

test('continueAfter finds where the new version carries on, near the same place', () => {
	const fz = tokenize('he knew what would happen');
	// Same ending, a word added earlier: carries on after the match, not at the same count.
	assert.deepEqual(continueAfter(fz, tokenize('he already knew what would happen, but it hurt')), ['but', 'it', 'hurt']);
	// Punctuation and case do not count.
	assert.deepEqual(continueAfter(fz, tokenize('He knew what would HAPPEN. And then')), ['And', 'then']);
	// No match: the same word count.
	assert.deepEqual(continueAfter(fz, tokenize('one two three four five six seven')), ['six', 'seven']);
	// A shorter new version shows nothing new yet.
	assert.deepEqual(continueAfter(fz, tokenize('one two')), []);
	// Chinese characters.
	const zh = tokenize('祂知道會發生', false);
	assert.deepEqual(continueAfter(zh, tokenize('祂早就知道會發生什麼', false), false), ['什', '麼']);
});

test('a hidden or stopped feed drops the frozen words', () => {
	const f = new CaptionFlow({ maxChars: 20, freeze: true });
	f.setInterim('aa bb cc dd ee ff gg hh');
	f.clearInterim();
	assert.deepEqual(f.lines(2), []);
	f.addFinal('new sentence');
	assert.deepEqual(text(f.lines(2)), ['new sentence']);
});

test('first() counts lines as they scroll up, past the ones forgotten', () => {
	const f = new CaptionFlow({ maxChars: 10, keep: 2 });
	assert.equal(f.first(2), 0);
	f.setInterim('aaaa bbbb cccc');
	assert.equal(f.first(2), 0, 'two lines fit');
	f.setInterim('aaaa bbbb cccc dddd eeee');
	assert.equal(f.first(2), 1, 'a third line scrolls the first up');
	f.addFinal('aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii');
	assert.equal(f.first(2), 3);
	assert.equal(f.dropped, 2);
	f.reset();
	assert.equal(f.first(2), 0);
});
