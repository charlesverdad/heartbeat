// Shared by the iPad station and the phone order page: drink icons, toast, wake lock, service worker, chime.

// Sticker-style drawings of five vessels, each with a small face. Soft warm-brown outlines, cream ceramic,
// and a liquid whose shades (foam, crema, depth, highlight) are all derived from drink.tone, so a barista's
// custom tone looks as finished as the defaults.
// drinkIcon(drink, size, { mood: 'happy', iced: true }). CSS hooks live under "Drink faces" in app.css.
const LINE = '#4a2c1f'; // outline: a dark roast, never pure black
const INK = '#3a2216'; // face ink on light surfaces
const CREAM = '#fff7ec'; // face ink on dark liquid
const FOAM = '#fdf6ec';
let uid = 0; // gradient and clip ids must be unique per icon: many share one page

export function drinkIcon(drink, size = 72, { mood, iced } = {}) {
	const t = hex(drink.tone) || '#B98A5E';
	const milk = drink.milk === 'required';
	const icon = iced ? 'iced' : drink.icon;
	const happy = mood === 'happy';
	const id = `di${++uid}`;
	const c = {
		t,
		deep: mix(t, '#1c0d06', 0.38),
		light: mix(t, '#fff1dc', 0.32),
		crema: mix(t, '#f2cf98', 0.5),
		foam: mix(FOAM, t, 0.1),
		milky: mix(t, FOAM, 0.34),
	};
	const defs = [
		lin(`${id}c`, 1, 0, [[0, '#fffdf9'], [0.55, '#fbf4ea'], [1, '#ecdccb']]), // ceramic, lit from the left
		lin(`${id}m`, 1, 0, [[0, mix('#fffdf9', t, 0.1)], [0.55, mix('#fbf4ea', t, 0.16)], [1, mix('#ecdccb', t, 0.26)]]), // tinted mug glaze
		rad(`${id}s`, milk ? [[0, c.light], [0.75, c.t], [1, c.deep]] : [[0, c.crema], [0.55, mix(c.crema, c.t, 0.6)], [1, c.deep]]), // surface seen from above
		lin(`${id}l`, 0, 1, [[0, c.light], [0.45, c.t], [1, c.deep]]), // liquid seen through glass
	];
	const s = `class="drink-icon${happy ? ' df-happy' : ''}" style="${blinkStyle(drink.id || drink.label || t)}" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" stroke="${LINE}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
	const shadow = (rx, y = 58) => `<ellipse cx="32" cy="${y}" rx="${rx}" ry="2.6" fill="${LINE}" fill-opacity=".1" stroke="none"/>`;
	const steam = (y, a = 27, b = 37) => [a, b].map((x) => `<path class="steam" d="M${x} ${y}c-2.4-2.6 2.4-4.4 0-7.5" stroke="#bba796" stroke-width="2.2"/>`).join('');
	const handle = (d, w = 4.4) => `<path d="${d}" stroke-width="${w + 4}"/><path d="${d}" stroke="url(#${id}c)" stroke-width="${w}"/>`;
	const shine = (d, o = 0.9) => `<path d="${d}" stroke="#fff" stroke-width="2.2" stroke-opacity="${o}"/>`;
	const art = (x, y, k) => (milk ? `<path d="${HEART}" transform="translate(${x} ${y}) scale(${k} ${+(k * 0.62).toFixed(2)})" fill="${luminance(t) > 0.5 ? mix(t, '#6b3f26', 0.5) : c.foam}" stroke="none"/>` : ''); // cocoa-dusted on pale drinks
	let body;
	switch (icon) {
		case 'glass': {
			const g = 'M17 11h30l-3 41.5a4.5 4.5 0 0 1-4.5 4.2h-15a4.5 4.5 0 0 1-4.5-4.2z';
			body = shadow(15)
				+ `<clipPath id="${id}k"><path d="${g}"/></clipPath>`
				+ `<path d="${g}" fill="#fbf7f1"/>`
				+ `<g clip-path="url(#${id}k)" stroke="none">`
				+ `<path d="M10 24q5.5-1.6 11 0t11 0 11 0 11 0V60H10z" fill="url(#${id}l)"/>`
				+ (milk ? `<path d="M10 18q5.5-2 11 0t11 0 11 0 11 0v6.6q-5.5 1.6-11 0t-11 0-11 0-11 0z" fill="${c.milky}"/><path d="M10 11h44v8q-5.5-2-11 0t-11 0-11 0-11 0z" fill="${c.foam}"/><path d="M10 19q5.5-2 11 0t11 0 11 0 11 0" stroke="${mix(c.foam, t, 0.25)}" stroke-width="1.4" fill="none"/>`
					: `<path d="M10 22h44v3.4q-5.5-1.6-11 0t-11 0-11 0-11 0z" fill="${c.crema}"/>`)
				+ `<path d="M10 11h44v2.2H10z" fill="#fff" fill-opacity=".85"/>`
				+ `</g>`
				+ shine('M21.6 17l2 33', 0.55)
				+ `<path d="${g}"/>`
				+ face(32, 41, c.t, 1.05);
			break;
		}
		case 'iced': {
			const g = 'M14 15h36l-3.2 37.6a4.5 4.5 0 0 1-4.5 4.1H21.7a4.5 4.5 0 0 1-4.5-4.1z';
			body = shadow(17)
				+ `<path d="M43.5 3l-5 32" stroke-width="7.4"/><path d="M43.5 3l-5 32" stroke="#ef8f7a" stroke-width="3.4"/>`
				+ `<clipPath id="${id}k"><path d="${g}"/></clipPath>`
				+ `<path d="${g}" fill="#f7f4ef" fill-opacity=".9"/>`
				+ `<g clip-path="url(#${id}k)" stroke="none">`
				+ `<path d="M8 22q7-1.8 14 0t14 0 14 0 14 0V60H8z" fill="url(#${id}l)"/>`
				+ (milk ? `<path d="M8 22q7-1.8 14 0t14 0 14 0 14 0v5.5q-7 2.6-14 .6t-14 0-14 .2-14-.6z" fill="${c.milky}" fill-opacity=".95"/>` : '')
				+ `</g>`
				+ `<rect x="18.5" y="16.5" width="10" height="10" rx="2.6" transform="rotate(-12 23.5 21.5)" fill="#fff" fill-opacity=".8" stroke="#8a6a58" stroke-width="1.6"/>`
				+ `<rect x="30.5" y="18.5" width="9" height="9" rx="2.4" transform="rotate(14 35 23)" fill="#fff" fill-opacity=".8" stroke="#8a6a58" stroke-width="1.6"/>`
				+ `<path d="M20.5 19.5l1.8-.4M33 21.2l1.6.4" stroke="#fff" stroke-width="1.6"/>`
				+ shine('M18.6 31l1.5 19', 0.55)
				+ `<path d="${g}"/>`
				+ face(32, 42, c.t, 1.05);
			break;
		}
		case 'small': {
			const b = 'M19.5 34v6.5a12.5 11.5 0 0 0 25 0V34';
			body = shadow(19, 58)
				+ `<ellipse cx="32" cy="52" rx="19" ry="4.6" fill="url(#${id}c)"/><ellipse cx="32" cy="51.2" rx="10.5" ry="2" fill="#ecdccb" stroke="none"/>`
				+ handle('M44.5 37.5h1.6a3.6 3.6 0 0 1 0 7.2h-2.4', 3)
				+ `<path d="${b}z" fill="url(#${id}c)"/>`
				+ `<ellipse cx="32" cy="34" rx="12.5" ry="3.6" fill="url(#${id}c)"/><ellipse cx="32" cy="34.4" rx="10.2" ry="2.4" fill="url(#${id}s)" stroke="none"/>`
				+ art(32, 34.4, 0.7)
				+ shine('M22.6 39.5q.6 4 3 6.2')
				+ `<path d="${b}"/>`
				+ face(32, 43, '#fff', 0.88)
				+ steam(28, 28.5, 35.5);
			break;
		}
		case 'mug': {
			const b = 'M13 23v22.5a8.5 8.5 0 0 0 8.5 8.5h17a8.5 8.5 0 0 0 8.5-8.5V23';
			body = shadow(19)
				+ handle('M47 28.5h2.6a6.2 6.2 0 0 1 0 12.4H47')
				+ `<path d="${b}z" fill="url(#${id}m)"/>`
				+ `<ellipse cx="30" cy="23" rx="17" ry="4.4" fill="url(#${id}m)"/><ellipse cx="30" cy="23.5" rx="14.2" ry="2.9" fill="url(#${id}s)" stroke="none"/>`
				+ art(30, 23.4, 0.95)
				+ shine('M17.2 30v13')
				+ `<path d="${b}"/>`
				+ face(30, 38.5, '#fff', 1.12)
				+ steam(16, 25, 35);
			break;
		}
		default: { // cup and saucer
			const b = 'M11.5 27.5C11.5 41 19.5 50 31 50s19.5-9 19.5-22.5';
			body = shadow(23, 58.4)
				+ `<ellipse cx="31" cy="52.4" rx="24" ry="5.4" fill="url(#${id}c)"/><ellipse cx="31" cy="51.4" rx="14" ry="2.4" fill="#ecdccb" stroke="none"/>`
				+ handle('M49.6 31.2h1.4a5 5 0 0 1 0 10h-3.4', 3.4)
				+ `<path d="${b}z" fill="url(#${id}c)"/>`
				+ `<ellipse cx="31" cy="27.5" rx="19.5" ry="5" fill="url(#${id}c)"/><ellipse cx="31" cy="28" rx="16.6" ry="3.5" fill="url(#${id}s)" stroke="none"/>`
				+ art(31, 28, 1.05)
				+ shine('M15.6 33q1.2 6.2 5.4 10')
				+ `<path d="${b}"/>`
				+ face(31, 38.2, '#fff', 1.12)
				+ steam(20, 26, 36);
		}
	}
	return `<svg ${s}><defs>${defs.join('')}</defs><g class="df-body">${body}</g></svg>`;
}

// A heart of milk foam centred on 0,0, about 8 units wide; squashed per vessel to lie on the surface.
const HEART = 'M0 3.4C-4.8.4-5.4-2.8-2.9-3.9-1.5-4.5-.4-3.7 0-2.6.4-3.7 1.5-4.5 2.9-3.9 5.4-2.8 4.8.4 0 3.4z';

const stops = (s) => s.map(([o, col]) => `<stop offset="${o}" stop-color="${col}"/>`).join('');
const lin = (id, x2, y2, s) => `<linearGradient id="${id}" x2="${x2}" y2="${y2}">${stops(s)}</linearGradient>`;
const rad = (id, s) => `<radialGradient id="${id}" cx=".42" cy=".4" r=".7">${stops(s)}</radialGradient>`;

// Normalise a #rgb / #rrggbb tone to #rrggbb, or '' if it isn't one.
function hex(v) {
	const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(v || '').trim());
	if (!m) return '';
	const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
	return `#${h.toLowerCase()}`;
}
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// a blended toward b by w (0..1).
function mix(a, b, w) {
	const [x, y] = [rgb(a), rgb(b)];
	return `#${x.map((v, i) => Math.round(v + (y[i] - v) * w).toString(16).padStart(2, '0')).join('')}`;
}

