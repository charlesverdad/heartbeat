// Hebrews API (Cloudflare Pages Functions + D1). Only phone orders, and each coffee cart's menu, touch the server.
//
// A coffee cart (a "station", one per location) is created on its iPad: the barista names it and picks a 6-digit
// PIN. The server hands that iPad a secret token, and the cart belongs to that iPad from then on. The PIN is only
// needed to move the cart to another iPad, change the PIN, or remove the cart. Any other iPad can set up its own
// cart for another location. Phones order from one cart: the QR poster links to /order?at=<cart id>.
//
// Public (the phone):
//   GET  /api/locations         { locations: [{ id, name, open }] }
//   GET  /api/status?at=ID      { id, name, open, state: open | offline | closed, menu }
//   POST /api/orders            { at, name, items, key }  ->  { id, name, items, status }   key: idempotency; header x-device: per-phone limit
//   GET  /api/orders/:id        { name, items, status }  the phone polls this to follow its order
// Setting up (the iPad):
//   POST /api/stations          { name, pin }  ->  { id, name, token }        a new cart, owned by this iPad
//   POST /api/stations/claim    { id, pin }    ->  { id, name, token, menu }  move a cart to this iPad (the old iPad's token stops working)
// The cart's iPad (header authorization: Bearer <token>):
//   POST /api/station/sync      { open, after, updates: [{ id, status }], menu? }  ->  { orders: [...new since after], cursor, open, name }
//   POST /api/station/update    { name?, pin?: { current, next } }
//   POST /api/station/remove    { pin }        the cart and its phone orders are deleted

import { cleanItem, cleanMenu, viewMenu, LIMITS, slugOf, CART_RE, RESERVED_CARTS as RESERVED } from '../../public/menu.js';

const STATION_TIMEOUT_MS = 45 * 1000; // the iPad syncs every 3 s: silent this long means the barista is offline
const UNUSED_MS = 14 * 24 * 3600 * 1000; // a cart that never took phone orders goes after two weeks (set up early is fine)
const IDLE_MS = 60 * 24 * 3600 * 1000; // any cart goes after 60 days without its iPad syncing
const KEEP_MS = 7 * 24 * 3600 * 1000; // phone orders are only a hand-off: keep a week
const FIRST_SYNC_MS = 4 * 3600 * 1000; // a fresh iPad picks up open orders from the last 4 hours
const PER_PHONE = { count: 4, ms: 10 * 60 * 1000 }; // orders per phone (device id) per 10 minutes
const PER_IP = { count: 30, ms: 10 * 60 * 1000 }; // orders per public IP (the church Wi-Fi is one IP) per 10 minutes
const PER_HOUR = 200; // orders per cart per hour
const PIN_TRIES = { count: 8, ms: 10 * 60 * 1000 }; // wrong PINs per IP
// Wrong setup codes across everyone: more than one IP can make in an hour (8 per 10 min = 48), so one person can't
// lock the church out; still only ~1,400 guesses a day at a 1-in-a-million code.
const SETUP_TRIES = { count: 60, ms: 3600 * 1000 };
const PIN_PER_CART = 10; // wrong PINs per cart per 10 minutes, across all IPs (the cart's own iPad never needs its PIN to run)
const NEW_CARTS = { perIP: 5, ms: 86400000, max: 100 }; // carts one IP may create per day; carts in all
const STATUSES = ['new', 'making', 'ready', 'cancelled'];
const MAX_UPDATES = 100; // sync.js sends at most this many; refusing more (not truncating) means none is silently dropped
const PIN_RE = /^[0-9]{6}$/;
const json = (data, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);

const enc = (s) => new TextEncoder().encode(s);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (text) => hex(await crypto.subtle.digest('SHA-256', enc(text)));
const salt = (env) => env.HASH_SALT ?? env.STATION_PIN ?? 'hebrews';
// Store a hash of the IP, never the IP.
const clientOf = async (request, env) => (await sha(`${request.headers.get('cf-connecting-ip') ?? 'local'}|${salt(env)}`)).slice(0, 24);

async function pinHash(pin, pinSalt) {
	const key = await crypto.subtle.importKey('raw', enc(pin), 'PBKDF2', false, ['deriveBits']);
	return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc(pinSalt), iterations: 100000 }, key, 256));
}

