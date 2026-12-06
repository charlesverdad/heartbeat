// Hebrews API (Cloudflare Pages Functions + D1). Only phone orders touch the server.
//
// Public (the phone):
//   GET  /api/status            { open }  phone ordering is open while the barista has it on and the iPad is running
//   POST /api/orders            { name, items, key }  ->  { id, name, items, status }   key: idempotency; header x-device: per-phone limit
//   GET  /api/orders/:id        { name, items, status }  the phone polls this to follow its order
// Station (the iPad, header x-station-pin):
//   POST /api/station/sync      { open, after, updates: [{ id, status }] }  ->  { orders: [...new since after], cursor, open }
//   POST /api/station/check     is this PIN right?

import { cleanItem, LIMITS } from '../../public/menu.js';

const STATION_TIMEOUT_MS = 2 * 60 * 1000; // ordering closes by itself when the iPad stops syncing
const KEEP_MS = 7 * 24 * 3600 * 1000; // phone orders are only a hand-off: keep a week
const FIRST_SYNC_MS = 4 * 3600 * 1000; // a fresh iPad picks up open orders from the last 4 hours
const PER_PHONE = { count: 4, ms: 10 * 60 * 1000 }; // orders per phone (device id) per 10 minutes
const PER_IP = { count: 30, ms: 10 * 60 * 1000 }; // orders per public IP (the church Wi-Fi is one IP) per 10 minutes
const PER_HOUR = 200; // orders across everyone per hour
const PIN_TRIES = { count: 8, ms: 10 * 60 * 1000 }; // per IP
const PIN_BUDGET = 20; // wrong PINs across all IPs per 10 minutes; past it, only the paired iPad may try
const TRUST_MS = 7 * 86400000; // an IP that used the right PIN stays trusted this long
const STATUSES = ['new', 'making', 'ready', 'cancelled'];
const MAX_UPDATES = 100; // sync.js sends at most this many; refusing more (not truncating) means none is silently dropped

const json = (data, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);

