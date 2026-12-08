import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../public/store.js';
import { createSync, statusOf } from '../public/sync.js';

const memory = () => {
	const m = new Map();
	return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

// A fake server: hands out queued orders once, records every update it is sent.
function fakeServer() {
	const s = { queue: [], updates: [], menus: [], calls: 0, seq: 0, status: 200 };
	s.fetch = async (path, init) => {
		s.calls++;
		const body = init.body ? JSON.parse(init.body) : {};
		if (path === '/api/stations') return { ok: true, status: 201, json: async () => ({ id: 'abc234', name: body.name, token: 'secret-token-of-forty-three-characters-xxxx' }) };
		if (s.status !== 200) return { ok: false, status: s.status, json: async () => ({ error: 'nope' }) };
		s.auth = init.headers.authorization;
		if (body.menu) s.menus.push(body.menu);
		s.updates.push(...body.updates);
		s.lastOpen = body.open;
		const orders = s.queue.splice(0);
		s.seq += orders.length;
		return { ok: true, status: 200, json: async () => ({ orders, cursor: s.seq, open: body.open }) };
	};
	return s;
}

test('statusOf follows the ticks', () => {
	assert.equal(statusOf({ items: [{ done: false }, { done: false }], doneAt: null }), 'new');
	assert.equal(statusOf({ items: [{ done: true }, { done: false }], doneAt: null }), 'making');
	assert.equal(statusOf({ items: [{ done: true }], doneAt: 5 }), 'ready');
});

test('pulls phone orders in once, pushes status back, cancels deletions', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	const fresh = [];
	const sync = createSync({ store, storage, fetch: server.fetch, onNew: (o) => fresh.push(...o) });
	await sync.create('Gold Coast', '480715');
	sync.start();
	await sync.stop(); // one sync with open: false
	assert.equal(server.lastOpen, false);

	server.queue.push({ id: 'aaaaaaaaaaaaaaaa', name: 'Mia', items: [{ drink: 'latte', milk: 'oat' }, { drink: 'tea', tea: 'green' }], status: 'new', createdAt: Date.now() - 1000 });
	await sync.flush(); // nothing pending: no call
	const before = server.calls;
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	await sync.stop();
	assert.ok(server.calls > before);
	assert.equal(fresh.length, 1);
	const order = store.todays()[0];
	assert.equal(order.source, 'phone');
	assert.equal(order.name, 'Mia');

	// Pulled again (e.g. a retried page): not duplicated.
	server.queue.push({ id: 'aaaaaaaaaaaaaaaa', name: 'Mia', items: [], status: 'new', createdAt: Date.now() });
	await sync.flush();
	store.toggleItem(order.id, 0);
	await sync.flush();
	assert.deepEqual(server.updates.at(-1), { id: order.id, status: 'making' });
	assert.equal(store.todays().length, 1);

	store.toggleItem(order.id, 1);
	await sync.flush();
	assert.deepEqual(server.updates.at(-1), { id: order.id, status: 'ready' });

	store.remove(order.id);
	await sync.flush();
	assert.deepEqual(server.updates.at(-1), { id: order.id, status: 'cancelled' });
	const n = server.updates.length;
	await sync.flush();
	assert.equal(server.updates.length, n, 'nothing left to send');
});

test('iPad orders never go to the server', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	const sync = createSync({ store, storage, fetch: server.fetch });
	await sync.create('Gold Coast', '480715');
	sync.start();
	await sync.stop();
	store.add({ name: 'Sam', items: [{ drink: 'latte' }] });
	store.toggleOrder(store.todays()[0].id);
	await sync.flush();
	assert.equal(server.updates.length, 0);
});

test('a cart moved to another iPad turns phone orders off and forgets the cart', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	let state;
	const sync = createSync({ store, storage, fetch: server.fetch, onState: (st) => (state = st) });
	await sync.create('Gold Coast', '480715');
	server.status = 401;
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(state.on, false);
	assert.match(state.error, /no longer the barista/);
	assert.equal(sync.hasStation(), false);
	assert.equal(createSync({ store, storage, fetch: server.fetch }).hasStation(), false, 'forgotten after a reload too');
});

test('the cart token is sent, and the menu goes up once per change', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	let menu = { v: 1, drinks: [], out: [] };
	const sync = createSync({ store, storage, fetch: server.fetch, getMenu: () => menu });
	await sync.create('Gold Coast', '480715');
	assert.deepEqual(sync.station(), { id: 'abc234', name: 'Gold Coast' });
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(server.auth, 'Bearer secret-token-of-forty-three-characters-xxxx');
	assert.equal(server.menus.length, 1);
	await sync.flush();
	assert.equal(server.menus.length, 1, 'unchanged menu is not resent');
	menu = { v: 2, drinks: [], out: ['milk:oat'] };
	await sync.flush();
	assert.deepEqual(server.menus.at(-1).out, ['milk:oat']);
	await sync.stop();
});

test('statuses still reach phones after phone orders are switched off (review #3)', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	const sync = createSync({ store, storage, fetch: server.fetch });
	store.subscribe(() => sync.nudge()); // as station.js does
	server.queue.push({ id: 'bbbbbbbbbbbbbbbb', name: 'Ana', items: [{ drink: 'latte' }], status: 'new', createdAt: Date.now() });
	await sync.create('Gold Coast', '480715');
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	await sync.stop();
	store.toggleOrder('bbbbbbbbbbbbbbbb'); // finished after switching off
	await new Promise((r) => setTimeout(r, 30));
	assert.deepEqual(server.updates.at(-1), { id: 'bbbbbbbbbbbbbbbb', status: 'ready' });
	assert.equal(server.lastOpen, false);
});

test('more than one batch of updates is delivered in full, 100 at a time (review #6)', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	let biggest = 0;
	const inner = server.fetch;
	server.fetch = (path, init) => {
		if (path === '/api/station/sync') biggest = Math.max(biggest, JSON.parse(init.body).updates.length);
		return inner(path, init);
	};
	const sync = createSync({ store, storage, fetch: server.fetch });
	for (let i = 0; i < 230; i++) server.queue.push({ id: `c${String(i).padStart(15, '0')}`, name: `P${i}`, items: [{ drink: 'tea' }], status: 'new', createdAt: Date.now() });
	await sync.create('Gold Coast', '480715');
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	await sync.stop();
	for (const o of store.todays()) store.toggleOrder(o.id);
	sync.resume();
	await new Promise((r) => setTimeout(r, 100));
	assert.ok(biggest <= 100, `sent ${biggest} in one sync`);
	const ready = new Set(server.updates.filter((u) => u.status === 'ready').map((u) => u.id));
	assert.equal(ready.size, 230);
});

test('a cart moved back to this iPad does not replay old statuses (review #4)', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	const sync = createSync({ store, storage, fetch: server.fetch });
	server.queue.push({ id: 'dddddddddddddddd', name: 'Jo', items: [{ drink: 'latte' }], status: 'new', createdAt: Date.now() });
	await sync.create('Gold Coast', '480715');
	sync.start();
	await new Promise((r) => setTimeout(r, 20));
	await sync.stop();
	const n = server.updates.length;
	// The cart went to another iPad and came back: this iPad still has Jo's unfinished order.
	await sync.create('Gold Coast', '480715');
	await sync.flush();
	assert.equal(server.updates.length, n, 'nothing sent for orders from before the hand-over');
	store.toggleOrder('dddddddddddddddd');
	await sync.flush();
	assert.deepEqual(server.updates.at(-1), { id: 'dddddddddddddddd', status: 'ready' });
});
