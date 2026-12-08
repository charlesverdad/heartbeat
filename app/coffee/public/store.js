// The order book: what the paper notebook used to hold. Everything lives in this browser's localStorage,
// so it belongs to one iPad. No DOM code here, so the tests can run it under Node with a fake storage.
//
// order: { id, day: 'YYYY-MM-DD' (Sydney), number, name, items: [{ ...item, done: bool }], createdAt, doneAt, source: 'ipad' | 'phone' }
// Phone orders keep the server's id, which is how status changes find their way back to the phone (sync.js).

const KEY = 'hbcoffee.orders.v1';
const KEEP_DAYS = 180;
const TZ = 'Australia/Sydney';

export const dayOf = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ms));
export const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export function createStore(storage, now = () => Date.now()) {
	let orders = [];
	const listeners = new Set();

	function load() {
		try {
			const raw = JSON.parse(storage.getItem(KEY) ?? '[]');
			orders = Array.isArray(raw) ? raw : [];
		} catch {
			orders = [];
		}
		const cutoff = dayOf(now() - KEEP_DAYS * 86400000);
		const before = orders.length;
		orders = orders.filter((o) => o.day >= cutoff);
		if (orders.length !== before) save();
	}
	function save() {
		storage.setItem(KEY, JSON.stringify(orders));
		for (const fn of listeners) fn();
	}
	load();

	const today = () => dayOf(now());
	const find = (id) => orders.find((o) => o.id === id);

	return {
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		// Another tab (or the same app in Safari) changed storage: pick it up.
		reload() {
			load();
			for (const fn of listeners) fn();
		},
		today,
		all: () => orders,
		todays: () => orders.filter((o) => o.day === today()),
		has: (id) => !!find(id),

		add({ id, name, items, source = 'ipad', createdAt }) {
			if (id && find(id)) return { order: find(id), duplicate: true };
			const at = Number.isFinite(createdAt) ? Math.min(createdAt, now()) : now();
			const day = dayOf(at);
			const number = orders.filter((o) => o.day === day).reduce((n, o) => Math.max(n, o.number), 0) + 1;
			const order = { id: id ?? newId(), day, number, name, items: items.map((it) => ({ ...it, done: false })), createdAt: at, doneAt: null, source };
			orders.push(order);
			save();
			return { order, duplicate: false };
		},

		// Tick one drink. The order is done when every drink is.
		toggleItem(id, index) {
			const o = find(id);
			if (!o || !o.items[index]) return;
			o.items[index].done = !o.items[index].done;
			o.doneAt = o.items.every((it) => it.done) ? now() : null;
			save();
		},
		toggleOrder(id) {
			const o = find(id);
			if (!o) return;
			const done = !o.doneAt;
			for (const it of o.items) it.done = done;
			o.doneAt = done ? now() : null;
			save();
		},
		remove(id) {
			const i = orders.findIndex((o) => o.id === id);
			if (i < 0) return null;
			const [o] = orders.splice(i, 1);
			save();
			return o;
		},
		restore(order) {
			if (find(order.id)) return;
			orders.push(order);
			orders.sort((a, b) => a.createdAt - b.createdAt);
			save();
		},

		// [{ day, orders, drinks }] newest first.
		days() {
			const by = new Map();
			for (const o of orders) {
				const d = by.get(o.day) ?? { day: o.day, orders: [], drinks: 0 };
				d.orders.push(o);
				d.drinks += o.items.length;
				by.set(o.day, d);
			}
			return [...by.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
		},
	};
}

export function toCSV(orders, title) {
	const cell = (v) => {
		const s = String(v ?? '');
		return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
	};
	const rows = [['Date', 'Number', 'Time', 'Name', 'Drink', 'Details', 'Note', 'Done', 'From']];
	for (const o of orders) {
		const time = new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(o.createdAt));
		for (const it of o.items) rows.push([o.day, o.number, time, o.name, title(it).title, title(it).mods, it.note ?? '', it.done ? 'yes' : 'no', o.source === 'phone' ? 'phone' : 'iPad']);
	}
	return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}
