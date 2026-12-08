// The menu, shared by the iPad, the phone and the server (which validates orders against it).
//
// A menu is data the barista edits on the iPad (Menu sheet): { v, drinks: [drink], out: [stock id] }.
// - drinks: the default list below, changed or added to by the barista. Each can be switched off.
// - out: what has run out (oat milk, ice, chocolate...). viewMenu() drops every drink and option that needs it,
//   so "out of oat" removes the Oat chip everywhere and "out of chocolate" hides Mocha and Hot Chocolate.
// The iPad sends its menu to the server with each sync, so phones order from the same list.

export const MILKS = [
	{ id: 'full', label: 'Full cream', short: 'Full' },
	{ id: 'skim', label: 'Skim', short: 'Skim' },
	{ id: 'oat', label: 'Oat', short: 'Oat' },
	{ id: 'soy', label: 'Soy', short: 'Soy' },
	{ id: 'almond', label: 'Almond', short: 'Almond' },
	{ id: 'lactose-free', label: 'Lactose free', short: 'LF' },
];

export const SIZES = [
	{ id: 'regular', label: 'Regular' },
	{ id: 'large', label: 'Large' },
];

export const STRENGTHS = [
	{ id: 'regular', label: 'Regular' },
	{ id: 'strong', label: 'Extra shot' },
	{ id: 'weak', label: 'Half strength' },
	{ id: 'decaf', label: 'Decaf' },
];

export const TEAS = [
	{ id: 'english-breakfast', label: 'English Breakfast' },
	{ id: 'green', label: 'Green' },
	{ id: 'peppermint', label: 'Peppermint' },
	{ id: 'earl-grey', label: 'Earl Grey' },
];

export const SUGARS = [0, 1, 2, 3];

// Things that run out. A drink's `needs` can name chocolate or chai; milk, tea, ice, decaf and large cups
// take away an option instead (and the whole drink only when no milk or tea is left at all).
export const STOCK = [
	...MILKS.map((m) => ({ id: `milk:${m.id}`, label: `${m.label} milk`, short: m.label, group: 'milk', milk: m.id })),
	{ id: 'ice', label: 'Ice', short: 'Ice', group: 'extras' },
	{ id: 'decaf', label: 'Decaf beans', short: 'Decaf', group: 'extras' },
	{ id: 'chocolate', label: 'Chocolate', short: 'Chocolate', group: 'extras' },
	{ id: 'chai', label: 'Chai', short: 'Chai', group: 'extras' },
	{ id: 'matcha', label: 'Matcha', short: 'Matcha', group: 'extras' },
	{ id: 'cold-brew', label: 'Cold brew', short: 'Cold brew', group: 'extras' },
	{ id: 'large-cups', label: 'Large cups', short: 'Large cups', group: 'extras' },
	...TEAS.map((t) => ({ id: `tea:${t.id}`, label: `${t.label} tea`, short: t.label, group: 'tea', tea: t.id })),
];
export const STOCK_GROUPS = [
	{ id: 'milk', label: 'Milk' },
	{ id: 'extras', label: 'Extras' },
	{ id: 'tea', label: 'Tea' },
];
export const NEEDABLE = ['chocolate', 'chai', 'matcha', 'cold-brew'];

export const ICONS = ['cup', 'glass', 'small', 'mug', 'iced'];
export const TONES = ['#B98A5E', '#C89A6C', '#A8774D', '#6E4630', '#3B2416', '#2A1910', '#7A4B33', '#C99A63', '#A0662F', '#F1E6D6', '#8DA35B', '#D98C8C'];

export const GROUPS = [
	{ id: 'coffee', label: 'Coffee' },
	{ id: 'other', label: 'Not coffee' },
];