// Relative luminance of a hex tone, 0 (black) to 1 (white).
function luminance(h) {
	return rgb(h).reduce((sum, v, i) => {
		const c = v / 255;
		return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	}, 0);
}

// A stable per-drink offset so a grid of icons never blinks in unison.
function blinkStyle(key) {
	let h = 0;
	for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	return `--blink-delay:-${((h % 47) / 10).toFixed(1)}s;--blink-dur:${(4.6 + (h % 13) / 5).toFixed(1)}s`;
}

// Two eyes, a tiny smile and blush, centred at (x, y) on a surface of colour `bg`; k scales it.
function face(x, y, bg, k = 1) {
	const l = luminance(bg);
	const dark = (l + 0.05) / (luminance(INK) + 0.05) < (luminance(CREAM) + 0.05) / (l + 0.05); // cream ink reads better
	const ink = dark ? CREAM : INK;
	const d = 6.2 * k, r = 2.8 * k, ry = 3.4 * k, n = (v) => +v.toFixed(2);
	const ex = [n(x - d), n(x + d)];
	const eyes = ex.map((cx) => `<ellipse class="df-eye" cx="${cx}" cy="${y}" rx="${n(r)}" ry="${n(ry)}" fill="${ink}" stroke="none"/>`).join('');
	const shine = ex.map((cx) => `<circle cx="${n(cx + 0.85 * k)}" cy="${n(y - 1.1 * k)}" r="${n(0.95 * k)}" fill="${dark ? bg : '#fff'}" stroke="none"/>`).join('');
	const arcs = ex.map((cx) => `<path d="M${n(cx - 2.7 * k)} ${n(y + 1.1 * k)}q${n(2.7 * k)} ${n(-4 * k)} ${n(5.4 * k)} 0"/>`).join('');
	const blush = ex.map((cx) => `<ellipse cx="${n(cx + (cx < x ? -2.6 : 2.6) * k)}" cy="${n(y + 4.4 * k)}" rx="${n(2.5 * k)}" ry="${n(1.45 * k)}"/>`).join('');
	const my = n(y + 3.6 * k), mw = n(1.8 * k);
	return `<g class="df-face${dark ? ' df-dark' : ''}" stroke="${ink}" stroke-width="${n(1.6 * k)}">`
		+ `<g class="df-blush" fill="#ff8a9b" stroke="none">${blush}</g>`
		+ `<g class="df-eyes" style="--look:${n(1.1 * k)}px">${eyes}<g class="df-shine">${shine}</g></g>`
		+ `<g class="df-eyes-happy">${arcs}</g>`
		+ `<path class="df-mouth" d="M${n(x - mw)} ${my}q${mw} ${n(1.8 * k)} ${n(2 * mw)} 0"/>`
		+ `<path class="df-grin" d="M${n(x - 2 * k)} ${n(my - 0.3 * k)}h${n(4 * k)}a${n(2 * k)} ${n(2 * k)} 0 0 1 ${n(-4 * k)} 0z" fill="${ink}" stroke-width="${n(0.8 * k)}"/>`
		+ `</g>`;
}

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A toast, optionally with one action (Undo). Returns nothing; a new toast replaces the old one.
let toastTimer;
export function toast(message, { action, onAction, ms = 3200 } = {}) {
	let el = document.querySelector('.toast');
	if (!el) {
		el = document.createElement('div');
		el.className = 'toast';
		el.setAttribute('role', 'status');
	}
	// Inside the open dialog, if any: the top layer would otherwise cover it with the backdrop.
	const host = [...document.querySelectorAll('dialog[open]')].pop() ?? document.body;
	if (el.parentElement !== host) host.append(el);
	el.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
	if (action) {
		el.querySelector('button').onclick = () => {
			el.classList.remove('show');
			onAction?.();
		};
	}
	el.classList.add('show');
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => el.classList.remove('show'), action ? Math.max(ms, 5000) : ms);
}