function randomText(n, alphabet = 'abcdefghijkmnpqrstuvwxyz23456789') {
	const bytes = crypto.getRandomValues(new Uint8Array(n));
	return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
const newId = () => randomText(16);
const newToken = () => randomText(43, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'); // 256 bits

async function readJSON(request) {
	// JSON only: a cross-site form or no-cors fetch can't send application/json without a preflight, which fails.
	if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return null;
	try {
		return await request.json();
	} catch {
		return null;
	}
}

function safeEqual(a, b) {
	const x = enc(String(a));
	const y = enc(String(b));
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

const cleanName = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, LIMITS.location) : '');
// 111111, 123456, 654321: too easy to guess.
function weakPin(pin) {
	const d = [...pin].map(Number);
	const steps = new Set(d.slice(1).map((x, i) => x - d[i]));
	return steps.size === 1 && [0, 1, -1].includes([...steps][0]);
}
const menuOf = (station) => cleanMenu(station.menu ? JSON.parse(station.menu) : null);
const isOpen = (station, now) => !!station.open && now - station.seen_at < STATION_TIMEOUT_MS;
// open: taking phone orders. offline: switched on, but the iPad has stopped syncing (app closed, asleep, no Wi-Fi).
// closed: the barista switched phone orders off.
const cartState = (station, now) => (isOpen(station, now) ? 'open' : station.open ? 'offline' : 'closed');

// ---------- Phone ----------
// Old carts tidy themselves away (test carts, iPads that were reset): checked whenever the list is read.
let lastSweep = 0; // per worker instance: the sweep runs at most every ten minutes, not on every read
async function forgetOldCarts(env, now) {
	if (now - lastSweep < 10 * 60 * 1000) return;
	lastSweep = now;
	const old = '(seen_at = 0 AND created_at < ?) OR (seen_at > 0 AND seen_at < ?)';
	await env.DB.batch([
		env.DB.prepare(`DELETE FROM orders WHERE station IN (SELECT id FROM stations WHERE ${old})`).bind(now - UNUSED_MS, now - IDLE_MS),
		env.DB.prepare(`DELETE FROM pin_failures WHERE station IN (SELECT id FROM stations WHERE ${old})`).bind(now - UNUSED_MS, now - IDLE_MS),
		env.DB.prepare(`DELETE FROM stations WHERE ${old}`).bind(now - UNUSED_MS, now - IDLE_MS),
	]);
}

async function locations(env) {
	const now = Date.now();
	await forgetOldCarts(env, now);
	const { results } = await env.DB.prepare('SELECT id, name, open, seen_at FROM stations ORDER BY name COLLATE NOCASE').all();
	return json({ locations: results.map((s) => ({ id: s.id, name: s.name, open: isOpen(s, now), state: cartState(s, now) })) });
}

async function status(env, at) {
	const station = CART_RE.test(at ?? '') && (await env.DB.prepare('SELECT * FROM stations WHERE id = ?').bind(at).first());
	if (!station) return fail('We couldn’t find that coffee cart.', 404);
	const now = Date.now();
	return json({ id: station.id, name: station.name, open: isOpen(station, now), state: cartState(station, now), menu: menuOf(station) });
}

const CLOSED = 'Phone orders are closed right now. Please order at the coffee cart.';
const KEY_RE = /^[A-Za-z0-9-]{8,64}$/;
const publicOrder = (row) => ({ id: row.id, name: row.name, items: JSON.parse(row.items), status: row.status, at: row.station });

async function placeOrder(request, env) {
	const now = Date.now();
	const body = await readJSON(request);
	const at = typeof body?.at === 'string' && CART_RE.test(body.at) ? body.at : null;
	// A retry of an order that already went through (the response was lost on bad Wi-Fi): hand back the same order.
	const key = typeof body?.key === 'string' && KEY_RE.test(body.key) ? body.key : null;
	if (key) {
		const prior = await env.DB.prepare('SELECT * FROM orders WHERE client_key = ? AND station = ?').bind(key, at).first();
		if (prior) return json(publicOrder(prior), 200);
	}
	if (!at) return fail('Which coffee cart? Scan the QR code at the cart again.', 404);
	const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, LIMITS.name) : '';
	if (!name) return fail('Please add your name.');
	if (!Array.isArray(body.items) || !body.items.length) return fail('Add at least one drink.');
	if (body.items.length > LIMITS.items) return fail(`At most ${LIMITS.items} drinks per order.`);
	const client = await clientOf(request, env);
	const rawDevice = request.headers.get('x-device') ?? '';
	const device = KEY_RE.test(rawDevice) ? (await sha(`device|${rawDevice}|${salt(env)}`)).slice(0, 24) : client;
	// The limits are checked here for a friendly message, and again inside the insert so parallel requests can't
	// all slip under them.
	const limited = async () => {
		const [mine, ip, all] = await env.DB.batch([
			env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE device = ? AND created_at > ?').bind(device, now - PER_PHONE.ms),
			env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE client = ? AND created_at > ?').bind(client, now - PER_IP.ms),
			env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE station = ? AND created_at > ?').bind(at, now - 3600 * 1000),
		]);
		if (mine.results[0].n >= PER_PHONE.count || ip.results[0].n >= PER_IP.count)
			return fail('That’s a lot of coffee! Please wait a few minutes before ordering again.', 429);
		if (all.results[0].n >= PER_HOUR) return fail('The cart is very busy. Please order at the counter.', 429);
		return null;
	};
	const busy = await limited();
	if (busy) return busy;
	const id = newId();
	// The insert re-checks, in the same statement, that ordering is still open (the barista may have just closed
	// it) and that the menu is the one the drinks were checked against (they may have just run out of oat). If the
	// menu moved on, check the drinks again against the new one.
	for (let attempt = 0; attempt < 3; attempt++) {
		const station = await env.DB.prepare('SELECT * FROM stations WHERE id = ?').bind(at).first();
		if (!station) return fail('Which coffee cart? Scan the QR code at the cart again.', 404);
		if (!isOpen(station, now)) return fail(CLOSED, 409);
		let items;
		try {
			const view = viewMenu(menuOf(station));
			items = body.items.map((it) => cleanItem(it, view));
		} catch (message) {
			return fail(String(message), 422);
		}
		let inserted;
		try {
			[inserted] = await env.DB.batch([
				env.DB.prepare(
					`INSERT INTO orders (id, station, name, items, status, client, device, client_key, created_at, updated_at)
					 SELECT ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?
					 WHERE EXISTS (SELECT 1 FROM stations WHERE id = ? AND open = 1 AND seen_at > ? AND menu IS ?)
					   AND (SELECT COUNT(*) FROM orders WHERE device = ? AND created_at > ?) < ?
					   AND (SELECT COUNT(*) FROM orders WHERE client = ? AND created_at > ?) < ?
					   AND (SELECT COUNT(*) FROM orders WHERE station = ? AND created_at > ?) < ?`,
				).bind(
					id, at, name, JSON.stringify(items), client, device, key, now, now,
					at, now - STATION_TIMEOUT_MS, station.menu,
					device, now - PER_PHONE.ms, PER_PHONE.count,
					client, now - PER_IP.ms, PER_IP.count,
					at, now - 3600 * 1000, PER_HOUR,
				),
				env.DB.prepare('DELETE FROM orders WHERE created_at < ?').bind(now - KEEP_MS),
			]);
		} catch (err) {
			// Two retries with the same key raced: the other one won.
			const prior = key && (await env.DB.prepare('SELECT * FROM orders WHERE client_key = ? AND station = ?').bind(key, at).first());
			if (prior) return json(publicOrder(prior), 200);
			throw err;
		}
		if (inserted.meta.changes) return json({ id, name, items, status: 'new', at }, 201);
		const over = await limited(); // a parallel order took the last place
		if (over) return over;
	}
	return fail(CLOSED, 409);
}