// icon: cup | glass | small | mug | iced. tone: the drink's colour in the icon.
// milk: 'required' | 'optional' (a splash, default none) | false. iced: can be ordered iced. cold: only ever served cold
// (no Hot / Extra hot / Iced choice). needs: stock ids. on: false = on the list but off the menu until switched on.
export const DRINKS = [
	{ id: 'flat-white', label: 'Flat White', group: 'coffee', icon: 'cup', tone: '#B98A5E', milk: 'required', sizes: true, strength: true },
	{ id: 'latte', label: 'Latte', group: 'coffee', icon: 'glass', tone: '#C89A6C', milk: 'required', sizes: true, strength: true, iced: true },
	{ id: 'cappuccino', label: 'Cappuccino', group: 'coffee', icon: 'cup', tone: '#A8774D', milk: 'required', sizes: true, strength: true },
	{ id: 'long-black', label: 'Long Black', group: 'coffee', icon: 'cup', tone: '#3B2416', milk: false, sizes: true, strength: true, iced: true },
	{ id: 'mocha', label: 'Mocha', group: 'coffee', icon: 'cup', tone: '#6E4630', milk: 'required', sizes: true, strength: true, iced: true, needs: ['chocolate'] },
	{ id: 'piccolo', label: 'Piccolo', group: 'coffee', icon: 'small', tone: '#B07F55', milk: 'required', sizes: false, strength: true },
	{ id: 'cold-brew', label: 'Cold Brew', group: 'coffee', icon: 'iced', tone: '#3B2416', milk: 'optional', sizes: true, strength: false, cold: true, needs: ['cold-brew'] },
	{ id: 'macchiato', label: 'Macchiato', group: 'coffee', icon: 'small', tone: '#4A2C1B', milk: 'required', sizes: false, strength: true, on: false },
	{ id: 'espresso', label: 'Espresso', group: 'coffee', icon: 'small', tone: '#2A1910', milk: false, sizes: false, strength: true },
	{ id: 'hot-chocolate', label: 'Hot Chocolate', group: 'other', icon: 'mug', tone: '#7A4B33', milk: 'required', sizes: true, strength: false, iced: true, needs: ['chocolate'] },
	{ id: 'matcha', label: 'Matcha Latte', group: 'other', icon: 'glass', tone: '#8DA35B', milk: 'required', sizes: true, strength: false, iced: true, needs: ['matcha'] },
	{ id: 'chai-latte', label: 'Chai Latte', group: 'other', icon: 'glass', tone: '#C99A63', milk: 'required', sizes: true, strength: false, iced: true, needs: ['chai'] },
	{ id: 'tea', label: 'Tea', group: 'other', icon: 'mug', tone: '#A0662F', milk: 'optional', sizes: true, strength: false, tea: true },
	{ id: 'babyccino', label: 'Babyccino', group: 'other', icon: 'small', tone: '#F1E6D6', milk: 'required', sizes: false, strength: false, on: false },
].map((d) => ({ iced: false, cold: false, tea: false, needs: [], on: true, ...d }));
// Built-in drinks added after a menu was first saved: they join existing menus once (see menustore.js).
export const ADDED_LATER = ['cold-brew', 'matcha'];
// Built-in drinks switched off by default after menus already existed: switched off once in existing menus too.
export const OFF_LATER = ['macchiato', 'babyccino'];

// A coffee cart's id is its name as a web address, fixed for good so printed QR posters keep working:
// "Gold Coast" -> coffee.heartbeatchurch.com.au/gold-coast. First come, first served (functions/api).
export const CART_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const RESERVED_CARTS = new Set(['api', 'order', 'index', 'sw', 'icons', 'fonts', 'vendor', 'manifest', 'barista', 'admin', 'app', 'new']);
export const slugOf = (name) =>
	String(name ?? '')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 32)
		.replace(/-+$/g, '');

export const LIMITS = { name: 24, note: 80, items: 8, drinks: 40, drinkName: 24, location: 32 };

export const byId = (list, id) => list?.find((x) => x.id === id);

export const defaultMenu = () => ({ v: 0, drinks: DRINKS.map((d) => ({ ...d, needs: [...d.needs] })), out: [], known: DRINKS.map((d) => d.id) });

// ---------- Validating a menu (the server gets it from the iPad; the iPad reads it from storage) ----------
const ID_RE = /^[a-z0-9-]{1,32}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const text = (s, max) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');

