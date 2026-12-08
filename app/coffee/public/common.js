// Shared by the iPad station and the phone order page: drink icons, toast, wake lock, service worker, chime.

// Line drawings of five vessels, each with a small face; the drink's tone fills the liquid.
// drinkIcon(drink, size, { mood: 'happy', iced: true }). CSS hooks live under "Drink faces" in app.css.
export function drinkIcon(drink, size = 72, { mood, iced } = {}) {
	const t = drink.tone || '#B98A5E';
	const stroke = '#17120e';
	const foam = drink.milk === 'required' ? '#f6ecdf' : t;
	const icon = iced ? 'iced' : drink.icon;
	const happy = mood === 'happy';
	const s = `class="drink-icon${happy ? ' df-happy' : ''}" style="${blinkStyle(drink.id || drink.label || t)}" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
	const steam = (a, b, y) => `<path d="M${a} ${y}c0 3 3 3 3 6M${b} ${y - 1}c0 3 3 3 3 6" stroke-width="1.8" class="steam"/>`;
	let body;
	switch (icon) {
		case 'glass':
			body = `<path d="M20 10h24l-3 46H23z" fill="#fff"/><path d="M21.2 26h21.6l-2 29H23.2z" fill="${t}" stroke="none"/><path d="M21 19h22l-.5 7H21.5z" fill="${foam}" stroke="none"/><path d="M20 10h24l-3 46H23z"/>${face(32, 38.5, t, 0.9)}`;
			break;
		case 'small':
			body = `<ellipse cx="30" cy="52" rx="20" ry="4" fill="#fff"/><path d="M18 30h24v10a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10z" fill="#fff"/><path d="M19.5 32.5h21v7a8.5 8.5 0 0 1-8.5 8.5h-4a8.5 8.5 0 0 1-8.5-8.5z" fill="${t}" stroke="none"/><path d="M18 30h24v10a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10z"/><path d="M42 33h3a4 4 0 0 1 0 8h-3.5"/>${face(30, 38.6, t, 0.92)}${steam(26, 33, 17)}`;
			break;
		case 'mug':
			body = `<path d="M14 18h30v28a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8z" fill="#fff"/><path d="M16.5 24h25v22a5.5 5.5 0 0 1-5.5 5.5H22a5.5 5.5 0 0 1-5.5-5.5z" fill="${t}" stroke="none"/><path d="M14 18h30v28a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8z"/><path d="M44 24h4a6 6 0 0 1 0 12h-4"/>${face(29, 36.5, t, 1.25)}${steam(24, 32, 7)}`;
			break;
		case 'iced':
			body = `<path d="M16 10h32l-3.5 46h-25z" fill="#fff"/>`
				+ `<path d="M41 3.5l-3 22" stroke-width="5.4"/><path d="M41 3.5l-3 22" stroke="#fff" stroke-width="1.4"/>`
				+ `<path d="M17.3 22h29.4l-2.55 33.3h-24.3z" fill="${t}" stroke="none"/>`
				+ (drink.milk === 'required' ? `<path d="M17.3 22h29.4l-.4 5.5H17.7z" fill="${foam}" stroke="none" opacity=".9"/>` : '')
				+ `<rect x="20" y="16" width="9" height="9" rx="2" transform="rotate(-12 24.5 20.5)" fill="#fff" fill-opacity=".85" stroke-width="1.6"/><rect x="31" y="18" width="8" height="8" rx="2" transform="rotate(10 35 22)" fill="#fff" fill-opacity=".85" stroke-width="1.6"/>`
				+ `<path d="M16 10h32l-3.5 46h-25z"/>${face(31.5, 40, t, 1.1)}`;
			break;
		default: // cup and saucer
			body = `<ellipse cx="31" cy="53" rx="25" ry="5" fill="#fff"/><path d="M12 24h36v12a14 14 0 0 1-14 14h-8a14 14 0 0 1-14-14z" fill="#fff"/><path d="M14 26.5h32v9.5a11.5 11.5 0 0 1-11.5 11.5h-9A11.5 11.5 0 0 1 14 36z" fill="${t}" stroke="none"/><ellipse cx="30" cy="27" rx="16" ry="2.6" fill="${foam}" stroke="none"/><path d="M12 24h36v12a14 14 0 0 1-14 14h-8a14 14 0 0 1-14-14z"/><path d="M48 28h3a5 5 0 0 1 0 10h-4"/>${face(30, 36, t, 1.2)}${steam(24, 32, 10)}`;
	}
	return `<svg ${s}><g class="df-body">${body}</g></svg>`;
}

// Relative luminance of a hex tone, 0 (black) to 1 (white).
function luminance(hex) {
	const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
	if (!m) return 0.4;
	let h = m[1];
	if (h.length === 3) h = h.replace(/./g, '$&$&');
	const [r, g, b] = [0, 2, 4].map((i) => {
		const c = parseInt(h.slice(i, i + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// A stable per-drink offset so a grid of icons never blinks in unison.
function blinkStyle(key) {
	let h = 0;
	for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	return `--blink-delay:-${((h % 47) / 10).toFixed(1)}s;--blink-dur:${(4.6 + (h % 13) / 5).toFixed(1)}s`;
}

// Two eyes, a tiny smile and blush, centred at (x, y); k scales it for smaller vessels.
function face(x, y, tone, k = 1) {
	const l = luminance(tone); // pick whichever ink contrasts more: #17120e is ~0.007, #fbf3e8 is ~0.9
	const ink = (l + 0.05) / 0.057 >= 0.95 / (l + 0.05) ? '#17120e' : '#fbf3e8';
	const d = 5.2 * k, r = 1.75 * k, ry = 2.05 * k, n = (v) => +v.toFixed(2);
	const ex = [n(x - d), n(x + d)];
	const eyes = ex.map((cx) => `<ellipse class="df-eye" cx="${cx}" cy="${y}" rx="${n(r)}" ry="${n(ry)}" fill="${ink}" stroke="none"/>`).join('');
	const shine = ex.map((cx) => `<circle cx="${n(cx + 0.65 * k)}" cy="${n(y - 0.85 * k)}" r="${n(0.5 * k)}" fill="${ink === '#17120e' ? '#fff' : tone}" stroke="none"/>`).join('');
	const arcs = ex.map((cx) => `<path d="M${n(cx - 2.1 * k)} ${n(y + 0.9 * k)}q${n(2.1 * k)} ${n(-3.2 * k)} ${n(4.2 * k)} 0"/>`).join('');
	const blush = ex.map((cx) => `<ellipse cx="${n(cx + (cx < x ? -2.6 : 2.6) * k)}" cy="${n(y + 3.4 * k)}" rx="${n(2.3 * k)}" ry="${n(1.3 * k)}"/>`).join('');
	const my = n(y + 2.6 * k), mw = n(1.7 * k);
	return `<g class="df-face${ink === '#17120e' ? '' : ' df-dark'}" stroke="${ink}" stroke-width="${n(1.5 * k)}">`
		+ `<g class="df-blush" fill="#ff8fa3" stroke="none">${blush}</g>`
		+ `<g class="df-eyes">${eyes}<g class="df-shine">${shine}</g></g>`
		+ `<g class="df-eyes-happy">${arcs}</g>`
		+ `<path class="df-mouth" d="M${n(x - mw)} ${my}q${mw} ${n(1.7 * k)} ${n(2 * mw)} 0"/>`
		+ `<path class="df-grin" d="M${n(x - 1.9 * k)} ${n(my - 0.3 * k)}h${n(3.8 * k)}a${n(1.9 * k)} ${n(1.9 * k)} 0 0 1 ${n(-3.8 * k)} 0z" fill="${ink}" stroke-width="${n(0.8 * k)}"/>`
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
