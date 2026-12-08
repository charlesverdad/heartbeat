import { LIMITS, byId, itemTitle, itemMods, viewMenu, defaultMenu, drinkFor, defaults } from './menu.js';
import { drinkIcon, esc, toast, registerServiceWorker, replay, chime } from './common.js';
import { CUP_MARK } from './mark.js';
import { latteLoader } from './loader.js';
import { mountOptions, tidy } from './options.js';

// The phone sends its order to the server (functions/api), and the iPad picks it up within seconds.
// Then this page follows the order: Received → Brewing → Ready, as the barista ticks drinks off.
const $ = (id) => document.getElementById(id);
const NAME_KEY = 'hbcoffee.me.name';
const MINE_KEY = 'hbcoffee.me.orders';
const MINE_FOR_MS = 4 * 3600000;
const POLL_MS = 4000;
const POLL_SETTLED_MS = 15000; // ready or cancelled can still be undone on the iPad
const DEVICE_KEY = 'hbcoffee.me.device';
const SENDING_KEY = 'hbcoffee.me.sending';
const AT_KEY = 'hbcoffee.me.at';

const newKey = () => (crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
// A random id for this phone, so the per-phone limit isn't shared by everyone on the church Wi-Fi.
const device = localStorage.getItem(DEVICE_KEY) || newKey();
localStorage.setItem(DEVICE_KEY, device);

// The idempotency key for the order being sent. Kept while the same order is retried (a lost response must not
// make a second ticket); a changed cart or name gets a new key.
function sendKey(payload) {
	const sig = JSON.stringify(payload);
	try {
		const saved = JSON.parse(localStorage.getItem(SENDING_KEY) ?? 'null');
		if (saved?.sig === sig) return saved.key;
	} catch {}
	const key = newKey();
	localStorage.setItem(SENDING_KEY, JSON.stringify({ sig, key }));
	return key;
}

const cart = [];
let editing = null; // index in cart being changed, or null for a new drink
let open = true;
// Which coffee cart: the QR poster's ?at=, else the last one used on this phone, else whichever cart is open.
// The QR poster's cart, from its address (/sydney) or an older link (/order?at=...): never switched silently.
const fromPath = location.pathname.replace(/^\/|\/$/g, '');
const linked = new URLSearchParams(location.search).get('at') || (fromPath && fromPath !== 'order' && !fromPath.includes('/') ? fromPath : '');
let at = linked || localStorage.getItem(AT_KEY) || '';
let cartName = '';
let menu = defaultMenu();
let view = viewMenu(menu);
let pickedNone = false;
let offline = false; // the cart is switched on but its iPad has stopped syncing
let rediscovered = false;
$('lockup').innerHTML = `${CUP_MARK}<span><b>Hebrews</b><small>Heartbeat coffee</small></span>`;
$('name').value = localStorage.getItem(NAME_KEY) ?? '';

const describe = (it) => itemMods(it).map((m) => m.label).concat(it.note ? [`“${it.note}”`] : []).join(' · ');

function renderDrinks() {
	const counts = {};
	for (const it of cart) counts[it.drink] = (counts[it.drink] ?? 0) + 1;
	$('drinks').innerHTML = view.drinks
		.map(
			(d, i) =>
				`<button type="button" class="drink" style="--i:${i}" data-drink="${d.id}">${drinkIcon(d, 100)}<span>${esc(d.label)}</span>${counts[d.id] ? `<b class="count">${counts[d.id]}</b>` : ''}</button>`,
		)
		.join('');
	const wasHidden = $('bar').hidden;
	$('bar').hidden = cart.length === 0;
	$('review').textContent = `Review order · ${cart.length} drink${cart.length === 1 ? '' : 's'}`;
	if (wasHidden && cart.length) replay($('bar'), 'in');
}

// ---------- Is the cart taking phone orders? ----------
async function checkOpen() {
	try {
		if (!at) await findCart();
		if (at) {
			const res = await fetch(`/api/status?at=${encodeURIComponent(at)}`, { cache: 'no-store' });
			if (res.status === 404) {
				// The cart was removed: forget it and look again.
				at = '';
				localStorage.removeItem(AT_KEY);
				return checkOpen();
			}
			const data = await res.json();
			// A cart remembered from last time (not this QR) has closed: if another one is open, that's where they are.
			if (!data.open && at !== linked && !rediscovered) {
				rediscovered = true;
				const before = at;
				at = '';
				await findCart();
				if (at && at !== before) return checkOpen();
				at = before;
			}
			open = data.open;
			offline = data.state === 'offline';
			cartName = data.name;
			localStorage.setItem(AT_KEY, at);
			setMenu(data.menu);
		} else open = false;
	} catch {
		open = true; // offline: let them try, and say so if it fails
	}
	$('closed').hidden = open;
	$('closed').innerHTML = pickedNone && !at
		? 'More than one coffee cart is open. <button type="button" class="link" id="choose">Choose yours</button>'
		: offline
			? 'The barista is offline, so phone orders are paused. You can still order at the coffee cart.'
			: 'Phone orders are closed right now. You can still order at the coffee cart.';
	$('choose')?.addEventListener('click', () => {
		pickedNone = false;
		checkOpen();
	});
	$('where').innerHTML = cartName ? `${esc(cartName)} coffee cart${!open && offline ? ' <em>offline</em>' : ''} <span>Change</span>` : '';
	$('where').classList.toggle('shut', !open);
	$('where').classList.toggle('offline', !open && offline);
	$('where').hidden = !cartName;
	updateSend();
}
// No cart in the link: if exactly one is taking orders, that's it; if several, ask.
async function findCart() {
	const res = await fetch('/api/locations', { cache: 'no-store' });
	const { locations } = await res.json();
	const live = locations.filter((l) => l.open);
	if (live.length === 1) at = live[0].id;
	else if (live.length > 1 && !pickedNone) {
		at = (await pickCart(live)) ?? '';
		pickedNone = !at; // closed the picker: don't keep asking every half minute
	}
}
function pickCart(list) {
	return new Promise((resolve) => {
		$('places').innerHTML = list.map((l, i) => `<li style="--i:${i}"><button type="button" class="btn lg block" data-at="${esc(l.id)}">${esc(l.name)}</button></li>`).join('');
		$('places').onclick = (e) => {
			const b = e.target.closest('[data-at]');
			if (!b) return;
			$('placeSheet').close();
			resolve(b.dataset.at);
		};
		$('placeSheet').addEventListener('close', () => resolve(null), { once: true });
		$('placeSheet').showModal();
	});
}
// Tap the cart chip to switch to another open cart.
$('where').addEventListener('click', async () => {
	try {
		const { locations } = await (await fetch('/api/locations', { cache: 'no-store' })).json();
		const others = locations.filter((l) => l.open && l.id !== at);
		if (!others.length) return toast('No other coffee cart is taking phone orders right now.');
		const next = await pickCart(locations.filter((l) => l.open));
		if (next && next !== at) {
			at = next;
			localStorage.setItem(AT_KEY, at);
			cart.length = 0; // a different cart may have a different menu
			renderDrinks();
			checkOpen();
		}
	} catch {
		toast('No connection. Check your Wi-Fi and try again.');
	}
});
function setMenu(next) {
	const before = JSON.stringify(view.drinks);
	menu = next ?? defaultMenu();
	view = viewMenu(menu);
	if (JSON.stringify(view.drinks) !== before) renderDrinks();
}

// ---------- Choose a drink ----------
const pickIcon = (item) => {
	const look = `${item.drink}${item.iced ? ':iced' : ''}`;
	if ($('pickIcon').dataset.look === look) return;
	$('pickIcon').dataset.look = look;
	$('pickIcon').innerHTML = `<span class="steamy">${drinkIcon(drinkFor(menu, item.drink), 84, { iced: !!item.iced })}</span>`;
};
const options = mountOptions($('options'), (d) => {
	$('pickSummary').textContent = [itemTitle(d), describe(d)].filter(Boolean).join(' · ');
	pickIcon(d);
});
function openPick(item, index) {
	const drink = byId(view.drinks, item.drink);
	if (!drink) return toast('Sorry, that drink is off the menu right now.');
	editing = index;
	delete $('pickIcon').dataset.look;
	pickIcon(item);
	$('pickTitle').textContent = drink.label;
	$('pickAdd').textContent = index === null ? 'Add to order' : 'Save';
	options.show(item, drink);
	$('pickSummary').textContent = [itemTitle(item), describe(item)].filter(Boolean).join(' · ');
	$('pickSheet').showModal();
	$('options').scrollTop = 0;
}
$('drinks').addEventListener('click', (e) => {
	const id = e.target.closest('[data-drink]')?.dataset.drink;
	if (!id) return;
	if (cart.length >= LIMITS.items) return toast(`One order can have up to ${LIMITS.items} drinks.`);
	const drink = byId(view.drinks, id);
	if (drink) openPick(defaults(drink), null);
});
$('pickAdd').addEventListener('click', () => {
	const item = tidy(options.draft());
	if (editing === null) cart.push(item);
	else cart[editing] = item;
	$('pickSheet').close();
	renderDrinks();
	renderCart();
	if (editing === null) replay(document.querySelector(`.drink[data-drink="${item.drink}"] .count`), 'pop');
	else $('cartSheet').showModal();
});

// ---------- Review and send ----------
function renderCart() {
	$('cart').innerHTML = cart
		.map(
			(it, i) => `<li>${drinkIcon(drinkFor(menu, it.drink), 58, { iced: !!it.iced })}<div data-edit="${i}"><b>${esc(itemTitle(it))}</b><span>${esc(describe(it))}</span></div><button type="button" data-rm="${i}" aria-label="Remove ${esc(itemTitle(it))}">×</button></li>`,
		)
		.join('');
	updateSend();
}
let sending = false;
function updateSend() {
	$('send').disabled = sending || !open || !cart.length || !$('name').value.trim();
	$('send').textContent = sending ? 'Sending…' : open ? 'Send order' : 'Phone orders are closed';
}
$('name').addEventListener('input', updateSend);
$('review').addEventListener('click', () => {
	renderCart();
	checkOpen();
	$('cartSheet').showModal();
});
$('cart').addEventListener('click', (e) => {
	const rm = e.target.closest('[data-rm]');
	if (rm) {
		cart.splice(Number(rm.dataset.rm), 1);
		renderCart();
		renderDrinks();
		if (!cart.length) $('cartSheet').close();
		return;
	}
	const edit = e.target.closest('[data-edit]');
	if (edit) {
		$('cartSheet').close();
		openPick(cart[Number(edit.dataset.edit)], Number(edit.dataset.edit));
	}
});

$('cartForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const name = $('name').value.replace(/\s+/g, ' ').trim();
	if (!name || !cart.length || sending) return;
	localStorage.setItem(NAME_KEY, name);
	sending = true;
	updateSend();
	try {
		const payload = { at, name, items: cart };
		const res = await fetch('/api/orders', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-device': device },
			body: JSON.stringify({ ...payload, key: sendKey(payload) }),
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) {
			if (res.status === 409) {
				open = false;
				$('closed').hidden = false;
			}
			if (res.status === 422 || res.status === 404) checkOpen(); // something ran out: fetch the menu again
			throw new Error(data.error ?? 'That didn’t go through. Please try again.');
		}
		localStorage.removeItem(SENDING_KEY);
		remember({ id: data.id, name: data.name, items: data.items, status: data.status, at: Date.now() });
		cart.length = 0;
		$('name').blur();
		$('cartSheet').close();
		renderDrinks();
		follow(data.id);
	} catch (err) {
		toast(err instanceof TypeError ? 'No connection. Check your Wi-Fi and try again.' : err.message, { ms: 4500 });
	} finally {
		sending = false;
		updateSend();
	}
});

