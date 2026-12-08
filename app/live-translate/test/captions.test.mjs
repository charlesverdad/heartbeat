import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CaptionFlow, diffTokens, tokenize, wrapTokens } from '../public/captions.mjs';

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