export function cleanDrink(raw) {
	if (!raw || typeof raw !== 'object' || !ID_RE.test(raw.id)) return null;
	const label = text(raw.label, LIMITS.drinkName);
	if (!label) return null;
	return {
		id: raw.id,
		label,
		group: byId(GROUPS, raw.group) ? raw.group : 'coffee',
		icon: ICONS.includes(raw.icon) ? raw.icon : 'cup',
		tone: HEX_RE.test(raw.tone) ? raw.tone : TONES[0],
		milk: raw.milk === 'required' || raw.milk === 'optional' ? raw.milk : false,
		sizes: !!raw.sizes,
		strength: !!raw.strength,
		tea: !!raw.tea,
		iced: !!raw.iced && !raw.cold,
		cold: !!raw.cold,
		needs: Array.isArray(raw.needs) ? [...new Set(raw.needs.filter((n) => NEEDABLE.includes(n)))] : [],
		on: raw.on !== false,
		...(raw.custom ? { custom: true } : {}),
	};
}

export function cleanMenu(raw) {
	if (!raw || typeof raw !== 'object' || !Array.isArray(raw.drinks)) return defaultMenu();
	const seen = new Set();
	const drinks = [];
	for (const d of raw.drinks.slice(0, LIMITS.drinks)) {
		const c = cleanDrink(d);
		if (c && !seen.has(c.id)) {
			seen.add(c.id);
			drinks.push(c);
		}
	}
	const out = Array.isArray(raw.out) ? [...new Set(raw.out.filter((id) => byId(STOCK, id)))] : [];
	// The built-in drinks this menu has already been offered (so ones added later can join it once).
	const known = Array.isArray(raw.known) ? [...new Set(raw.known.filter((id) => byId(DRINKS, id)))] : null;
	return { v: Number.isSafeInteger(raw.v) && raw.v > 0 ? raw.v : 0, drinks, out, ...(known ? { known } : {}) };
}

// ---------- What can be ordered right now ----------
// Each drink in the view carries the choices it offers: milks, sizes, strengths, teas, iced.
export function viewMenu(menu) {
	const out = new Set(menu.out);
	const has = (id) => !out.has(id);
	const milks = MILKS.filter((m) => has(`milk:${m.id}`));
	const teas = TEAS.filter((t) => has(`tea:${t.id}`));
	const drinks = [];
	const hidden = []; // switched on, but something it needs has run out: { drink, why: [label] }
	for (const d of menu.drinks) {
		if (!d.on) continue;
		const missing = d.needs.filter((n) => !has(n)).map((n) => byId(STOCK, n).label.toLowerCase());
		if (d.milk === 'required' && !milks.length) missing.push('milk');
		if (d.tea && !teas.length) missing.push('tea');
		if (missing.length) {
			hidden.push({ drink: d, why: missing });
			continue;
		}
		drinks.push({
			...d,
			milks: d.milk ? milks : [],
			sizes: d.sizes ? SIZES.filter((s) => s.id !== 'large' || has('large-cups')) : [],
			strengths: d.strength ? STRENGTHS.filter((s) => s.id !== 'decaf' || has('decaf')) : [],
			teas: d.tea ? teas : [],
			iced: d.iced && has('ice'),
		});
	}
	return { drinks, hidden, out };
}

// ---------- One order line ----------
// Items carry their drink's label, so a ticket still reads right after the drink is renamed or deleted.
const labelOf = (item) => item.label ?? byId(DRINKS, item.drink)?.label ?? item.drink;

// Ready to read aloud or print on a card: "Large Iced Latte" (milk and the rest are chips, itemMods).
export function itemTitle(item) {
	const parts = [];
	if (item.size === 'large') parts.push('Large');
	if (item.iced) parts.push('Iced');
	if (item.tea) parts.push(byId(TEAS, item.tea)?.label ?? '');
	parts.push(labelOf(item));
	return parts.filter(Boolean).join(' ');
}