// ---------- My orders (kept on this phone for a few hours) ----------
function mine() {
	try {
		const list = JSON.parse(localStorage.getItem(MINE_KEY) ?? '[]');
		return list.filter((o) => Date.now() - o.at < MINE_FOR_MS);
	} catch {
		return [];
	}
}
function remember(order) {
	const list = mine().filter((o) => o.id !== order.id);
	list.push(order);
	localStorage.setItem(MINE_KEY, JSON.stringify(list.slice(-5)));
}
function renderMine() {
	const live = mine().filter((o) => o.status !== 'cancelled' && o.status !== 'gone');
	const last = live.at(-1);
	$('mine').hidden = !last;
	if (last) $('mine').textContent = last.status === 'ready' ? `${last.name}, your order is ready ›` : `Follow your order (${label(last.status)}) ›`;
}
$('mine').addEventListener('click', () => {
	const last = mine().at(-1);
	if (last) follow(last.id);
});

// ---------- Follow an order ----------
const label = (s) => ({ new: 'received', making: 'brewing', ready: 'ready', cancelled: 'cancelled' })[s] ?? s;
const ART = {
	// The cup mark on its own; the cube drops in as the order is received, steam rises while it's brewing.
	new: () => CUP_MARK,
	making: () => `${CUP_MARK}<svg class="track-steam" viewBox="0 0 40 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path class="steam" d="M10 22c-4-5 4-8 0-14"/><path class="steam" d="M20 22c-4-5 4-8 0-14"/><path class="steam" d="M30 22c-4-5 4-8 0-14"/></svg>`,
	ready: () => CUP_MARK,
	cancelled: () => CUP_MARK,
};
const KICKER = {
	new: 'Order received',
	making: 'He’s brewing it now',
	ready: 'Ready! Come and grab it',
	cancelled: 'This order was cancelled',
};
const NOTE = {
	new: 'Keep this page open. It updates by itself.',
	making: 'Keep this page open. It updates by itself.',
	ready: 'Enjoy! Say hi to the barista.',
	cancelled: 'Please check with the barista at the coffee cart.',
};

