// Phone orders for the iPad. The iPad becomes a coffee cart (a "station") once: the barista names it and picks a
// PIN, and the server hands this iPad a secret token; the cart is this iPad's from then on (see functions/api).
// While phone orders are on, the iPad syncs every few seconds: it pulls new phone orders into the local order
// book (store.js), pushes each phone order's status back so the customer's phone can show "brewing" and "ready",
// and sends the menu whenever the barista changes it. iPad-typed orders never leave the iPad.
// No DOM here; station.js wires it up, and the tests drive it with a fake fetch and storage.

const KEYS = { station: 'hbcoffee.station.v2', on: 'hbcoffee.station.phone', cursor: 'hbcoffee.station.cursor', sent: 'hbcoffee.station.sent', menuSent: 'hbcoffee.station.menu-sent' };
const OLD_PIN = 'hbcoffee.station.pin'; // v3 kept one PIN for the whole app
const EVERY_MS = 3000;
const RETRY_MS = 15000; // while phone orders are off but statuses are still owed to phones
const BATCH = 100; // the server's MAX_UPDATES
const FORGET_MS = 2 * 86400000;

// What the phone should see for a local order.
export function statusOf(order) {
	if (order.doneAt) return 'ready';
	return order.items.some((it) => it.done) ? 'making' : 'new';
}

