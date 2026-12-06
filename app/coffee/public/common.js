// Shared by the iPad station and the phone order page: drink icons, toast, wake lock, service worker, chime.

// Line drawings of four vessels; the drink's tone fills the liquid.
export function drinkIcon(drink, size = 72) {
	const t = drink.tone;
	const stroke = '#17120e';
	const foam = drink.milk === 'required' ? '#f6ecdf' : t;
	const s = `width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
	switch (drink.icon) {
		case 'glass':
			return `<svg ${s}><path d="M20 10h24l-3 46H23z" fill="#fff"/><path d="M21.2 26h21.6l-2 29H23.2z" fill="${t}" stroke="none"/><path d="M21 19h22l-.5 7H21.5z" fill="${foam}" stroke="none"/><path d="M20 10h24l-3 46H23z"/></svg>`;
		case 'small':
			return `<svg ${s}><ellipse cx="30" cy="52" rx="20" ry="4" fill="#fff"/><path d="M18 30h24v10a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10z" fill="#fff"/><path d="M19.5 32.5h21v7a8.5 8.5 0 0 1-8.5 8.5h-4a8.5 8.5 0 0 1-8.5-8.5z" fill="${t}" stroke="none"/><path d="M18 30h24v10a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10z"/><path d="M42 33h3a4 4 0 0 1 0 8h-3.5"/><path d="M26 18c0 3 3 3 3 6M33 16c0 3 3 3 3 6" stroke-width="1.8" class="steam"/></svg>`;
		case 'mug':
			return `<svg ${s}><path d="M14 18h30v28a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8z" fill="#fff"/><path d="M16.5 24h25v22a5.5 5.5 0 0 1-5.5 5.5H22a5.5 5.5 0 0 1-5.5-5.5z" fill="${t}" stroke="none"/><path d="M14 18h30v28a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8z"/><path d="M44 24h4a6 6 0 0 1 0 12h-4"/><path d="M24 6c0 3 3 3 3 6M32 6c0 3 3 3 3 6" stroke-width="1.8" class="steam"/></svg>`;
		default: // cup and saucer
			return `<svg ${s}><ellipse cx="31" cy="53" rx="25" ry="5" fill="#fff"/><path d="M12 24h36v12a14 14 0 0 1-14 14h-8a14 14 0 0 1-14-14z" fill="#fff"/><path d="M14 26.5h32v9.5a11.5 11.5 0 0 1-11.5 11.5h-9A11.5 11.5 0 0 1 14 36z" fill="${t}" stroke="none"/><ellipse cx="30" cy="27" rx="16" ry="2.6" fill="${foam}" stroke="none"/><path d="M12 24h36v12a14 14 0 0 1-14 14h-8a14 14 0 0 1-14-14z"/><path d="M48 28h3a5 5 0 0 1 0 10h-4"/><path d="M24 10c0 3 3 3 3 6M32 9c0 3 3 3 3 6" stroke-width="1.8" class="steam"/></svg>`;
	}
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
		document.body.append(el);
	}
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
