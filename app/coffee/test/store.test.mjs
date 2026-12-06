import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, toCSV, dayOf } from '../public/store.js';

const memory = () => {
	const m = new Map();
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m };
};
const SUN = Date.parse('2026-12-06T00:30:00Z'); // 11:30 am in Sydney

test('orders are numbered per Sydney day and saved', () => {
	const s = memory();
	let now = SUN;
	const store = createStore(s, () => now);
	assert.equal(store.add({ name: 'A', items: [{ drink: 'latte' }] }).order.number, 1);
	assert.equal(store.add({ name: 'B', items: [{ drink: 'latte' }] }).order.number, 2);
	now += 86400000;
	assert.equal(store.add({ name: 'C', items: [{ drink: 'latte' }] }).order.number, 1);
	assert.equal(createStore(s, () => now).all().length, 3, 'survives a reload');
	assert.equal(dayOf(Date.parse('2026-12-05T14:00:00Z')), '2026-12-06', 'Sydney date, not UTC');
});

test('ticking every drink finishes the order; undo reopens it', () => {
	const store = createStore(memory(), () => SUN);
	const { order } = store.add({ name: 'A', items: [{ drink: 'latte' }, { drink: 'mocha' }] });
	store.toggleItem(order.id, 0);
	assert.equal(store.todays()[0].doneAt, null);
	store.toggleItem(order.id, 1);
	assert.ok(store.todays()[0].doneAt);
	store.toggleOrder(order.id);
	assert.equal(store.todays()[0].doneAt, null);
	assert.ok(store.todays()[0].items.every((it) => !it.done));
});

test('an imported order is only added once; delete can be undone', () => {
	const store = createStore(memory(), () => SUN);
	assert.equal(store.add({ id: 'phone-1', name: 'A', items: [{ drink: 'latte' }], source: 'qr' }).duplicate, false);
	assert.equal(store.add({ id: 'phone-1', name: 'A', items: [{ drink: 'latte' }], source: 'qr' }).duplicate, true);
	const gone = store.remove('phone-1');
	assert.equal(store.todays().length, 0);
	store.restore(gone);
	assert.equal(store.todays().length, 1);
});

test('history older than 6 months is dropped on load', () => {
	const s = memory();
	createStore(s, () => SUN - 200 * 86400000).add({ name: 'Old', items: [{ drink: 'latte' }] });
	createStore(s, () => SUN).add({ name: 'New', items: [{ drink: 'latte' }] });
	assert.deepEqual(createStore(s, () => SUN).all().map((o) => o.name), ['New']);
});

test('CSV export quotes commas and defuses formulas', () => {
	const store = createStore(memory(), () => SUN);
	store.add({ name: '=HYPERLINK("x")', items: [{ drink: 'latte', note: 'oat, please' }] });
	const csv = toCSV(store.all(), (it) => ({ title: it.drink, mods: '' }));
	assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
	assert.match(csv, /"oat, please"/);
});
