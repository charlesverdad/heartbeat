import { byId, itemTitle, itemMods, viewMenu, drinkFor, defaults, slugOf, CART_RE, RESERVED_CARTS } from './menu.js';
import { drinkIcon, esc, toast, stayAwake, ago, clock, registerServiceWorker, chime, replay, reducedMotion } from './common.js';
import { CUP_MARK } from './mark.js';
import { latteLoader } from './loader.js';
import { mountOptions, tidy } from './options.js';
import { createStore, toCSV } from './store.js';
import { createMenuStore } from './menustore.js';
import { mountMenuEditor } from './menuedit.js';
import { createSync } from './sync.js';
import { qrSVG } from './qr.js';

const $ = (id) => document.getElementById(id);
const LATE_MIN = 8;
const PIN_LEN = 6;
const TICK = '<svg class="tick" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';

const store = createStore(localStorage);
const menuStore = createMenuStore(localStorage);
let view = viewMenu(menuStore.get()); // what can be ordered right now
navigator.storage?.persist?.().catch(() => {});
window.addEventListener('storage', (e) => e.key?.startsWith('hbcoffee.orders') && store.reload());

const wordmark = (sub = 'Heartbeat coffee') => `${CUP_MARK}<span><b>Hebrews</b><small>${esc(sub)}</small></span>`;
// ---------- The on-screen keyboard ----------
// iPad Safari doesn't shrink the page for the keyboard: it slides the whole page up, taking the header and the
// corner QR card with it. Instead, while the keyboard is up, the page is sized to the part of the screen still
// visible, pinned to the top, so the name box sits just above the keyboard and nothing slides about.
const vv = window.visualViewport;
if (vv) {
	const fit = () => {
		const kb = window.innerHeight - vv.height > 120;
		document.body.classList.toggle('kb', kb);
		document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
		if (kb && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
		if (kb) document.activeElement?.scrollIntoView?.({ block: 'nearest' });
	};
	vv.addEventListener('resize', fit);
	vv.addEventListener('scroll', () => document.body.classList.contains('kb') && window.scrollY && window.scrollTo(0, 0));
	fit();
}

$('wordmark').innerHTML = wordmark();
$('posterMark').innerHTML = wordmark('Heartbeat Church');
// The welcome panel plays the latte-art loader; it pauses while the panel is hidden (a drink is being built).
const helloLoader = latteLoader($('helloMark'), 'Hebrews');
new MutationObserver(() => ($('hello').hidden ? helloLoader.stop() : helloLoader.replay())).observe($('hello'), { attributes: true, attributeFilter: ['hidden'] });
const dropMark = () => {
	replay($('wordmark'), 'drop');
	};
dropMark();

// ---------------- Views: ordering, or the barista panel sliding over it ----------------
// The panel opens under the header, so the Order | Barista switch is always in reach.
const barH = () => document.documentElement.style.setProperty('--bar-h', `${document.querySelector('.bar').offsetHeight}px`);
new ResizeObserver(barH).observe(document.querySelector('.bar'));
barH();
let showing = 'order';
function setView(next) {
	if (next === showing) return;
	showing = next;
	document.body.classList.add('barista-moving');
	document.body.classList.toggle('show-barista', next === 'barista');
	for (const b of document.querySelectorAll('.switcher [role=tab]')) b.setAttribute('aria-selected', String(b.dataset.view === next));
	const panel = $('barista');
	panel.toggleAttribute('inert', next !== 'barista');
	panel.setAttribute('aria-hidden', String(next !== 'barista'));
	$('orderView').toggleAttribute('inert', next === 'barista');
	$('scrim').hidden = false;
	if (next === 'barista') renderList(); // re-run the staggered entrance
	clearTimeout(setView.t);
	setView.t = setTimeout(() => {
		document.body.classList.remove('barista-moving');
		if (next !== 'barista') $('scrim').hidden = true;
	}, 600);
}
document.querySelector('.switcher').addEventListener('click', (e) => {
	const tab = e.target.closest('[data-view]');
	if (tab) setView(tab.dataset.view);
});
$('closeBarista').addEventListener('click', () => setView('order'));
$('scrim').addEventListener('click', () => setView('order'));

// ---------------- Build an order ----------------
const build = { tray: [], selected: null };
const options = mountOptions($('options'), (d) => renderHead(d));

function renderDrinks() {
	$('drinks').innerHTML = view.drinks.length
		? view.drinks
				.map(
					(d, i) =>
						`<button type="button" class="drink ${build.selected === d.id ? 'steamy' : ''}" style="--i:${i}" data-drink="${d.id}" aria-pressed="${build.selected === d.id}">${drinkIcon(d, 108)}<span>${esc(d.label)}</span></button>`,
				)
				.join('')
		: `<div class="empty">${CUP_MARK}<b>Nothing on the menu</b>Open Barista › Menu to switch some drinks on.</div>`;
}

function renderHead(draft) {
	if (!draft) return;
	const drink = byId(view.drinks, draft.drink);
	if (!drink) return;
	const mods = itemMods(draft).filter((m) => !(m.kind === 'milk' && m.id === 'full')).map((m) => m.label);
	const head = $('buildHead');
	const look = `${drink.id}${draft.iced ? ':iced' : ''}`;
	if (head.dataset.drink !== look) {
		head.dataset.drink = look;
		head.innerHTML = `<span class="steamy">${drinkIcon(drink, 104, { iced: !!draft.iced })}</span><div><h2>${esc(drink.label)}</h2><p id="headSummary"></p></div>`;
		replay(head, 'in');
	}
	$('headSummary').textContent = [itemTitle(draft), ...mods].join(' · ') + (draft.note ? ` · “${draft.note}”` : '');
}

function select(drinkId) {
	const drink = drinkId ? byId(view.drinks, drinkId) : null;
	drinkId = drink?.id ?? null;
	build.selected = drinkId;
	options.show(drink ? defaults(drink) : null, drink);
	[...$('options').children].forEach((el, i) => el.style.setProperty('--i', i));
	$('hello').hidden = !!drinkId;
	$('buildHead').hidden = !drinkId;
	if (drinkId) renderHead(options.draft());
	else delete $('buildHead').dataset.drink;
	$('hello').querySelector('p').textContent = build.tray.length ? 'Pick another drink, or add the order to the list.' : 'Pick a drink to start an order.';
	for (const b of $('drinks').children) {
		const on = b.dataset.drink === drinkId;
		b.setAttribute('aria-pressed', String(on));
		b.classList.toggle('steamy', on);
	}
	updateButtons();
}
$('drinks').addEventListener('click', (e) => {
	const id = e.target.closest('[data-drink]')?.dataset.drink;
	if (id) select(build.selected === id ? null : id);
});

function trayLabel(item) {
	const milk = itemMods(item).find((m) => m.kind === 'milk' && m.id !== 'full');
	return [itemTitle(item), milk?.label].filter(Boolean).join(' · ');
}
function renderTray() {
	$('tray').innerHTML = build.tray.map((it, i) => `<li>${esc(trayLabel(it))}<button type="button" data-untray="${i}" aria-label="Remove ${esc(itemTitle(it))}">×</button></li>`).join('');
	updateButtons();
}
$('tray').addEventListener('click', (e) => {
	const i = e.target.closest('[data-untray]')?.dataset.untray;
	if (i === undefined) return;
	build.tray.splice(Number(i), 1);
	renderTray();
	if (!build.selected) select(null);
});

const pendingItems = () => [...build.tray, ...(options.draft() ? [tidy(options.draft())] : [])];
function updateButtons() {
	$('another').disabled = !options.draft() || build.tray.length >= 7;
	$('add').disabled = !$('name').value.trim() || pendingItems().length === 0;
}
$('name').addEventListener('input', updateButtons);
$('another').addEventListener('click', () => {
	if (!options.draft()) return;
	build.tray.push(tidy(options.draft()));
	renderTray();
	select(null);
});

// The name flies from the Add button to the Barista tab, in an arc.
function fly(text, fromEl, toEl) {
	if (reducedMotion() || !fromEl || !toEl) return Promise.resolve();
	const a = fromEl.getBoundingClientRect();
	const b = toEl.getBoundingClientRect();
	const outer = document.createElement('div');
	outer.className = 'fly';
	outer.innerHTML = `<span>${esc(text)}</span>`;
	document.body.append(outer);
	const inner = outer.firstElementChild;
	const w = inner.offsetWidth;
	const h = inner.offsetHeight;
	const x0 = a.left + a.width / 2 - w / 2;
	const y0 = a.top + a.height / 2 - h / 2;
	const x1 = b.left + b.width / 2 - w / 2;
	const y1 = b.top + b.height / 2 - h / 2;
	const ms = 750;
	const ox = outer.animate([{ transform: `translateX(${x0}px)` }, { transform: `translateX(${x1}px)` }], { duration: ms, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
	inner.animate(
		[
			{ transform: `translateY(${y0}px) scale(1)` },
			{ transform: `translateY(${Math.min(y0, y1) - 120}px) scale(1.05)`, offset: 0.45 },
			{ transform: `translateY(${y1}px) scale(.35)`, opacity: 0.6 },
		],
		{ duration: ms, easing: 'cubic-bezier(.3,0,.5,1)', fill: 'forwards' },
	);
	return ox.finished.then(() => outer.remove(), () => outer.remove());
}

$('finish').addEventListener('submit', (e) => {
	e.preventDefault();
	const name = $('name').value.replace(/\s+/g, ' ').trim();
	const items = pendingItems();
	if (!name) return $('name').focus();
	if (!items.length) return toast('Pick a drink first.');
	const { order } = store.add({ name, items });
	fly(name, $('add'), document.querySelector('.switcher [data-view="barista"]')).then(() => replay($('badge'), 'bump'));
	dropMark();
	build.tray = [];
	renderTray();
	select(null);
	$('name').value = '';
	$('name').blur();
	updateButtons();
	toast(`${name} is on the list`, { action: 'Undo', onAction: () => store.remove(order.id) });
});

// ---------------- The barista list ----------------
function modsHTML(item) {
	// Full cream is the default: only a different milk earns a chip (in black, so it can't be missed).
	const chips = itemMods(item)
		.filter((m) => !(m.kind === 'milk' && m.id === 'full'))
		.map((m) =>
			m.kind === 'milk' ? `<span class="mod alt"><span class="milk-dot milk-${m.id}"></span>${esc(m.label)}</span>` : `<span class="mod ${m.kind}">${esc(m.label)}</span>`,
		);
	if (item.note) chips.push(`<span class="mod note">“${esc(item.note)}”</span>`);
	return chips.join('');
}

const seen = new Set();
function ticketHTML(o, i) {
	const late = (Date.now() - o.createdAt) / 60000 >= LATE_MIN;
	const fresh = !seen.has(o.id) && seen.size > 0;
	const lines = o.items
		.map(
			(it, n) => `<li><button type="button" class="line" role="checkbox" aria-checked="${!!it.done}" data-tick="${o.id}" data-i="${n}">
				<span class="check">${TICK}</span><span><span class="t">${esc(itemTitle(it))}</span><span class="m">${modsHTML(it)}</span></span></button></li>`,
		)
		.join('');
	const single = o.items.length === 1;
	return `<article class="ticket ${o.source === 'phone' ? 'phone' : ''} ${fresh ? 'new' : ''}" style="--i:${i}" data-id="${o.id}">
		<div class="ticket-head">
			${single ? '' : `<button type="button" class="tick-all" role="checkbox" aria-checked="false" data-tick-all="${o.id}" aria-label="All of ${esc(o.name)}’s order is done"><span class="check">${TICK}</span></button>`}
			<span class="who"><b>${esc(o.name)}</b><span class="no num">#${o.number}</span>${o.source === 'phone' ? '<span class="src">PHONE</span>' : ''}</span>
			<span class="age num ${late ? 'late' : ''}" data-since="${o.createdAt}">${ago(o.createdAt)}</span>
			<button type="button" class="x" data-del="${o.id}" aria-label="Delete ${esc(o.name)}’s order">×</button>
		</div>
		<ul>${lines}</ul>
	</article>`;
}

function renderList() {
	const today = store.todays();
	const open = today.filter((o) => !o.doneAt);
	const done = today.filter((o) => o.doneAt).sort((a, b) => b.doneAt - a.doneAt);
	const left = open.reduce((n, o) => n + o.items.filter((it) => !it.done).length, 0);
	$('count').textContent = open.length ? `${open.length} order${open.length > 1 ? 's' : ''} · ${left} drink${left === 1 ? '' : 's'} to go` : '';
	$('badge').textContent = open.length;
	$('badge').hidden = open.length === 0;
	$('todo').innerHTML = open.length
		? open.map(ticketHTML).join('')
		: `<div class="empty">${CUP_MARK}<b>Nothing brewing</b>${done.length ? `${done.length} order${done.length > 1 ? 's' : ''} done today.` : 'New orders land here.'}</div>`;
	for (const o of today) seen.add(o.id);
	if (!seen.size) seen.add('');
	$('doneCount').textContent = done.length || '';
	$('doneBox').hidden = done.length === 0;
	$('doneList').innerHTML = done
		.map((o) => `<li><span class="what"><b>${esc(o.name)}</b> · ${clock(o.doneAt)}<span>${esc(o.items.map(itemTitle).join(', '))}</span></span><button type="button" data-reopen="${o.id}">Undo</button></li>`)
		.join('');
}
store.subscribe(() => {
	renderList();
	sync.nudge();
});

function burst(el) {
	if (reducedMotion()) return;
	const b = document.createElement('span');
	b.className = 'burst';
	b.innerHTML = Array.from({ length: 7 }, (_, i) => `<i style="--a:${i * (360 / 7)}deg"></i>`).join('');
	el.append(b);
	setTimeout(() => b.remove(), 600);
}

// Tick a drink; when it finishes the order, the ticket celebrates and slides away before it moves to Done.
function tick(id, index) {
	const o = store.todays().find((x) => x.id === id);
	if (!o) return;
	const el = $('todo').querySelector(`.ticket[data-id="${CSS.escape(id)}"]`);
	const finishes = index === null ? true : !o.items[index].done && o.items.filter((it, i) => i !== index).every((it) => it.done);
	const commit = () => (index === null ? store.toggleOrder(id) : store.toggleItem(id, index));
	if (!el) return commit();
	const lines = index === null ? [...el.querySelectorAll('.line')] : [el.querySelectorAll('.line')[index]];
	for (const l of lines) {
		const on = index === null ? true : l.getAttribute('aria-checked') !== 'true';
		l.setAttribute('aria-checked', String(on));
		if (on) burst(l.querySelector('.check'));
	}
	if (finishes) {
		el.querySelector('.tick-all')?.setAttribute('aria-checked', 'true');
		setTimeout(() => el.classList.add('leaving'), 260);
		setTimeout(commit, reducedMotion() ? 0 : 760);
	} else commit();
}

$('todo').addEventListener('click', (e) => {
	const line = e.target.closest('[data-tick]');
	if (line) return tick(line.dataset.tick, Number(line.dataset.i));
	const all = e.target.closest('[data-tick-all]');
	if (all) return tick(all.dataset.tickAll, null);
	const del = e.target.closest('[data-del]');
	if (del) {
		const removed = store.remove(del.dataset.del);
		if (removed) toast(`Deleted ${removed.name}’s order`, { action: 'Undo', onAction: () => store.restore(removed) });
	}
});
$('doneList').addEventListener('click', (e) => {
	const id = e.target.closest('[data-reopen]')?.dataset.reopen;
	if (id) store.toggleOrder(id);
});

// Ages tick over without a re-render; the list starts afresh at Sydney midnight.
let lastDay = store.today();
setInterval(() => {
	if (store.today() !== lastDay) {
		lastDay = store.today();
		return renderList();
	}
	for (const el of document.querySelectorAll('.age[data-since]')) {
		const since = Number(el.dataset.since);
		el.textContent = ago(since);
		el.classList.toggle('late', (Date.now() - since) / 60000 >= LATE_MIN);
	}
}, 20000);

// ---------------- Phone orders: this iPad as a coffee cart ----------------
const sync = createSync({
	store,
	storage: localStorage,
	getMenu: () => menuStore.get(),
	onNew(orders) {
		chime();
		const names = orders.map((o) => o.name).join(', ');
		toast(`New phone order: ${names}`);
		replay($('badge'), 'bump');
	},
	onState: renderPhone,
});
function renderPhone(s = sync.state) {
	const t = $('phoneToggle');
	t.setAttribute('aria-checked', String(!!s.on));
	t.classList.toggle('offline', !!s.on && s.online === false);
	$('phoneState').textContent = s.error
		? s.error
		: !s.station
			? 'Not set up. Tap to make this iPad the coffee cart for your location.'
			: !s.on
				? 'Off. Turn on to take orders from the QR poster.'
				: s.online === false
					? 'Can’t reach the server. Retrying…'
					: 'Open. Orders from phones appear here.';
	$('cartBtn').hidden = !s.station;
	renderDock(s);
	if (s.station) $('cartBtn').innerHTML = `<b>${esc(s.station.name)}</b> coffee cart · Settings`;
}
function phoneOn() {
	if (!sync.hasStation()) return openSetup();
	sync.start();
	toast(`${sync.station().name} is taking phone orders`);
}
$('phoneToggle').addEventListener('click', () => (sync.state.on ? sync.stop() : phoneOn()));

// ---------- PIN keypad: askPin resolves with the PIN once check() accepts it, or null if cancelled ----------
let entry = '';
let pinAsk = null; // { check, resolve }
$('keypad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'del']
	.map((k) => `<button type="button" data-k="${k}" class="${k.length > 1 ? 'fn' : ''}">${k === 'del' ? '⌫' : k === 'clear' ? 'Clear' : k}</button>`)
	.join('');
const dots = () => ($('pinDots').innerHTML = Array.from({ length: PIN_LEN }, (_, i) => `<i class="${i < entry.length ? 'on' : ''}"></i>`).join(''));
function askPin({ title, text, check = async () => true }) {
	pinAsk?.resolve(null);
	return new Promise((resolve) => {
		pinAsk = { check, resolve };
		entry = '';
		dots();
		$('pinTitle').textContent = title;
		$('pinText').textContent = text;
		if (!$('pinDialog').open) $('pinDialog').showModal();
		else replay($('pinDialog'), 'swap');
	});
}
$('pinDialog').addEventListener('close', () => {
	pinAsk?.resolve(null);
	pinAsk = null;
});
$('keypad').addEventListener('click', async (e) => {
	const k = e.target.closest('[data-k]')?.dataset.k;
	if (!k || !pinAsk) return;
	if (k === 'del') entry = entry.slice(0, -1);
	else if (k === 'clear') entry = '';
	else if (entry.length < PIN_LEN) entry += k;
	dots();
	if (entry.length < PIN_LEN) return;
	const pin = entry;
	const ask = pinAsk;
	let verdict;
	try {
		verdict = await ask.check(pin);
	} catch (err) {
		verdict = err.message;
	}
	if (pinAsk !== ask) return;
	if (verdict === true) {
		pinAsk = null;
		ask.resolve(pin);
		return;
	}
	entry = '';
	replay($('pinDots'), 'shake');
	dots();
	if (verdict) $('pinText').textContent = verdict;
});
$('pinDialog').addEventListener('keydown', (e) => {
	if (/^[0-9]$/.test(e.key)) $('keypad').querySelector(`[data-k="${e.key}"]`).click();
	if (e.key === 'Backspace') $('keypad').querySelector('[data-k="del"]').click();
});
const closePin = () => $('pinDialog').open && $('pinDialog').close();

// 111111, 123456, 987654: too easy to guess (the server says the same).
function weakPin(pin) {
	const steps = new Set([...pin].slice(1).map((x, i) => Number(x) - Number(pin[i])));
	return steps.size === 1 && [0, 1, -1].includes([...steps][0]);
}
// A new PIN, typed twice.
async function chooseNewPin(title) {
	const pin = await askPin({
		title,
		text: '6 digits that other people won’t guess. You’ll need it to move this cart to another iPad.',
		check: async (p) => (weakPin(p) ? 'That one is too easy to guess. Try another.' : true),
	});
	if (!pin) return null;
	const again = await askPin({ title: 'Type it again', text: 'Just to be sure.', check: async (p) => (p === pin ? true : 'Those didn’t match. Type the same PIN again.') });
	return again;
}
const offline = (err) => (err.status ? err.message : 'Can’t reach the server. Check the Wi-Fi.');

// ---------- Setting up ----------
$('setupMark').innerHTML = CUP_MARK;
function openSetup() {
	$('setupForm').hidden = false;
	$('setupPick').hidden = true;
	$('cartName').value = '';
	replay($('setupMark'), 'drop');
	$('setupDialog').showModal();
	setTimeout(() => $('cartName').focus(), 80);
}
// The cart's web address comes from its name and never changes, so printed QR posters keep working.
const addrOf = (name) => `${location.host}/${slugOf(name)}`;
$('cartName').addEventListener('input', () => {
	const slug = slugOf($('cartName').value);
	$('cartAddr').hidden = !slug;
	$('cartAddr').innerHTML = `Its QR poster will link to <b>${esc(addrOf($('cartName').value))}</b>`;
});
$('setupForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const name = $('cartName').value.replace(/\s+/g, ' ').trim();
	const slug = slugOf(name);
	if (!name || !CART_RE.test(slug) || RESERVED_CARTS.has(slug)) {
		replay($('cartName'), 'shake');
		if (name) toast('Try another name, with some letters in it.');
		return $('cartName').focus();
	}
	// First come, first served: a name that's taken belongs to that cart.
	try {
		const { locations } = await (await fetch('/api/locations', { cache: 'no-store' })).json();
		if (locations.some((l) => l.id === slug)) {
			replay($('cartName'), 'shake');
			return toast(`“${name}” is already taken. If it’s yours, choose “Move it here”; otherwise pick another name.`, { ms: 6000 });
		}
	} catch {}
	$('setupDialog').close();
	// Only the church can make new coffee carts: ask for its setup code first.
	const code = await askPin({
		title: 'Church setup code',
		text: 'Ask the church office for the 6-digit code for new coffee carts.',
		check: async (c) => {
			try {
				await sync.checkCode(c);
				return true;
			} catch (err) {
				return offline(err);
			}
		},
	});
	if (!code) return;
	const pin = await chooseNewPin(`Barista PIN for ${name}`);
	if (!pin) return;
	try {
		await sync.create(name, pin, code);
		closePin();
		setView('barista');
		sync.start();
		toast(`${name} is set up and taking phone orders`);
		openPoster();
	} catch (err) {
		closePin();
		toast(offline(err), { ms: 5000 });
	}
});
let lost = false; // "Lost the PIN?": moving a cart here with the church setup code instead
$('setupLost').addEventListener('click', () => {
	lost = !lost;
	$('setupLost').setAttribute('aria-pressed', String(lost));
	$('setupLost').innerHTML = lost ? 'Using the church setup code. <b>Pick the cart.</b>' : 'Lost the PIN? <b>Use the church setup code</b>';
});
$('setupMove').addEventListener('click', async () => {
	lost = false;
	$('setupLost').setAttribute('aria-pressed', 'false');
	$('setupLost').innerHTML = 'Lost the PIN? <b>Use the church setup code</b>';
	$('setupForm').hidden = true;
	$('setupPick').hidden = false;
	$('cartList').innerHTML = '<li class="soft">Looking for coffee carts…</li>';
	try {
		const res = await fetch('/api/locations', { cache: 'no-store' });
		const { locations } = await res.json();
		$('cartList').innerHTML = locations.length
			? locations.map((l, i) => `<li style="--i:${i}"><button type="button" data-cart="${esc(l.id)}" data-name="${esc(l.name)}"><b>${esc(l.name)}</b><span>${l.open ? 'Taking phone orders now' : 'Phone orders off'}</span></button></li>`).join('')
			: '<li class="soft">No coffee carts yet. Go back and set this one up.</li>';
	} catch {
		$('cartList').innerHTML = '<li class="soft">Can’t reach the server. Check the Wi-Fi.</li>';
	}
});
$('setupBack').addEventListener('click', () => {
	$('setupForm').hidden = false;
	$('setupPick').hidden = true;
});
$('cartList').addEventListener('click', async (e) => {
	const b = e.target.closest('[data-cart]');
	if (!b) return;
	const { cart, name } = b.dataset;
	$('setupDialog').close();
	if (lost) return recoverCart(cart, name);
	let moved;
	const pin = await askPin({
		title: `Move ${name} here`,
		text: `Type ${name}’s barista PIN.`,
		check: async (p) => {
			try {
				moved = await sync.claim(cart, p);
				return true;
			} catch (err) {
				return err.status === 401 ? 'Wrong PIN. Try again.' : offline(err);
			}
		},
	});
	if (!pin) return;
	closePin();
	if (moved.menu) menuStore.replace(moved.menu); // the cart's menu comes with it
	setView('barista');
	sync.start();
	toast(`${name} now takes phone orders on this iPad`);
});

async function recoverCart(cart, name) {
	const code = await askPin({
		title: 'Church setup code',
		text: `Moves ${name} to this iPad with a new barista PIN.`,
		check: async (c) => {
			try {
				await sync.checkCode(c);
				return true;
			} catch (err) {
				return offline(err);
			}
		},
	});
	if (!code) return;
	const pin = await chooseNewPin(`New barista PIN for ${name}`);
	if (!pin) return;
	try {
		const moved = await sync.recover(cart, code, pin);
		closePin();
		if (moved.menu) menuStore.replace(moved.menu);
		setView('barista');
		sync.start();
		toast(`${name} now takes phone orders on this iPad`);
	} catch (err) {
		closePin();
		toast(offline(err), { ms: 5000 });
	}
}

// ---------- The cart's settings ----------
function openCart() {
	const s = sync.station();
	if (!s) return;
	$('cartTitle').textContent = s.name;
	$('renameInput').value = s.name;
	$('cartLink').textContent = orderURL().replace(/^https?:\/\//, '');
	$('pinShown').textContent = '••••••';
	$('showPin').hidden = !sync.pin();
	$('showPin').textContent = 'Show';
	$('cartDialog').showModal();
}
$('cartBtn').addEventListener('click', openCart);
$('cartPoster').addEventListener('click', () => {
	$('cartDialog').close();
	openPoster();
});
$('renameForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const name = $('renameInput').value.replace(/\s+/g, ' ').trim();
	if (!name || name === sync.station().name) return;
	try {
		await sync.rename(name);
		$('cartTitle').textContent = name;
		$('renameInput').blur();
		toast(`Renamed to ${name}`);
	} catch (err) {
		toast(offline(err));
	}
});
$('showPin').addEventListener('click', () => {
	const shown = $('showPin').textContent === 'Hide';
	$('pinShown').textContent = shown ? '••••••' : sync.pin();
	$('showPin').textContent = shown ? 'Show' : 'Hide';
});
$('changePin').addEventListener('click', async () => {
	$('cartDialog').close();
	const current = sync.pin() ?? (await askPin({ title: 'Current PIN', text: `Type ${sync.station().name}’s barista PIN.` }));
	if (!current) return;
	const next = await chooseNewPin('New barista PIN');
	if (!next) return;
	try {
		await sync.changePin(current, next);
		closePin();
		toast('The barista PIN is changed');
	} catch (err) {
		closePin();
		toast(err.status === 401 ? 'The current PIN was wrong, so nothing changed.' : offline(err), { ms: 5000 });
	}
});
$('removeCart').addEventListener('click', async () => {
	const name = sync.station().name;
	$('cartDialog').close();
	const pin = await askPin({
		title: `Remove ${name}?`,
		text: 'Phones can no longer order from it. Type the barista PIN to remove it.',
		check: async (p) => {
			try {
				await sync.remove(p);
				return true;
			} catch (err) {
				return err.status === 401 ? 'Wrong PIN. Try again.' : offline(err);
			}
		},
	});
	if (!pin) return;
	closePin();
	toast(`${name} was removed`);
});

// ---------------- Menu ----------------
const menuEditor = mountMenuEditor(menuStore);
$('menuBtn').addEventListener('click', () => menuEditor.open());
menuStore.subscribe((menu) => {
	view = viewMenu(menu);
	renderDrinks();
	// The drink being built is off the menu now: start again (the tray keeps what's already in it).
	if (build.selected && !byId(view.drinks, build.selected)) {
		select(null);
		toast('That drink just went off the menu');
	} else if (build.selected) {
		const keep = options.draft();
		const drink = byId(view.drinks, build.selected);
		options.show(keep, drink);
		renderHead(options.draft());
	}
	sync.nudge();
});

// ---------------- Dialogs ----------------
for (const d of document.querySelectorAll('dialog')) {
	d.addEventListener('click', (e) => {
		if (e.target === d || e.target.closest('[data-close]')) d.close();
	});
}

const orderURL = () => {
	const s = sync.station();
	return s ? `${location.origin}/${s.id}` : `${location.origin}/order`;
};
function openPoster() {
	const s = sync.station();
	const url = orderURL();
	$('posterQR').hidden = !s;
	$('posterURL').hidden = !s;
	if (s) {
		$('posterQR').innerHTML = qrSVG(url, { ecc: 'Q', label: `QR code for ${url}` });
		$('posterURL').textContent = url.replace(/^https?:\/\//, '');
	}
	$('posterMark').innerHTML = wordmark(s ? `Heartbeat Church · ${s.name}` : 'Heartbeat Church');
	$('posterOff').hidden = !!sync.state.on;
	$('posterOff').firstChild.textContent = s ? 'Phone orders are off. ' : 'This iPad isn’t set up for phone orders yet. ';
	$('posterOn').textContent = s ? 'Turn them on' : 'Set it up';
	replay($('posterMark'), 'drop');
	$('qrDialog').showModal();
}
$('showQR').addEventListener('click', openPoster);
$('qrDock').addEventListener('click', openPoster);

// The corner QR code: shown while phone orders are on, in both the order and barista views.
let dockURL = null;
function renderDock(s = sync.state) {
	const on = !!s.on && !!s.station;
	$('qrDock').hidden = !on;
	document.body.classList.toggle('qr-on', on);
	if (!on) return;
	const url = orderURL();
	if (url !== dockURL) {
		dockURL = url;
		$('qrDockCode').innerHTML = qrSVG(url, { ecc: 'M', label: `QR code for ${url}` });
	}
	$('qrDockName').textContent = `${s.station.name} coffee cart`;
}
$('posterOn').addEventListener('click', () => {
	$('qrDialog').close();
	setView('barista');
	phoneOn();
});
$('printQR').addEventListener('click', () => window.print());

function renderHistory() {
	const days = store.days();
	if (!days.length) return ($('historyBody').innerHTML = `<div class="empty">${CUP_MARK}<b>No orders yet</b>Orders show up here, day by day.</div>`);
	const fmt = new Intl.DateTimeFormat('en-AU', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
	$('historyBody').innerHTML = days
		.map((d, i) => {
			const counts = new Map();
			for (const o of d.orders) for (const it of o.items) {
				const label = it.label ?? drinkFor(menuStore.get(), it.drink).label;
				counts.set(label, (counts.get(label) ?? 0) + 1);
			}
			const totals = [...counts].sort((a, b) => b[1] - a[1]).map(([t, n]) => `<span>${n} ${esc(t)}</span>`).join('');
			const rows = d.orders
				.map((o) => `<li><span class="tm num">${clock(o.createdAt)}</span><span class="what"><b>${esc(o.name)}</b><span>${esc(o.items.map(itemTitle).join(', '))}</span></span><span class="st">${o.source === 'phone' ? 'Phone · ' : ''}${o.doneAt ? 'Done' : 'Not done'}</span></li>`)
				.join('');
			return `<details class="day" ${i === 0 ? 'open' : ''}><summary><b>${fmt.format(new Date(`${d.day}T00:00:00Z`))}</b><span class="num">${d.orders.length} orders · ${d.drinks} drinks</span></summary><div class="day-totals">${totals}</div><ul>${rows}</ul></details>`;
		})
		.join('');
}
$('history').addEventListener('click', () => {
	renderHistory();
	$('historyDialog').showModal();
});
$('export').addEventListener('click', () => {
	const csv = toCSV(store.all(), (it) => ({ title: itemTitle(it), mods: itemMods(it).map((m) => m.label).join(', ') }));
	const a = document.createElement('a');
	a.href = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv' }));
	a.download = `hebrews-${store.today()}.csv`;
	document.body.append(a);
	a.click();
	setTimeout(() => {
		URL.revokeObjectURL(a.href);
		a.remove();
	}, 1000);
});

// ---------------- Start ----------------
renderDrinks();
renderTray();
select(null);
renderList();
renderPhone();
sync.resume();
document.addEventListener('visibilitychange', () => !document.hidden && sync.resume());
window.addEventListener('online', () => sync.resume());
stayAwake();
registerServiceWorker((reload) => {
	$('update').hidden = false;
	$('updateBtn').onclick = reload;
});