async function getOrder(env, id) {
	const row = await env.DB.prepare(
		'SELECT o.id, o.station, o.name, o.items, o.status, s.open, s.seen_at FROM orders o LEFT JOIN stations s ON s.id = o.station WHERE o.id = ?',
	)
		.bind(id)
		.first();
	if (!row) return fail('Not found', 404);
	// cart: so a phone waiting on its drink can say when the barista's iPad has gone quiet.
	return json({ ...publicOrder(row), cart: row.seen_at == null ? 'closed' : cartState(row, Date.now()) });
}

// ---------- PINs ----------
// Every attempt is written down first, in the same transaction as the counts, so parallel guesses can't slip past
// the limits; a right PIN deletes its own row. A cart's own iPad runs on its token, so a cart whose PIN is being
// guessed keeps working: only moving or changing it waits.
async function checkPin(
	request,
	env,
	station,
	pin,
	matches = async (p) => safeEqual(await pinHash(p, station.pin_salt), station.pin_hash),
	wrong = 'Wrong PIN',
	perCart = { count: PIN_PER_CART, ms: PIN_TRIES.ms },
) {
	const client = await clientOf(request, env);
	const now = Date.now();
	const since = now - PIN_TRIES.ms;
	const [attempt, mine, cart] = await env.DB.batch([
		env.DB.prepare('INSERT INTO pin_failures (client, station, at) VALUES (?, ?, ?)').bind(client, station.id, now),
		env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE client = ? AND at > ?').bind(client, since),
		env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE station = ? AND at > ?').bind(station.id, now - perCart.ms),
	]);
	// Counts include this attempt, hence ">".
	if (mine.results[0].n > PIN_TRIES.count || cart.results[0].n > perCart.count) return fail('Too many wrong PINs. Wait ten minutes.', 429);
	if (PIN_RE.test(pin ?? '') && (await matches(pin))) {
		await env.DB.prepare('DELETE FROM pin_failures WHERE rowid = ?').bind(attempt.meta.last_row_id).run();
		return null;
	}
	await env.DB.prepare('DELETE FROM pin_failures WHERE at < ?').bind(now - Math.max(PIN_TRIES.ms, perCart.ms)).run();
	return fail(wrong, 401);
}