// Keep the iPad awake while the app is open (Safari 16.4+). Re-acquired when the page comes back.
export function stayAwake() {
	if (!('wakeLock' in navigator)) return;
	let lock;
	const get = async () => {
		if (lock && !lock.released) return;
		try {
			lock = await navigator.wakeLock.request('screen');
		} catch {}
	};
	document.addEventListener('visibilitychange', () => !document.hidden && get());
	document.addEventListener('pointerdown', get, { passive: true }); // Safari wants a gesture the first time
	get();
}

export function ago(ms, now = Date.now()) {
	const m = Math.floor(Math.max(0, now - ms) / 60000);
	if (m < 1) return 'now';
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const clock = (ms) => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));

// Offline support. sw.js takes over as soon as a new version is installed, but never reloads a page itself:
// the open page keeps running, and onUpdate(reload) lets the screen offer a reload when it suits.
export function registerServiceWorker(onUpdate) {
	if (!('serviceWorker' in navigator) || location.hostname === 'localhost') return;
	const hadController = !!navigator.serviceWorker.controller;
	navigator.serviceWorker.addEventListener('controllerchange', () => {
		if (hadController) onUpdate?.(() => location.reload());
	});
	navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((reg) => {
		// Long-running kiosk: look for a new version every 30 minutes and whenever the app comes back.
		setInterval(() => reg.update().catch(() => {}), 30 * 60000);
		document.addEventListener('visibilitychange', () => !document.hidden && reg.update().catch(() => {}));
	}, () => {});
}

// A soft two-note chime. iOS only plays audio after a tap, so the context is unlocked on the first one.
let audio;
document.addEventListener(
	'pointerdown',
	() => {
		if (audio) return;
		try {
			audio = new (window.AudioContext || window.webkitAudioContext)();
		} catch {}
	},
	{ passive: true },
);
export function chime() {
	if (!audio) return;
	audio.resume?.();
	const t = audio.currentTime;
	[784, 1175].forEach((f, i) => {
		const o = audio.createOscillator();
		const g = audio.createGain();
		o.type = 'sine';
		o.frequency.value = f;
		g.gain.setValueAtTime(0.0001, t + i * 0.14);
		g.gain.exponentialRampToValueAtTime(0.3, t + i * 0.14 + 0.02);
		g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.14 + 0.6);
		o.connect(g).connect(audio.destination);
		o.start(t + i * 0.14);
		o.stop(t + i * 0.14 + 0.65);
	});
}

// Play a CSS animation class again from the start.
export function replay(el, cls) {
	if (!el) return;
	el.classList.remove(cls);
	void el.offsetWidth;
	el.classList.add(cls);
}

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
