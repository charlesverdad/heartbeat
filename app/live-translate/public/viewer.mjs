// Shared by the phone view (/c/<channel>) and the FreeShow overlay (/o/<channel>).
// Keeps a WebSocket to the channel room, reconnects with backoff, and renders captions as text.

export const LANG_LABEL = { vi: 'Tiếng Việt', fa: 'فارسی', 'zh-Hant': '繁體中文', en: 'English' };
export const RTL = new Set(['fa']);

/** Text of a cue in the chosen language ('' when that language is missing). */
export function textFor(cue, lang) {
	if (!cue) return '';
	if (lang === 'en') return cue.en || '';
	return (cue.tr && cue.tr[lang]) || '';
}

/**
 * Break caption text into display lines of at most ~maxChars, preferring sentence ends, then clause
 * punctuation, then a word boundary (Azure segments can run 20 s or more for a run-on speaker).
 * Works for unspaced scripts too: with no space to break at, it cuts at maxChars.
 */
export function chunkText(text, maxChars) {
	const out = [];
	let rest = (text || '').replace(/\s+/g, ' ').trim();
	const min = Math.floor(maxChars * 0.4);
	while (rest.length > maxChars) {
		const win = rest.slice(0, maxChars + 1);
		let cut = -1;
		for (const re of [/[.!?\u3002\uff01\uff1f\u061f](\s|$)/g, /[,;:\u060c\u061b\uff0c\u3001\uff1b\uff1a](\s|$)/g]) {
			for (const m of win.matchAll(re)) if (m.index + 1 >= min) cut = m.index + 1;
			if (cut > 0) break;
		}
		if (cut < 0) {
			cut = win.lastIndexOf(' ');
			if (cut < min) cut = maxChars;
		}
		out.push(rest.slice(0, cut).trim());
		rest = rest.slice(cut).trim();
	}
	if (rest) out.push(rest);
	return out;
}

export function channelFromPath(pathname) {
	const id = pathname.split('/').filter(Boolean)[1] || '';
	return /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(id) ? id : null;
}

/**
 * Connect to a channel. handlers: onSnapshot, onInterim, onFinal, onStatus, onClear, onConn(state).
 * Returns { close() }.
 */
export function subscribe(channel, handlers, { preview = false, lang = '' } = {}) {
	let ws = null;
	let backoff = 500;
	let closed = false;
	let ping = null;
	let watchdog = null;

	const open = () => {
		const proto = location.protocol === 'https:' ? 'wss' : 'ws';
		const q = new URLSearchParams();
		if (preview) q.set('preview', '1');
		if (lang) q.set('lang', lang); // counted, so the operator translates only languages someone is reading
		ws = new WebSocket(`${proto}://${location.host}/ws/sub/${channel}${q.size ? `?${q}` : ''}`);
		handlers.onConn?.('connecting');
		const alive = () => {
			clearTimeout(watchdog);
			// No message or pong for 70 s: the socket is half-open (phone slept, Wi-Fi roamed).
			watchdog = setTimeout(() => ws && ws.close(), 70000);
		};
		const asked = lang;
		ws.onopen = () => {
			backoff = 500;
			if (lang !== asked) ws.send(JSON.stringify({ t: 'lang', lang })); // changed while connecting
			handlers.onConn?.('open');
			alive();
			clearInterval(ping);
			ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
		};
		ws.onmessage = (ev) => {
			alive();
			if (ev.data === 'pong') return;
			let m;
			try {
				m = JSON.parse(ev.data);
			} catch {
				return;
			}
			if (m.t === 'snapshot') handlers.onSnapshot?.(m);
			else if (m.t === 'interim') handlers.onInterim?.(m);
			else if (m.t === 'final') handlers.onFinal?.(m);
			else if (m.t === 'status') handlers.onStatus?.(m);
			else if (m.t === 'clear') handlers.onClear?.();
		};
		ws.onclose = () => {
			clearInterval(ping);
			clearTimeout(watchdog);
			if (closed) return;
			handlers.onConn?.('reconnecting');
			setTimeout(open, backoff + Math.random() * 500);
			backoff = Math.min(backoff * 2, 15000);
		};
		ws.onerror = () => {};
	};

	// Phones: reconnect at once when the page comes back to the foreground.
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible' && ws && ws.readyState > 1) {
			backoff = 500;
			open();
		}
	});
	// Leaving the page (or Chrome keeping it in the back/forward cache) closes the socket, so the operator
	// sees one viewer fewer and can pause Azure when nobody is left. Coming back reconnects.
	window.addEventListener('pagehide', () => {
		closed = true;
		ws?.close();
	});
	window.addEventListener('pageshow', (ev) => {
		if (!ev.persisted) return;
		closed = false;
		backoff = 500;
		open();
	});
	open();
	return {
		close() {
			closed = true;
			ws?.close();
		},
		/** Switch language: the room counts this viewer under the new one. */
		setLang(l) {
			lang = l;
			if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'lang', lang: l }));
		},
	};
}
