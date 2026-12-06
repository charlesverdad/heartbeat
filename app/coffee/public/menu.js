// The menu, shared by the order screen, the barista screen and the Worker (which validates orders against it).
// To add a drink, add it here: nothing else needs to change.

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

// icon: cup | glass | small | mug. tone: the drink's colour in the icon.
// milk: 'required' | 'optional' (a splash, default none) | false.
export const DRINKS = [
	{ id: 'flat-white', label: 'Flat White', group: 'coffee', icon: 'cup', tone: '#B98A5E', milk: 'required', sizes: true, strength: true },
	{ id: 'latte', label: 'Latte', group: 'coffee', icon: 'glass', tone: '#C89A6C', milk: 'required', sizes: true, strength: true },
	{ id: 'cappuccino', label: 'Cappuccino', group: 'coffee', icon: 'cup', tone: '#A8774D', milk: 'required', sizes: true, strength: true, foam: true },
	{ id: 'long-black', label: 'Long Black', group: 'coffee', icon: 'cup', tone: '#3B2416', milk: 'optional', sizes: true, strength: true },
	{ id: 'mocha', label: 'Mocha', group: 'coffee', icon: 'cup', tone: '#6E4630', milk: 'required', sizes: true, strength: true },
	{ id: 'piccolo', label: 'Piccolo', group: 'coffee', icon: 'small', tone: '#B07F55', milk: 'required', sizes: false, strength: true },
	{ id: 'macchiato', label: 'Macchiato', group: 'coffee', icon: 'small', tone: '#4A2C1B', milk: 'required', sizes: false, strength: true },
	{ id: 'espresso', label: 'Espresso', group: 'coffee', icon: 'small', tone: '#2A1910', milk: false, sizes: false, strength: true },
	{ id: 'hot-chocolate', label: 'Hot Chocolate', group: 'other', icon: 'mug', tone: '#7A4B33', milk: 'required', sizes: true, strength: false },
	{ id: 'chai-latte', label: 'Chai Latte', group: 'other', icon: 'glass', tone: '#C99A63', milk: 'required', sizes: true, strength: false },
	{ id: 'tea', label: 'Tea', group: 'other', icon: 'mug', tone: '#A0662F', milk: 'optional', sizes: true, strength: false, tea: true },
	{ id: 'babyccino', label: 'Babyccino', group: 'other', icon: 'small', tone: '#F1E6D6', milk: 'required', sizes: false, strength: false },
];

export const GROUPS = [
	{ id: 'coffee', label: 'Coffee' },
	{ id: 'other', label: 'Not coffee' },
];

export const LIMITS = { name: 24, note: 80, items: 8 };

export const byId = (list, id) => list.find((x) => x.id === id);

// One order line, ready to read aloud or print on a card: "Large Oat Flat White".
export function itemTitle(item) {
	const drink = byId(DRINKS, item.drink);
	if (!drink) return item.drink;
	const parts = [];
	if (drink.sizes && item.size === 'large') parts.push('Large');
	if (drink.tea && item.tea) parts.push(byId(TEAS, item.tea)?.label ?? '');
	parts.push(drink.tea ? 'Tea' : drink.label);
	return parts.filter(Boolean).join(' ');
}

// The modifiers a barista has to notice, in the order they make the drink.
export function itemMods(item) {
	const drink = byId(DRINKS, item.drink);
	const mods = [];
	if (!drink) return mods;
	if (item.milk) mods.push({ kind: 'milk', id: item.milk, label: byId(MILKS, item.milk)?.label ?? item.milk });
	if (drink.strength && item.strength && item.strength !== 'regular')
		mods.push({ kind: 'strength', id: item.strength, label: byId(STRENGTHS, item.strength)?.label ?? item.strength });
	if (item.sugar) mods.push({ kind: 'sugar', label: `${item.sugar} sugar${item.sugar > 1 ? 's' : ''}` });
	if (item.extraHot) mods.push({ kind: 'hot', label: 'Extra hot' });
	return mods;
}

// Validate and normalise one item from a client. Returns the clean item or throws a message.
export function cleanItem(raw, unavailable = []) {
	if (!raw || typeof raw !== 'object') throw 'Bad item';
	const drink = byId(DRINKS, raw.drink);
	if (!drink) throw 'Unknown drink';
	if (unavailable.includes(drink.id)) throw `${drink.label} is not available right now`;
	const item = { drink: drink.id };
	if (drink.sizes) item.size = byId(SIZES, raw.size) ? raw.size : 'regular';
	if (drink.milk) {
		const milk = raw.milk ? byId(MILKS, raw.milk) : null;
		if (raw.milk && !milk) throw 'Unknown milk';
		if (milk && unavailable.includes(`milk:${milk.id}`)) throw `${milk.label} milk has run out`;
		if (drink.milk === 'required') item.milk = milk ? milk.id : 'full';
		else if (milk) item.milk = milk.id;
	}
	if (drink.strength) item.strength = byId(STRENGTHS, raw.strength) ? raw.strength : 'regular';
	if (drink.tea) item.tea = byId(TEAS, raw.tea) ? raw.tea : TEAS[0].id;
	const sugar = Number(raw.sugar);
	item.sugar = SUGARS.includes(sugar) ? sugar : 0;
	if (raw.extraHot) item.extraHot = true;
	const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, LIMITS.note) : '';
	if (note) item.note = note;
	return item;
}