// Only people who know the church's setup code can make a new coffee cart (the Pages secret STATION_PIN, the old
// v3 barista PIN; keychain heartbeat-coffee-station-pin). Wrong guesses count like wrong PINs. Local dev: npm run dev
// sets it to 246813.
async function checkSetupCode(request, env, code) {
	// Fails closed: without a valid code configured, nobody can make or recover carts.
	if (!/^[0-9]{6}$/.test(env.STATION_PIN ?? '')) return fail('Setting up coffee carts isn’t available right now. Ask the church office.', 503);
	return checkPin(request, env, { id: '*setup' }, code, async (c) => safeEqual(await sha(`setup:${c}`), await sha(`setup:${env.STATION_PIN}`)), 'Wrong setup code', SETUP_TRIES);
}

function checkNewPin(pin) {
	if (!PIN_RE.test(pin ?? '')) return 'The PIN must be 6 digits.';
	if (weakPin(pin)) return 'That PIN is too easy to guess. Try another.';
	return null;
}

// ---------- Setting up a cart ----------
const taken = (name) => fail(`“${name}” is already taken. If it’s yours, choose “Move it here”; otherwise pick another name.`, 409);

async function createStation(request, env) {
	const body = (await readJSON(request)) ?? {};
	const name = cleanName(body.name);
	if (!name) return fail('Give this coffee cart a name, like “Gold Coast”.');
	const id = slugOf(name);
	if (!CART_RE.test(id) || RESERVED.has(id)) return fail('Try another name, with some letters in it.');
	const denied = await checkSetupCode(request, env, body.code);
	if (denied) return denied;
	const bad = checkNewPin(body.pin);
	if (bad) return fail(bad);
	const now = Date.now();
	const client = await clientOf(request, env);
	if (await env.DB.prepare('SELECT 1 FROM stations WHERE id = ?').bind(id).first()) return taken(name);
	const token = newToken();
	const pinSalt = randomText(16);
	// The limits are checked inside the insert, so parallel requests can't all slip under them.
	let made;
	try {
		made = await env.DB.prepare(
			`INSERT INTO stations (id, name, pin_hash, pin_salt, token_hash, open, seen_at, menu, created_at, creator)
			 SELECT ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?
			 WHERE (SELECT COUNT(*) FROM stations WHERE creator = ? AND created_at > ?) < ? AND (SELECT COUNT(*) FROM stations) < ?`,
		)
			.bind(id, name, await pinHash(body.pin, pinSalt), pinSalt, await sha(token), now, client, client, now - NEW_CARTS.ms, NEW_CARTS.perIP, NEW_CARTS.max)
			.run();
	} catch (err) {
		if (String(err).includes('UNIQUE')) return taken(name); // someone took the name a moment ago
		throw err;
	}
	if (!made.meta.changes) {
		const all = await env.DB.prepare('SELECT COUNT(*) AS n FROM stations').first();
		return all.n >= NEW_CARTS.max
			? fail('There are too many coffee carts. Remove an old one first.', 409)
			: fail('Too many new coffee carts from here today. Try again tomorrow.', 429);
	}
	return json({ id, name, token }, 201);
}

