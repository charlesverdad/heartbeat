import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultMenu, viewMenu, cleanItem, cleanMenu, itemTitle, byId, defaults } from '../public/menu.js';
import { createMenuStore } from '../public/menustore.js';

const memory = () => {
	const m = new Map();
	return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
const drink = (view, id) => byId(view.drinks, id);

test('long black has no milk option', () => {
	const lb = drink(viewMenu(defaultMenu()), 'long-black');
	assert.equal(lb.milk, false);
	assert.deepEqual(lb.milks, []);
	assert.equal(cleanItem({ drink: 'long-black', milk: 'oat' }, viewMenu(defaultMenu())).milk, undefined);
});

test('running out of oat takes the Oat choice away everywhere, and orders for it are refused', () => {
	const menu = { ...defaultMenu(), out: ['milk:oat'] };
	const view = viewMenu(menu);
	for (const d of view.drinks) assert.ok(!d.milks.some((m) => m.id === 'oat'), d.id);
	assert.throws(() => cleanItem({ drink: 'latte', milk: 'oat' }, view), /Oat milk has run out/);
	assert.equal(cleanItem({ drink: 'latte', milk: 'soy' }, view).milk, 'soy');
});

test('running out of full cream makes the next milk the default', () => {
	const view = viewMenu({ ...defaultMenu(), out: ['milk:full'] });
	assert.equal(defaults(drink(view, 'flat-white')).milk, 'skim');
	assert.equal(cleanItem({ drink: 'flat-white' }, view).milk, 'skim');
});

test('running out of chocolate hides mocha and hot chocolate, and says why', () => {
	const view = viewMenu({ ...defaultMenu(), out: ['chocolate'] });
	assert.equal(drink(view, 'mocha'), undefined);
	assert.equal(drink(view, 'hot-chocolate'), undefined);
	assert.ok(drink(view, 'latte'));
	assert.deepEqual(view.hidden.map((h) => h.drink.id), ['mocha', 'hot-chocolate']);
	assert.throws(() => cleanItem({ drink: 'mocha' }, view), /Mocha is off the menu right now \(no chocolate\)/);
});

test('no ice: no iced option; no large cups: regular only; no decaf: no decaf', () => {
	const view = viewMenu({ ...defaultMenu(), out: ['ice', 'large-cups', 'decaf'] });
	const latte = drink(view, 'latte');
	assert.equal(latte.iced, false);
	assert.deepEqual(latte.sizes.map((s) => s.id), ['regular']);
	assert.ok(!latte.strengths.some((s) => s.id === 'decaf'));
	assert.throws(() => cleanItem({ drink: 'latte', iced: true }, view), /no iced/);
	assert.throws(() => cleanItem({ drink: 'latte', size: 'large' }, view), /large cups/);
	assert.throws(() => cleanItem({ drink: 'latte', strength: 'decaf' }, view), /decaf/);
});

test('with ice: iced latte reads right and drops extra hot', () => {
	const item = cleanItem({ drink: 'latte', iced: true, extraHot: true, size: 'large' }, viewMenu(defaultMenu()));
	assert.equal(item.iced, true);
	assert.equal(item.extraHot, undefined);
	assert.equal(itemTitle(item), 'Large Iced Latte');
});

test('a drink switched off is off the menu', () => {
	const menu = defaultMenu();
	menu.drinks.find((d) => d.id === 'piccolo').on = false;
	assert.equal(drink(viewMenu(menu), 'piccolo'), undefined);
	assert.throws(() => cleanItem({ drink: 'piccolo' }, viewMenu(menu)), /not on the menu/);
});

test('the menu store: custom drinks, rename, stock, reset; every change bumps the version', () => {
	const storage = memory();
	let now = 1000;
	const ms = createMenuStore(storage, () => now);
	const v0 = ms.get().v;
	const dirty = ms.saveDrink({ label: 'Dirty Chai', group: 'other', icon: 'iced', tone: '#C99A63', milk: 'required', sizes: true, iced: true, needs: ['chai', 'bogus'] });
	assert.equal(dirty.id, 'dirty-chai');
	assert.equal(dirty.custom, true);
	assert.deepEqual(dirty.needs, ['chai'], 'unknown needs are dropped');
	assert.ok(ms.get().v > v0);
	now = 500; // clock went backwards: the version still moves on
	const v1 = ms.get().v;
	ms.toggleOut('chai');
	assert.ok(ms.get().v > v1);
	assert.equal(drink(viewMenu(ms.get()), 'dirty-chai'), undefined);
	ms.saveDrink({ ...byId(ms.get().drinks, 'latte'), label: 'Café Latte' });
	assert.equal(byId(ms.get().drinks, 'latte').label, 'Café Latte');
	assert.equal(cleanItem({ drink: 'latte' }, viewMenu(ms.get())).label, 'Café Latte', 'orders carry the label');
	ms.removeDrink('mocha');
	assert.deepEqual(ms.missingDefaults().map((d) => d.id), ['mocha']);
	ms.restoreDefault('mocha');
	assert.equal(ms.get().drinks.findIndex((d) => d.id === 'mocha'), 4, 'back in its place');
	const reloaded = createMenuStore(storage, () => now);
	assert.equal(byId(reloaded.get().drinks, 'dirty-chai').label, 'Dirty Chai', 'survives a reload');
	reloaded.reset();
	assert.equal(byId(reloaded.get().drinks, 'dirty-chai'), undefined);
	assert.deepEqual(reloaded.get().out, []);
});

test('cleanMenu throws out junk from a client', () => {
	const m = cleanMenu({ v: 3, drinks: [{ id: 'x', label: '<b>' + 'a'.repeat(50), icon: 'rocket', tone: 'red', milk: 'yes', needs: 'chai' }, { id: 'BAD ID', label: 'y' }, { id: 'x', label: 'dupe' }], out: ['milk:oat', 'unicorns'] });
	assert.equal(m.drinks.length, 1);
	assert.equal(m.drinks[0].label.length, 24);
	assert.equal(m.drinks[0].icon, 'cup');
	assert.equal(m.drinks[0].milk, false);
	assert.deepEqual(m.drinks[0].needs, []);
	assert.deepEqual(m.out, ['milk:oat']);
	assert.equal(cleanMenu(null).drinks.length, defaultMenu().drinks.length);
});

test('old tickets without a label still read right', () => {
	assert.equal(itemTitle({ drink: 'flat-white', size: 'large' }), 'Large Flat White');
	assert.equal(itemTitle({ drink: 'tea', tea: 'green' }), 'Green Tea');
});

test('an item whose choice ran out is fitted to what the drink offers now (review #7)', async () => {
	const { fitItem } = await import('../public/menu.js');
	const view = viewMenu({ ...defaultMenu(), out: ['large-cups', 'milk:oat', 'ice'] });
	const fitted = fitItem({ drink: 'latte', label: 'Latte', size: 'large', milk: 'oat', iced: true, sugar: 2, note: 'hi' }, drink(view, 'latte'));
	assert.equal(fitted.size, 'regular');
	assert.equal(fitted.milk, 'full');
	assert.equal(fitted.iced, undefined);
	assert.equal(fitted.sugar, 2);
	assert.equal(fitted.note, 'hi');
	assert.doesNotThrow(() => cleanItem(fitted, view));
});

test('the menu stops at 40 drinks instead of saving one that would be dropped (review #9)', () => {
	const ms = createMenuStore(memory());
	let n = 0;
	while (ms.saveDrink({ label: `Drink ${n}` })) n++;
	assert.equal(ms.get().drinks.length, 40);
	assert.equal(ms.full(), true);
	assert.equal(cleanMenu(ms.get()).drinks.length, 40, 'nothing lost on the way to the server');
});