let following = null;
let pollTimer = null;
let shown = null;
let trackLoader = null; // the latte-art loader while an order is on its way

function renderTrack(order) {
	const s = order.status;
	const changed = shown !== s;
	shown = s;
	$('track').dataset.status = s;
	$('trackName').textContent = order.name;
	$('trackKicker').textContent = KICKER[s] ?? '';
	$('trackNote').textContent = NOTE[s] ?? '';
	const at = ['new', 'making', 'ready'].indexOf(s);
	for (const li of $('steps').children) {
		const i = ['new', 'making', 'ready'].indexOf(li.dataset.step);
		li.classList.toggle('done', at >= 0 && i <= at);
		li.classList.toggle('now', i === at);
	}
	$('trackItems').innerHTML = order.items.map((it) => `<li>${drinkIcon(drinkFor(menu, it.drink), 52, { iced: !!it.iced, mood: s === 'ready' ? 'happy' : undefined })}<span><b>${esc(itemTitle(it))}</b>${describe(it) ? `<small>${esc(describe(it))}</small>` : ''}</span></li>`).join('');
	if (changed) {
		// While it's on its way (received, brewing): the latte-art loader. Ready or cancelled: the still cup.
		const waiting = s === 'new' || s === 'making';
		if (waiting && !trackLoader) {
			$('trackArt').textContent = '';
			trackLoader = latteLoader($('trackArt'), 'Your coffee is on its way');
		} else if (!waiting) {
			trackLoader?.stop();
			trackLoader = null;
			$('trackArt').innerHTML = ART[s]?.() ?? CUP_MARK;
			replay($('trackArt'), s === 'ready' ? 'cheer' : 'drop');
		}
		if (s === 'ready') {
			navigator.vibrate?.([120, 80, 120]);
			chime();
			confetti();
		}
	}
}