// The modifiers a barista has to notice, in the order they make the drink.
export function itemMods(item) {
	const mods = [];
	if (item.milk) mods.push({ kind: 'milk', id: item.milk, label: byId(MILKS, item.milk)?.label ?? item.milk });
	if (item.strength && item.strength !== 'regular') mods.push({ kind: 'strength', id: item.strength, label: byId(STRENGTHS, item.strength)?.label ?? item.strength });
	if (item.sugar) mods.push({ kind: 'sugar', label: `${item.sugar} sugar${item.sugar > 1 ? 's' : ''}` });
	if (item.extraHot) mods.push({ kind: 'hot', label: 'Extra hot' });
	return mods;
}

// A new item for a drink in the view, with its default choices.
export function defaults(drink) {
	const item = { drink: drink.id, label: drink.label, sugar: 0 };
	if (drink.sizes.length) item.size = drink.sizes[0].id;
	if (drink.milk === 'required') item.milk = drink.milks[0].id;
	if (drink.strengths.length) item.strength = 'regular';
	if (drink.teas.length) item.tea = drink.teas[0].id;
	return item;
}

// An item made to fit what a drink offers now: choices that ran out fall back to the drink's defaults.
export function fitItem(item, drink) {
	const ok = { ...defaults(drink) };
	if (item.size && byId(drink.sizes, item.size)) ok.size = item.size;
	if (item.milk && byId(drink.milks, item.milk)) ok.milk = item.milk;
	if (item.strength && byId(drink.strengths, item.strength)) ok.strength = item.strength;
	if (item.tea && byId(drink.teas, item.tea)) ok.tea = item.tea;
	if (item.iced && drink.iced) ok.iced = true;
	for (const k of ['sugar', 'extraHot', 'note']) if (item[k] !== undefined) ok[k] = item[k];
	if (ok.iced) delete ok.extraHot;
	return ok;
}

// Validate and normalise one item from a client against a menu view. Returns the clean item or throws a message.
export function cleanItem(raw, view) {
	if (!raw || typeof raw !== 'object') throw 'Bad item';
	const drink = byId(view.drinks, raw.drink);
	if (!drink) {
		const off = view.hidden.find((h) => h.drink.id === raw.drink);
		throw off ? `Sorry, ${off.drink.label} is off the menu right now (no ${off.why.join(' or ')})` : 'That drink is not on the menu right now';
	}
	const item = { drink: drink.id, label: drink.label };
	if (drink.sizes.length) {
		if (raw.size && !byId(drink.sizes, raw.size)) throw 'Sorry, large cups have run out';
		item.size = raw.size ?? drink.sizes[0].id;
	}
	if (drink.milk) {
		const milk = raw.milk ? byId(drink.milks, raw.milk) : null;
		if (raw.milk && !milk) throw `Sorry, ${byId(MILKS, raw.milk)?.label ?? 'that'} milk has run out`;
		if (drink.milk === 'required') item.milk = milk ? milk.id : drink.milks[0].id;
		else if (milk) item.milk = milk.id;
	}
	if (drink.strengths.length) {
		if (raw.strength && !byId(drink.strengths, raw.strength)) throw 'Sorry, decaf has run out';
		item.strength = raw.strength ?? 'regular';
	}
	if (drink.teas.length) {
		if (raw.tea && !byId(drink.teas, raw.tea)) throw 'Sorry, that tea has run out';
		item.tea = raw.tea ?? drink.teas[0].id;
	}
	if (raw.iced) {
		if (!drink.iced) throw 'Sorry, no iced drinks right now';
		item.iced = true;
	}
	const sugar = Number(raw.sugar);
	item.sugar = SUGARS.includes(sugar) ? sugar : 0;
	if (raw.extraHot && !item.iced && !drink.cold) item.extraHot = true;
	const note = text(raw.note, LIMITS.note);
	if (note) item.note = note;
	return item;
}

// The drawing for an item: its drink in the menu, else the built-in drink, else a plain cup.
export function drinkFor(menu, id) {
	return byId(menu?.drinks, id) ?? byId(DRINKS, id) ?? { id, label: id, icon: 'cup', tone: TONES[0], milk: false };
}