async function claimStation(request, env) {
	const body = (await readJSON(request)) ?? {};
	const station = CART_RE.test(body.id ?? '') && (await env.DB.prepare('SELECT * FROM stations WHERE id = ?').bind(body.id).first());
	if (!station) return fail('We couldn’t find that coffee cart.', 404);
	const token = newToken();
	let moved;
	if (body.code !== undefined) {
		// Lost the PIN: the church's setup code takes the cart over, with a new PIN.
		const denied = await checkSetupCode(request, env, body.code);
		if (denied) return denied;
		const bad = checkNewPin(body.pin);
		if (bad) return fail(bad);
		const pinSalt = randomText(16);
		moved = await env.DB.prepare('UPDATE stations SET token_hash = ?, open = 0, pin_hash = ?, pin_salt = ? WHERE id = ?')
			.bind(await sha(token), await pinHash(body.pin, pinSalt), pinSalt, station.id)
			.run();
	} else {
		const denied = await checkPin(request, env, station, body.pin);
		if (denied) return denied;
		// The old iPad's token stops working at once; phone orders close until this iPad opens them.
		moved = await env.DB.prepare('UPDATE stations SET token_hash = ?, open = 0 WHERE id = ? AND pin_hash = ?').bind(await sha(token), station.id, station.pin_hash).run();
	}
	if (!moved.meta.changes) return fail('The PIN just changed. Try again.', 409);
	return json({ id: station.id, name: station.name, token, menu: station.menu ? menuOf(station) : null });
}

// ---------- The cart's own iPad ----------
async function stationOf(request, env) {
	const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
	if (token.length < 32) return null;
	return env.DB.prepare('SELECT * FROM stations WHERE token_hash = ?').bind(await sha(token)).first();
}

async function sync(request, env, station) {
	const body = (await readJSON(request)) ?? {};
	const now = Date.now();
	// Every write is conditional on this token still owning the cart: a request that started before the cart moved
	// to another iPad must not land after it.
	const owner = station.token_hash;
	const writes = [env.DB.prepare('UPDATE stations SET seen_at = ?, open = ? WHERE id = ? AND token_hash = ?').bind(now, body.open ? 1 : 0, station.id, owner)];
	let menuV = null;
	if (body.menu && typeof body.menu === 'object') {
		const menu = cleanMenu(body.menu);
		if (JSON.stringify(menu).length > 32000) return fail('The menu is too big.');
		menuV = menu.v;
		// Only a newer menu replaces the one there (a delayed upload from another tab can't undo "out of oat").
		writes.push(
			env.DB.prepare("UPDATE stations SET menu = ? WHERE id = ? AND token_hash = ? AND (menu IS NULL OR json_extract(menu, '$.v') < ?)").bind(
				JSON.stringify(menu),
				station.id,
				owner,
				menu.v,
			),
		);
	}
	const updates = Array.isArray(body.updates) ? body.updates : [];
	if (updates.length > MAX_UPDATES) return fail(`At most ${MAX_UPDATES} updates per sync.`);
	for (const u of updates) {
		if (typeof u?.id === 'string' && STATUSES.includes(u.status))
			writes.push(
				env.DB.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND station = ? AND EXISTS (SELECT 1 FROM stations WHERE id = ? AND token_hash = ?)').bind(
					u.status,
					now,
					u.id,
					station.id,
					station.id,
					owner,
				),
			);
	}
	const after = Number.isSafeInteger(body.after) && body.after > 0 ? body.after : 0;
	const read = after
		? env.DB.prepare('SELECT * FROM orders WHERE station = ? AND seq > ? ORDER BY seq LIMIT 100').bind(station.id, after)
		: env.DB.prepare("SELECT * FROM orders WHERE station = ? AND created_at > ? AND status IN ('new', 'making') ORDER BY seq LIMIT 100").bind(station.id, now - FIRST_SYNC_MS);
	const results = await env.DB.batch([
		...writes,
		read,
		env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orders WHERE station = ?').bind(station.id),
	]);
	if (!results[0].meta.changes) return fail('This iPad is no longer the barista for this coffee cart.', 401);
	const rows = results.at(-2).results;
	const max = results.at(-1).results[0].seq;
	// The cursor only moves past what was returned, so a page limit never skips an order.
	const cursor = rows.length === 100 ? rows.at(-1).seq : Math.max(after, max);
	return json({
		open: !!body.open,
		id: station.id,
		name: station.name,
		menuV,
		cursor,
		orders: rows.map((r) => ({ id: r.id, name: r.name, items: JSON.parse(r.items), status: r.status, createdAt: r.created_at })),
	});
}

