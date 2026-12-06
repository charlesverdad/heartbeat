// Phone orders for the iPad. While the barista has phone orders on, the iPad syncs every few seconds:
// it pulls new phone orders into the local order book (store.js) and pushes each phone order's status
// back, so the customer's phone can show "brewing" and "ready". iPad-typed orders never leave the iPad.
// No DOM here; station.js wires it up, and the tests drive it with a fake fetch and storage.

const KEYS = { pin: 'hbcoffee.station.pin', on: 'hbcoffee.station.phone', cursor: 'hbcoffee.station.cursor', sent: 'hbcoffee.station.sent' };
const EVERY_MS = 3000;
const RETRY_MS = 15000; // while phone orders are off but statuses are still owed to phones
const BATCH = 100; // the server's MAX_UPDATES
const FORGET_MS = 2 * 86400000;

// What the phone should see for a local order.
export function statusOf(order) {
	if (order.doneAt) return 'ready';
	return order.items.some((it) => it.done) ? 'making' : 'new';
}

export function createSync({ store, storage, fetch: fetchFn = globalThis.fetch, now = () => Date.now(), onNew = () => {}, onState = () => {} }) {
	const read = (k, d) => {
		try {
			return JSON.parse(storage.getItem(k)) ?? d;
		} catch {
			return d;
		}
	};
	const write = (k, v) => storage.setItem(k, JSON.stringify(v));
	let pin = read(KEYS.pin, '');
	let on = read(KEYS.on, false) && !!pin;
	let cursor = read(KEYS.cursor, 0);
	let sent = read(KEYS.sent, {}); // id -> [status the server has, when]
	let timer = null;
	let inflight = null; // the sync on the wire, if any: never two at once
	let state = { on, online: null, error: null };

	const setState = (patch) => {
		state = { ...state, ...patch };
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
	const owed = () => !!pin && pending().length > 0;

	async function request(path, body) {
		const res = await fetchFn(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-station-pin': pin }, body: JSON.stringify(body) });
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
		const updates = pending().slice(0, BATCH); // only what is sent gets marked as delivered
		try {
			const data = await request('/api/station/sync', { open, after: cursor, updates });
			const t = now();
			for (const u of updates) sent[u.id] = [u.status, t];
			const fresh = [];
			for (const o of data.orders) {
				if (o.status === 'cancelled' || store.has(o.id) || sent[o.id]) continue;
				const { order, duplicate } = store.add({ id: o.id, name: o.name, items: o.items, source: 'phone', createdAt: o.createdAt });
				if (!duplicate) fresh.push(order);
				sent[o.id] = [o.status === 'making' ? 'making' : 'new', t];
			}
			for (const [id, [, at]] of Object.entries(sent)) if (t - at > FORGET_MS && !store.has(id)) delete sent[id];
			cursor = data.cursor;
			write(KEYS.cursor, cursor);
			write(KEYS.sent, sent);
			setState({ online: true, error: null });
			if (fresh.length) onNew(fresh);
		} catch (err) {
			if (err.status === 401) {
				stop();
				pin = '';
				storage.setItem(KEYS.pin, '""');
				setState({ on: false, online: false, error: 'The barista PIN was changed. Turn phone orders on again and enter the new PIN.' });
			} else setState({ online: false, error: err.status === 429 ? err.message : null });
		}
	}

	// Runs while phone orders are on, and also while they're off but phones are still owed a status
	// (the barista switched off and is finishing the last drinks, or deleted one): those keep retrying.
	function loop() {
		clearTimeout(timer);
		if (!pin || (!on && !owed())) return;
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

	return {
		get state() {
			return state;
		},
		hasPin: () => !!pin,
		async checkPin(candidate) {
			const res = await fetchFn('/api/station/check', { method: 'POST', headers: { 'x-station-pin': candidate } });
			if (res.ok) return true;
			let data = null;
			try {
				data = await res.json();
			} catch {}
			const err = new Error(data?.error ?? 'Wrong PIN');
			err.status = res.status;
			throw err;
		},
		start(newPin) {
			if (newPin) {
				pin = newPin;
				write(KEYS.pin, pin);
			}
			if (!pin) return false;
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
		// Status changes made on the iPad go out at once instead of on the next tick, phone orders on or off.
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