function confetti() {
	if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
	const box = document.createElement('div');
	box.className = 'confetti';
	box.innerHTML = Array.from({ length: 26 }, (_, i) => {
		const x = (Math.random() * 2 - 1) * 46;
		const r = Math.round(Math.random() * 720 - 360);
		const d = 900 + Math.random() * 700;
		return `<i style="--x:${x}vw;--r:${r}deg;--d:${d}ms;--delay:${i * 18}ms" class="${i % 3 === 0 ? 'sq' : ''}"></i>`;
	}).join('');
	$('track').append(box);
	setTimeout(() => box.remove(), 2200);
}

async function poll() {
	clearTimeout(pollTimer);
	const id = following;
	if (!id) return;
	let settled = false;
	try {
		const res = await fetch(`/api/orders/${id}`, { cache: 'no-store' });
		if (res.status === 404) {
			update(id, { status: 'gone' });
			return closeTrack();
		}
		if (res.ok) {
			const data = await res.json();
			update(id, { status: data.status });
			if (following === id) renderTrack({ ...data, id });
			// Waiting on a drink while the barista's iPad is offline: say so (the order is safe and arrives when it's back).
			const quiet = data.cart === 'offline' && (data.status === 'new' || data.status === 'making');
			if (following === id) $('trackOffline').hidden = !quiet;
			settled = data.status === 'ready' || data.status === 'cancelled';
		}
	} catch {}
	// Keep watching, more slowly once settled: the barista can undo "ready" or restore a deleted order.
	if (following === id && !document.hidden) pollTimer = setTimeout(poll, settled ? POLL_SETTLED_MS : POLL_MS);
}
function update(id, patch) {
	const list = mine();
	const o = list.find((x) => x.id === id);
	if (!o) return;
	Object.assign(o, patch);
	localStorage.setItem(MINE_KEY, JSON.stringify(list));
}

function follow(id) {
	const o = mine().find((x) => x.id === id);
	if (!o) return;
	following = id;
	shown = null;
	renderTrack(o);
	$('track').hidden = false;
	$('page').hidden = true;
	$('bar').hidden = true;
	window.scrollTo(0, 0);
	poll();
}
function closeTrack() {
	following = null;
	clearTimeout(pollTimer);
	$('track').hidden = true;
	$('page').hidden = false;
	renderDrinks();
	renderMine();
	replay($('lockup'), 'drop');
}
$('newOrder').addEventListener('click', closeTrack);
document.addEventListener('visibilitychange', () => {
	if (document.hidden) return;
	if (following) poll();
	else checkOpen();
});

for (const d of document.querySelectorAll('dialog')) {
	d.addEventListener('click', (e) => {
		if (e.target === d || e.target.closest('[data-close]')) d.close();
	});
}

renderDrinks();
renderMine();
checkOpen();
// The barista can run out of something (or go offline) at any moment: look again every 15 s while browsing.
setInterval(() => !document.hidden && !following && !$('pickSheet').open && checkOpen(), 15000);
// Came back to the page with an order on the go: pick up where they left off.
const current = mine().filter((o) => o.status === 'new' || o.status === 'making').at(-1);
if (current) follow(current.id);
registerServiceWorker();
