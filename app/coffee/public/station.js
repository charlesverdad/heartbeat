import { DRINKS, byId, itemTitle, itemMods } from './menu.js';
import { drinkIcon, esc, toast, stayAwake, ago, clock, registerServiceWorker, chime, replay, reducedMotion } from './common.js';
import { CUP_MARK } from './mark.js';
import { mountOptions, defaults, tidy } from './options.js';
import { createStore, toCSV } from './store.js';
import { createSync } from './sync.js';
import { qrSVG } from './qr.js';

const $ = (id) => document.getElementById(id);
const LATE_MIN = 8;
const PIN_LEN = 6;
const TICK = '<svg class="tick" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';

const store = createStore(localStorage);
navigator.storage?.persist?.().catch(() => {});
window.addEventListener('storage', (e) => e.key?.startsWith('hbcoffee.orders') && store.reload());

const wordmark = (sub = 'Heartbeat coffee') => `${CUP_MARK}<span><b>Hebrews</b><small>${sub}</small></span>`;
$('wordmark').innerHTML = wordmark();
$('posterMark').innerHTML = wordmark('Heartbeat Church');
$('helloMark').innerHTML = CUP_MARK;
const dropMark = () => {
	replay($('wordmark'), 'drop');
	replay($('helloMark'), 'drop');
};
dropMark();

// ---------------- Views: ordering, or the barista panel sliding over it ----------------
// The panel opens under the header, so the Order | Barista switch is always in reach.
const barH = () => document.documentElement.style.setProperty('--bar-h', `${document.querySelector('.bar').offsetHeight}px`);
new ResizeObserver(barH).observe(document.querySelector('.bar'));
barH();
let view = 'order';
function setView(next) {
	if (next === view) return;
	view = next;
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
	$('drinks').innerHTML = DRINKS.map(
		(d, i) => `<button type="button" class="drink" style="--i:${i}" data-drink="${d.id}" aria-pressed="false">${drinkIcon(d, 64)}<span>${esc(d.label)}</span></button>`,
	).join('');
}

function renderHead(draft) {
	if (!draft) return;
	const drink = byId(DRINKS, draft.drink);
	const mods = itemMods(draft).filter((m) => !(m.kind === 'milk' && m.id === 'full')).map((m) => m.label);
	const head = $('buildHead');
	if (head.dataset.drink !== drink.id) {
		head.dataset.drink = drink.id;
		head.innerHTML = `<span class="steamy">${drinkIcon(drink, 72)}</span><div><h2>${esc(drink.label)}</h2><p id="headSummary"></p></div>`;
		replay(head, 'in');
	}
	$('headSummary').textContent = [itemTitle(draft), ...mods].join(' · ') + (draft.note ? ` · “${draft.note}”` : '');
}

function select(drinkId) {
	build.selected = drinkId;
	options.show(drinkId ? defaults(drinkId) : null);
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

// ---------------- Phone orders ----------------
const sync = createSync({
	store,
	storage: localStorage,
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
		: !s.on
			? 'Off. Turn on to take orders from the QR poster.'
			: s.online === false
				? 'Can’t reach the server. Retrying…'
				: 'Open. Orders from phones appear here.';
}
async function phoneOn() {
	if (sync.hasPin()) return sync.start();
	openPin();
}
$('phoneToggle').addEventListener('click', () => (sync.state.on ? sync.stop() : phoneOn()));

// PIN keypad
let entry = '';
$('keypad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'del']
	.map((k) => `<button type="button" data-k="${k}" class="${k.length > 1 ? 'fn' : ''}">${k === 'del' ? '⌫' : k === 'clear' ? 'Clear' : k}</button>`)
	.join('');
const dots = () => ($('pinDots').innerHTML = Array.from({ length: PIN_LEN }, (_, i) => `<i class="${i < entry.length ? 'on' : ''}"></i>`).join(''));
function openPin() {
	entry = '';
	dots();
	$('pinDialog').showModal();
}
$('keypad').addEventListener('click', async (e) => {
	const k = e.target.closest('[data-k]')?.dataset.k;
	if (!k) return;
	if (k === 'del') entry = entry.slice(0, -1);
	else if (k === 'clear') entry = '';
	else if (entry.length < PIN_LEN) entry += k;
	dots();
	if (entry.length < PIN_LEN) return;
	const pin = entry;
	entry = '';
	try {
		await sync.checkPin(pin);
		$('pinDialog').close();
		sync.start(pin);
		toast('Phone orders are open');
	} catch (err) {
		replay($('pinDots'), 'shake');
		dots();
		if (err.status && err.status !== 401) toast(err.message);
		else if (!err.status) toast('Can’t reach the server. Check the Wi-Fi.');
	}
});
$('pinDialog').addEventListener('keydown', (e) => {
	if (/^[0-9]$/.test(e.key)) $('keypad').querySelector(`[data-k="${e.key}"]`).click();
	if (e.key === 'Backspace') $('keypad').querySelector('[data-k="del"]').click();
});

// ---------------- Dialogs ----------------
for (const d of document.querySelectorAll('dialog')) {
	d.addEventListener('click', (e) => {
		if (e.target === d || e.target.closest('[data-close]')) d.close();
	});
}

const orderURL = `${location.origin}/order`;
function openPoster() {
	$('posterQR').innerHTML = qrSVG(orderURL, { ecc: 'Q', label: `QR code for ${orderURL}` });
	$('posterURL').textContent = orderURL.replace(/^https?:\/\//, '');
	$('posterOff').hidden = !!sync.state.on;
	replay($('posterMark'), 'drop');
	$('qrDialog').showModal();
}
$('showQR').addEventListener('click', openPoster);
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
				const label = byId(DRINKS, it.drink)?.label ?? it.drink;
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