export function createSync({ store, storage, getMenu = () => null, fetch: fetchFn = globalThis.fetch, now = () => Date.now(), onNew = () => {}, onState = () => {} }) {
	const read = (k, d) => {
		try {
			return JSON.parse(storage.getItem(k)) ?? d;
		} catch {
			return d;
		}
	};
	const write = (k, v) => storage.setItem(k, JSON.stringify(v));
	storage.removeItem?.(OLD_PIN);
	let station = read(KEYS.station, null); // { id, name, token }
	let on = read(KEYS.on, false) && !!station;
	let cursor = read(KEYS.cursor, 0);
	let sent = read(KEYS.sent, {}); // id -> [status the server has, when]
	let menuSent = read(KEYS.menuSent, -1); // the menu version the server has
	let timer = null;
	let inflight = null; // the sync on the wire, if any: never two at once
	let state = { on, online: null, error: null, station: publicStation() };

	function publicStation() {
		return station ? { id: station.id, name: station.name } : null;
	}
	const setState = (patch) => {
		state = { ...state, ...patch, station: publicStation() };
		onState(state);
	};

	function pending() {
		const updates = [];
		const phone = store.all().filter((o) => o.source === 'phone');
		const present = new Set(phone.map((o) => o.id));
		for (const o of phone) {
			const s = statusOf(o);
			if (sent[o.id]?.[0] !== s) updates.push({ id: o.id, status: s });
		}
		// Deleted on the iPad: tell the phone it was cancelled.
		for (const [id, [s]] of Object.entries(sent)) if (!present.has(id) && s !== 'cancelled') updates.push({ id, status: 'cancelled' });
		return updates;
	}
	const menuOwed = () => {
		const m = getMenu();
		return !!m && m.v !== menuSent;
	};
	const owed = () => !!station && (pending().length > 0 || (on && menuOwed()));

	async function call(path, body, auth = true) {
		const headers = { 'content-type': 'application/json' };
		if (auth) headers.authorization = `Bearer ${station?.token ?? ''}`;
		const res = await fetchFn(path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
		let data = null;
		try {
			data = await res.json();
		} catch {}
		if (!res.ok) {
			const err = new Error(data?.error ?? `Request failed (${res.status})`);
			err.status = res.status;
			throw err;
		}
		return data;
	}

	// The cart is no longer this iPad's (moved to another iPad, or removed): forget it, keep the order book.
	function lose(message) {
		stop();
		station = null;
		storage.setItem(KEYS.station, 'null');
		setState({ on: false, online: false, error: message });
	}

	// Wait for any sync on the wire, then run one. Waiting (not skipping) matters: "close" must reach the server.
	async function tick(opts) {
		while (inflight) await inflight.catch(() => {});
		inflight = once(opts);
		try {
			await inflight;
		} finally {
			inflight = null;
		}
	}

	async function once({ open = on } = {}) {
		if (!station) return;
		const updates = pending().slice(0, BATCH); // only what is sent gets marked as delivered
		const menu = getMenu();
		const sendMenu = !!menu && menu.v !== menuSent;
		try {
			const data = await call('/api/station/sync', { open, after: cursor, updates, ...(sendMenu ? { menu } : {}) });
			const t = now();
			for (const u of updates) sent[u.id] = [u.status, t];
			if (sendMenu) menuSent = menu.v;
			const fresh = [];
			for (const o of data.orders) {
				if (o.status === 'cancelled' || store.has(o.id) || sent[o.id]) continue;
				const { order, duplicate } = store.add({ id: o.id, name: o.name, items: o.items, source: 'phone', createdAt: o.createdAt });
				if (!duplicate) fresh.push(order);
				sent[o.id] = [o.status === 'making' ? 'making' : 'new', t];
			}
			for (const [id, [, at]] of Object.entries(sent)) if (t - at > FORGET_MS && !store.has(id)) delete sent[id];
			cursor = data.cursor;
			if ((data.name && data.name !== station.name) || (data.id && data.id !== station.id)) {
				station = { ...station, name: data.name ?? station.name, id: data.id ?? station.id };
				write(KEYS.station, station);
			}
			write(KEYS.cursor, cursor);
			write(KEYS.sent, sent);
			write(KEYS.menuSent, menuSent);
			setState({ online: true, error: null });
			if (fresh.length) onNew(fresh);
		} catch (err) {
			if (err.status === 401) lose('This iPad is no longer the barista for this coffee cart. It may have moved to another iPad.');
			else setState({ online: false, error: err.status === 429 || err.status === 400 ? err.message : null });
		}
	}

	// Runs while phone orders are on, and also while they're off but phones are still owed a status
	// (the barista switched off and is finishing the last drinks, or deleted one): those keep retrying.
	function loop() {
		clearTimeout(timer);
		if (!station || (!on && !owed())) return;
		tick({ open: on }).finally(() => {
			if (on) timer = setTimeout(loop, EVERY_MS);
			else if (owed()) timer = setTimeout(loop, state.online === false ? RETRY_MS : 0);
		});
	}
	function stop() {
		on = false;
		write(KEYS.on, false);
		clearTimeout(timer);
	}
	// A new cart on this iPad starts afresh: its own cursor, nothing sent, the menu not yet on the server.
	function adopt(next, pin) {
		// The PIN is kept on this iPad too, so the barista can look it up in the cart's settings if they forget it.
		station = { id: next.id, name: next.name, token: next.token, pin };
		cursor = 0;
		// Phone orders already on this iPad are from before this hand-over: another iPad may have finished them
		// since. Treat their status as known, so only changes from now on are sent.
		sent = {};
		const t = now();
		for (const o of store.all()) if (o.source === 'phone') sent[o.id] = [statusOf(o), t];
		menuSent = -1;
		write(KEYS.station, station);
		write(KEYS.cursor, 0);
		write(KEYS.sent, sent);
		write(KEYS.menuSent, -1);
		setState({ error: null });
	}

	return {
		get state() {
			return state;
		},
		hasStation: () => !!station,
		station: publicStation,
		// Set this iPad up as a new coffee cart.
		// The church's setup code: checked before choosing a PIN, and sent again with create.
		checkCode: (code) => call('/api/stations/code', { code }, false),
		async create(name, pin, code) {
			adopt(await call('/api/stations', { name, pin, code }, false), pin);
			return publicStation();
		},
		// Move an existing cart to this iPad (needs its PIN). Returns the cart's menu on the server, if it has one.
		async claim(id, pin) {
			const data = await call('/api/stations/claim', { id, pin }, false);
			adopt(data, pin);
			return { station: publicStation(), menu: data.menu };
		},
		async rename(name) {
			const data = await call('/api/station/update', { name });
			station = { ...station, name: data.name };
			write(KEYS.station, station);
			setState({});
		},
		pin: () => station?.pin ?? null,
		// Lost the PIN: the church's setup code moves the cart here with a new PIN.
		async recover(id, code, pin) {
			const data = await call('/api/stations/claim', { id, code, pin }, false);
			adopt(data, pin);
			return { station: publicStation(), menu: data.menu };
		},
		async changePin(current, next) {
			await call('/api/station/update', { pin: { current, next } });
			station = { ...station, pin: next };
			write(KEYS.station, station);
		},
		async remove(pin) {
			await call('/api/station/remove', { pin });
			lose(null);
		},
		start() {
			if (!station) return false;
			on = true;
			write(KEYS.on, true);
			setState({ on: true, error: null });
			loop();
			return true;
		},
		// Turn phone orders off: one last sync tells the server to close (and sends pending statuses).
		async stop() {
			stop();
			setState({ on: false });
			await tick({ open: false }).catch(() => {});
			loop(); // keep delivering statuses still owed
		},
		// Changes made on the iPad (ticks, menu) go out at once instead of on the next tick.
		nudge() {
			if (owed()) loop();
		},
		// One sync now if anything is owed (tests; the loop does this by itself).
		flush: () => (owed() ? tick({ open: on }) : Promise.resolve()),
		resume() {
			loop();
		},
	};
}