async function sha(text) {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Store a hash of the IP, never the IP. Salted with the PIN so the hashes mean nothing outside this app.
const clientOf = async (request, env) => (await sha(`${request.headers.get('cf-connecting-ip') ?? 'local'}|${env.STATION_PIN ?? ''}`)).slice(0, 24);

function newId() {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return [...bytes].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
}

async function readJSON(request) {
	try {
		return await request.json();
	} catch {
		return null;
	}
}

function safeEqual(a, b) {
	const x = new TextEncoder().encode(String(a));
	const y = new TextEncoder().encode(String(b));
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

async function meta(env) {
	const { results } = await env.DB.prepare('SELECT key, value FROM meta').all();
	const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
	return { open: m.open === '1', seen: Number(m.seen ?? 0) };
}
const isOpen = (m, now) => m.open && now - m.seen < STATION_TIMEOUT_MS;

// ---------- Phone ----------
async function status(env) {
	return json({ open: isOpen(await meta(env), Date.now()) });
}

const CLOSED = 'Phone orders are closed right now. Please order at the coffee cart.';
const KEY_RE = /^[A-Za-z0-9-]{8,64}$/;
const publicOrder = (row) => ({ id: row.id, name: row.name, items: JSON.parse(row.items), status: row.status });

async function placeOrder(request, env) {
	const now = Date.now();
	const body = await readJSON(request);
	// A retry of an order that already went through (the response was lost on bad Wi-Fi): hand back the same order.
	const key = typeof body?.key === 'string' && KEY_RE.test(body.key) ? body.key : null;
	if (key) {
		const prior = await env.DB.prepare('SELECT * FROM orders WHERE client_key = ?').bind(key).first();
		if (prior) return json(publicOrder(prior), 200);
	}
	if (!isOpen(await meta(env), now)) return fail(CLOSED, 409);
	const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, LIMITS.name) : '';
	if (!name) return fail('Please add your name.');
	if (!Array.isArray(body.items) || !body.items.length) return fail('Add at least one drink.');
	if (body.items.length > LIMITS.items) return fail(`At most ${LIMITS.items} drinks per order.`);
	let items;
	try {
		items = body.items.map((it) => cleanItem(it));
	} catch (message) {
		return fail(String(message));
	}
	const client = await clientOf(request, env);
	const rawDevice = request.headers.get('x-device') ?? '';
	const device = KEY_RE.test(rawDevice) ? (await sha(`device|${rawDevice}|${env.STATION_PIN ?? ''}`)).slice(0, 24) : client;
	const [mine, ip, all] = await env.DB.batch([
		env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE device = ? AND created_at > ?').bind(device, now - PER_PHONE.ms),
		env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE client = ? AND created_at > ?').bind(client, now - PER_IP.ms),
		env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE created_at > ?').bind(now - 3600 * 1000),
	]);
	if (mine.results[0].n >= PER_PHONE.count || ip.results[0].n >= PER_IP.count)
		return fail('That’s a lot of coffee! Please wait a few minutes before ordering again.', 429);
	if (all.results[0].n >= PER_HOUR) return fail('The cart is very busy. Please order at the counter.', 429);
	const id = newId();
	// Open is re-checked inside the insert itself: if the barista closed ordering a moment ago (and the iPad has
	// stopped syncing), the insert does nothing instead of leaving an order no one will see.
	let inserted;
	try {
		[inserted] = await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO orders (id, name, items, status, client, device, client_key, created_at, updated_at)
				 SELECT ?, ?, ?, 'new', ?, ?, ?, ?, ?
				 WHERE (SELECT value FROM meta WHERE key = 'open') = '1'
				   AND CAST((SELECT value FROM meta WHERE key = 'seen') AS INTEGER) > ?`,
			).bind(id, name, JSON.stringify(items), client, device, key, now, now, now - STATION_TIMEOUT_MS),
			env.DB.prepare('DELETE FROM orders WHERE created_at < ?').bind(now - KEEP_MS),
		]);
	} catch (err) {
		// Two retries with the same key raced: the other one won.
		const prior = key && (await env.DB.prepare('SELECT * FROM orders WHERE client_key = ?').bind(key).first());
		if (prior) return json(publicOrder(prior), 200);
		throw err;
	}
	if (!inserted.meta.changes) return fail(CLOSED, 409);
	return json({ id, name, items, status: 'new' }, 201);
}

async function getOrder(env, id) {
	const row = await env.DB.prepare('SELECT id, name, items, status FROM orders WHERE id = ?').bind(id).first();
	if (!row) return fail('Not found', 404);
	return json(publicOrder(row));
}

// ---------- Station ----------
// Every attempt is written down first, in the same transaction as the counts, so parallel guesses can't slip past
// the limits; a right PIN deletes its own row. Past the station-wide budget only trusted IPs (the paired iPad) may try.
async function stationAuth(request, env) {
	if (!env.STATION_PIN) return fail('The barista PIN is not set up on the server.', 503);
	const client = await clientOf(request, env);
	const now = Date.now();
	const since = now - PIN_TRIES.ms;
	const [attempt, mine, all, trusted] = await env.DB.batch([
		env.DB.prepare('INSERT INTO pin_failures (client, at) VALUES (?, ?)').bind(client, now),
		env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE client = ? AND at > ?').bind(client, since),
		env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE at > ?').bind(since),
		env.DB.prepare('SELECT at FROM station_trusted WHERE client = ? AND at > ?').bind(client, now - TRUST_MS),
	]);
	const row = attempt.meta.last_row_id;
	const isTrusted = trusted.results.length > 0;
	// Counts include this attempt, hence ">".
	if (mine.results[0].n > PIN_TRIES.count || (all.results[0].n > PIN_BUDGET && !isTrusted))
		return fail('Too many wrong PINs. Wait ten minutes.', 429);
	if (safeEqual(request.headers.get('x-station-pin') ?? '', env.STATION_PIN)) {
		await env.DB.batch([
			env.DB.prepare('DELETE FROM pin_failures WHERE rowid = ?').bind(row),
			env.DB.prepare('INSERT INTO station_trusted (client, at) VALUES (?, ?) ON CONFLICT (client) DO UPDATE SET at = excluded.at').bind(client, now),
		]);
		return null;
	}
	await env.DB.batch([
		env.DB.prepare('DELETE FROM pin_failures WHERE at < ?').bind(since),
		env.DB.prepare('DELETE FROM station_trusted WHERE at < ?').bind(now - TRUST_MS),
	]);
	return fail('Wrong PIN', 401);
}

async function sync(request, env) {
	const body = (await readJSON(request)) ?? {};
	const now = Date.now();
	const writes = [
		env.DB.prepare("UPDATE meta SET value = ? WHERE key = 'seen'").bind(String(now)),
		env.DB.prepare("UPDATE meta SET value = ? WHERE key = 'open'").bind(body.open ? '1' : '0'),
	];
	const updates = Array.isArray(body.updates) ? body.updates : [];
	if (updates.length > MAX_UPDATES) return fail(`At most ${MAX_UPDATES} updates per sync.`);
	for (const u of updates) {
		if (typeof u?.id === 'string' && STATUSES.includes(u.status))
			writes.push(env.DB.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').bind(u.status, now, u.id));
	}
	const after = Number.isSafeInteger(body.after) && body.after > 0 ? body.after : 0;
	const read = after
		? env.DB.prepare('SELECT * FROM orders WHERE seq > ? ORDER BY seq LIMIT 100').bind(after)
		: env.DB.prepare("SELECT * FROM orders WHERE created_at > ? AND status IN ('new', 'making') ORDER BY seq LIMIT 100").bind(now - FIRST_SYNC_MS);
	const results = await env.DB.batch([...writes, read, env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orders')]);
	const rows = results.at(-2).results;
	const max = results.at(-1).results[0].seq;
	// The cursor only moves past what was returned, so a page limit never skips an order.
	const cursor = rows.length === 100 ? rows.at(-1).seq : Math.max(after, max);
	return json({
		open: !!body.open,
		cursor,
		orders: rows.map((r) => ({ id: r.id, name: r.name, items: JSON.parse(r.items), status: r.status, createdAt: r.created_at })),
	});
}

export async function onRequest({ request, env }) {
	const url = new URL(request.url);
	const path = url.pathname.replace(/\/+$/, '');
	const method = request.method;
	try {
		if (path === '/api/status' && method === 'GET') return await status(env);
		if (path === '/api/orders' && method === 'POST') return await placeOrder(request, env);
		const one = path.match(/^\/api\/orders\/([a-z2-9]{16})$/);
		if (one && method === 'GET') return await getOrder(env, one[1]);
		if (path.startsWith('/api/station/') && method === 'POST') {
			const denied = await stationAuth(request, env);
			if (denied) return denied;
			if (path === '/api/station/check') return json({ ok: true });
			if (path === '/api/station/sync') return await sync(request, env);
		}
		return fail('Not found', 404);
	} catch (err) {
		console.error(err);
		return fail('Something went wrong', 500);
	}
}
