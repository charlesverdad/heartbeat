// This iPad's menu: the drinks, which are switched on, and what has run out. Saved in localStorage; every change
// bumps v, and sync.js sends the menu to the server whenever v moves, so phones see the same menu.

import { cleanMenu, cleanDrink, defaultMenu, DRINKS, LIMITS, ADDED_LATER, OFF_LATER, byId } from './menu.js';

const KEY = 'hbcoffee.menu.v1';

export function createMenuStore(storage, now = () => Date.now()) {
	let menu;
	try {
		const raw = JSON.parse(storage.getItem(KEY) ?? 'null');
		menu = raw ? cleanMenu(raw) : defaultMenu();
	} catch {
		menu = defaultMenu();
	}
	const caught = catchUp(menu);
	if (caught !== menu) storage.setItem(KEY, JSON.stringify((menu = { ...caught, v: Math.max(now(), caught.v) })));
	const listeners = new Set();
	function save() {
		menu = { ...menu, v: Math.max(now(), menu.v + 1) };
		storage.setItem(KEY, JSON.stringify(menu));
		for (const fn of listeners) fn(menu);
	}

	return {
		get: () => menu,
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		// Ran out / back in stock.
		toggleOut(stockId) {
			const out = new Set(menu.out);
			if (out.has(stockId)) out.delete(stockId);
			else out.add(stockId);
			menu = { ...menu, out: [...out] };
			save();
		},
		toggleOn(id) {
			menu = { ...menu, drinks: menu.drinks.map((d) => (d.id === id ? { ...d, on: !d.on } : d)) };
			save();
		},
		// Add or change a drink. Returns the saved drink, or null if it wasn't valid.
		saveDrink(raw) {
			const isNew = !raw.id;
			if (isNew && menu.drinks.length >= LIMITS.drinks) return null;
			const id = raw.id || newDrinkId(raw.label, menu.drinks);
			const drink = cleanDrink({ ...raw, id, custom: isNew || byId(menu.drinks, id)?.custom });
			if (!drink) return null;
			menu = { ...menu, drinks: isNew ? [...menu.drinks, drink] : menu.drinks.map((d) => (d.id === id ? drink : d)) };
			save();
			return drink;
		},
		removeDrink(id) {
			menu = { ...menu, drinks: menu.drinks.filter((d) => d.id !== id) };
			save();
		},
		// A built-in drink back to how it came.
		resetDrink(id) {
			const original = byId(DRINKS, id);
			if (!original) return;
			menu = { ...menu, drinks: menu.drinks.map((d) => (d.id === id ? { ...original, needs: [...original.needs] } : d)) };
			save();
		},
		// Built-in drinks that were deleted, so they can be put back.
		full: () => menu.drinks.length >= LIMITS.drinks,
		missingDefaults: () => DRINKS.filter((d) => !byId(menu.drinks, d.id)),
		restoreDefault(id) {
			const original = byId(DRINKS, id);
			if (!original || byId(menu.drinks, id) || menu.drinks.length >= LIMITS.drinks) return;
			const order = DRINKS.map((d) => d.id);
			const drinks = [...menu.drinks, { ...original, needs: [...original.needs] }];
			drinks.sort((a, b) => (order.indexOf(a.id) + 1 || 999) - (order.indexOf(b.id) + 1 || 999));
			menu = { ...menu, drinks };
			save();
		},
		move(id, by) {
			const drinks = [...menu.drinks];
			const i = drinks.findIndex((d) => d.id === id);
			const j = i + by;
			if (i < 0 || j < 0 || j >= drinks.length) return;
			[drinks[i], drinks[j]] = [drinks[j], drinks[i]];
			menu = { ...menu, drinks };
			save();
		},
		reset() {
			menu = { ...defaultMenu(), v: menu.v };
			save();
		},
		// Undo, or a cart's menu from the server when it moves to this iPad.
		replace(next) {
			const clean = catchUp(cleanMenu(next));
			menu = { ...clean, v: Math.max(menu.v, clean.v) };
			save();
		},
	};
}

// New built-in drinks join a menu saved before they existed (once: a barista who then deletes one keeps it deleted),
// and drinks that became off-by-default are switched off once. A menu without `known` predates both.
export function catchUp(menu) {
	const known = new Set(menu.known ?? DRINKS.map((d) => d.id).filter((id) => !ADDED_LATER.includes(id)));
	const fresh = DRINKS.filter((d) => !known.has(d.id) && !byId(menu.drinks, d.id));
	let drinks = menu.drinks;
	if (!menu.known) drinks = drinks.map((d) => (OFF_LATER.includes(d.id) ? { ...d, on: false } : d));
	// Each new drink goes in after the built-in drink it follows, leaving the barista's own order alone.
	for (const d of fresh) {
		if (drinks.length >= LIMITS.drinks) break;
		const before = DRINKS.slice(0, DRINKS.indexOf(d)).map((x) => x.id);
		let at = 0;
		drinks.forEach((x, i) => before.includes(x.id) && (at = i + 1));
		drinks = [...drinks.slice(0, at), { ...d, needs: [...d.needs] }, ...drinks.slice(at)];
	}
	const all = DRINKS.map((d) => d.id);
	if (drinks === menu.drinks && menu.known && all.every((id) => menu.known.includes(id))) return menu;
	return { ...menu, drinks, known: all, v: menu.v + 1 };
}

function newDrinkId(label, drinks) {
	const base = String(label ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'drink';
	let id = base;
	for (let n = 2; byId(drinks, id); n++) id = `${base}-${n}`;
	return id;
}
