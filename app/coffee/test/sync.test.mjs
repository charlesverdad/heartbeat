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
	const s = { queue: [], updates: [], calls: 0, seq: 0, status: 200 };
	s.fetch = async (path, init) => {
		s.calls++;
		const body = init.body ? JSON.parse(init.body) : {};
		if (s.status !== 200) return { ok: false, status: s.status, json: async () => ({ error: 'nope' }) };
		if (path === '/api/station/check') return { ok: init.headers['x-station-pin'] === '1234', status: 401, json: async () => ({}) };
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
	sync.start('1234');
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
	sync.start('1234');
	await sync.stop();
	store.add({ name: 'Sam', items: [{ drink: 'latte' }] });
	store.toggleOrder(store.todays()[0].id);
	await sync.flush();
	assert.equal(server.updates.length, 0);
});

test('a changed PIN turns phone orders off and forgets the PIN', async () => {
	const storage = memory();
	const store = createStore(storage);
	const server = fakeServer();
	let state;
	const sync = createSync({ store, storage, fetch: server.fetch, onState: (s) => (state = s) });
	server.status = 401;
	sync.start('1234');
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(state.on, false);
	assert.match(state.error, /PIN/);
	assert.equal(sync.hasPin(), false);
});

test('checkPin', async () => {
	const storage = memory();
	const sync = createSync({ store: createStore(storage), storage, fetch: fakeServer().fetch });
	assert.equal(await sync.checkPin('1234'), true);
	await assert.rejects(sync.checkPin('0000'), (e) => e.status === 401);
});