async function updateStation(request, env, station) {
	const body = (await readJSON(request)) ?? {};
	const sets = [];
	if (body.name !== undefined) {
		const name = cleanName(body.name);
		if (!name) return fail('The name can’t be empty.');
		sets.push(env.DB.prepare('UPDATE stations SET name = ? WHERE id = ? AND token_hash = ?').bind(name, station.id, station.token_hash));
	}
	if (body.pin) {
		const denied = await checkPin(request, env, station, body.pin.current);
		if (denied) return denied;
		const bad = checkNewPin(body.pin.next);
		if (bad) return fail(bad);
		const pinSalt = randomText(16);
		sets.push(
			env.DB.prepare('UPDATE stations SET pin_hash = ?, pin_salt = ? WHERE id = ? AND token_hash = ? AND pin_hash = ?').bind(
				await pinHash(body.pin.next, pinSalt),
				pinSalt,
				station.id,
				station.token_hash,
				station.pin_hash,
			),
		);
	}
	if (sets.length) {
		const done = await env.DB.batch(sets);
		if (done.some((r) => !r.meta.changes)) return fail('This iPad is no longer the barista for this coffee cart, or its PIN just changed.', 409);
	}
	const fresh = await env.DB.prepare('SELECT id, name FROM stations WHERE id = ?').bind(station.id).first();
	return json({ id: fresh.id, name: fresh.name });
}

async function removeStation(request, env, station) {
	const body = (await readJSON(request)) ?? {};
	const denied = await checkPin(request, env, station, body.pin);
	if (denied) return denied;
	const [gone] = await env.DB.batch([
		env.DB.prepare('DELETE FROM stations WHERE id = ? AND token_hash = ? AND pin_hash = ?').bind(station.id, station.token_hash, station.pin_hash),
		env.DB.prepare('DELETE FROM orders WHERE station = ? AND NOT EXISTS (SELECT 1 FROM stations WHERE id = ?)').bind(station.id, station.id),
		env.DB.prepare('DELETE FROM pin_failures WHERE station = ? AND NOT EXISTS (SELECT 1 FROM stations WHERE id = ?)').bind(station.id, station.id),
	]);
	if (!gone.meta.changes) return fail('This iPad is no longer the barista for this coffee cart, or its PIN just changed.', 409);
	return json({ ok: true });
}

export async function onRequest({ request, env }) {
	const url = new URL(request.url);
	const path = url.pathname.replace(/\/+$/, '');
	const method = request.method;
	try {
		if (path === '/api/locations' && method === 'GET') return await locations(env);
		if (path === '/api/status' && method === 'GET') return await status(env, url.searchParams.get('at'));
		if (path === '/api/orders' && method === 'POST') return await placeOrder(request, env);
		const one = path.match(/^\/api\/orders\/([a-z2-9]{16})$/);
		if (one && method === 'GET') return await getOrder(env, one[1]);
		if (path === '/api/stations' && method === 'POST') return await createStation(request, env);
		if (path === '/api/stations/code' && method === 'POST') return (await checkSetupCode(request, env, (await readJSON(request))?.code)) ?? json({ ok: true });
		if (path === '/api/stations/claim' && method === 'POST') return await claimStation(request, env);
		if (path.startsWith('/api/station/') && method === 'POST') {
			const station = await stationOf(request, env);
			if (!station) return fail('This iPad is no longer the barista for this coffee cart.', 401);
			if (path === '/api/station/sync') return await sync(request, env, station);
			if (path === '/api/station/update') return await updateStation(request, env, station);
			if (path === '/api/station/remove') return await removeStation(request, env, station);
		}
		return fail('Not found', 404);
	} catch (err) {
		console.error(err);
		return fail('Something went wrong', 500);
	}
}
