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
 * A phone line: { main, under }. `main` is the cue in the reader's language ('…' while missing); `under` the English
 * when "English under each line" is on (none for an English reader). Two-way needs nothing special: a sentence spoken
 * in the reader's language is its tr entry as said, with its English translation under; English speech the reverse.
 */
export function phoneLine(cue, lang, showEn = false) {
	return { main: textFor(cue, lang) || '…', under: showEn && lang !== 'en' ? cue?.en || '' : '' };
}

/**
 * What a projector (or livestream) overlay in `lang` shows for a cue: { text, lang, under, underLang }.
 * One-way, and English speech in two-way: the translation in `lang`, with the English (what was said) under it.
 * Two-way, a line spoken in the overlay's own language: the room heard it already, so it shows in English (its
 * translation), with what was said under it. `flip: false` (overlay `pair=0`) keeps every line in `lang`.
 * An overlay in English shows English for every line (a translation when the other language was spoken).
 */
export function overlayLine(cue, lang, { flip = true } = {}) {
	const said = cue?.src || 'en';
	if (flip && lang !== 'en' && said === lang && cue.en) return { text: cue.en, lang: 'en', under: textFor(cue, lang), underLang: lang };
	return { text: textFor(cue, lang), lang, under: lang === 'en' ? '' : cue?.en || '', underLang: 'en' };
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
	// Exactly one socket at a time. Phones wake, sleep and leave the page in any order. Before, a wake while the old
	// socket was still closing opened a second socket beside the first one's own reconnect, and every live socket
	// delivered every line (lines shown two or three times until a refresh). Now each handler belongs to one socket
	// and does nothing once a newer socket replaced it, and only one reconnect can be pending.
	let ws = null;
	let backoff = 500;
	let closed = false;
	let retry = null;
	// Ids of lines already handed on: a line is never delivered twice, whatever the connection does.
	const seen = new Set();

	const connect = () => {
		clearTimeout(retry);
		retry = null;
		if (closed || (ws && ws.readyState <= 1)) return; // connecting or open already
		open();
	};

	const open = () => {
		const proto = location.protocol === 'https:' ? 'wss' : 'ws';
		const q = new URLSearchParams();
		if (preview) q.set('preview', '1');
		if (lang) q.set('lang', lang); // counted, so the operator translates only languages someone is reading
		const sock = new WebSocket(`${proto}://${location.host}/ws/sub/${channel}${q.size ? `?${q}` : ''}`);
		ws = sock;
		let ping = null;
		let watchdog = null;
		const current = () => ws === sock;
		handlers.onConn?.('connecting');
		const alive = () => {
			clearTimeout(watchdog);
			// No message or pong for 70 s: the socket is half-open (phone slept, Wi-Fi roamed).
			watchdog = setTimeout(() => sock.close(), 70000);
		};
		const asked = lang;
		sock.onopen = () => {
			if (!current()) return sock.close();
			backoff = 500;
			if (lang !== asked) sock.send(JSON.stringify({ t: 'lang', lang })); // changed while connecting
			handlers.onConn?.('open');
			alive();
			ping = setInterval(() => sock.readyState === 1 && sock.send('ping'), 25000);
		};
		sock.onmessage = (ev) => {
			if (!current()) return sock.close();
			alive();
			if (ev.data === 'pong') return;
			let m;
			try {
				m = JSON.parse(ev.data);
			} catch {
				return;
			}
			if (m.t === 'snapshot') {
				seen.clear();
				for (const c of m.cues || []) seen.add(c.id);
				handlers.onSnapshot?.(m);
			} else if (m.t === 'final') {
				if (seen.has(m.id)) return;
				seen.add(m.id);
				if (seen.size > 600) seen.delete(seen.values().next().value);
				handlers.onFinal?.(m);
			} else if (m.t === 'interim') handlers.onInterim?.(m);
			else if (m.t === 'status') handlers.onStatus?.(m);
			else if (m.t === 'clear') {
				seen.clear();
				handlers.onClear?.();
			}
		};
		sock.onclose = () => {
			clearInterval(ping);
			clearTimeout(watchdog);
			if (!current() || closed) return; // replaced, or the page is leaving
			handlers.onConn?.('reconnecting');
			clearTimeout(retry);
			retry = setTimeout(connect, backoff + Math.random() * 500);
			backoff = Math.min(backoff * 2, 15000);
		};
		sock.onerror = () => {};
	};

	// Phones: reconnect at once when the page comes back to the foreground.
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState !== 'visible' || closed || !ws) return;
		if (ws.readyState === 2) ws = null; // still closing: give up on it (its handlers now do nothing)
		else if (ws.readyState <= 1) return;
		backoff = 500;
		connect();
	});
	// Leaving the page (or Chrome keeping it in the back/forward cache) closes the socket, so the operator
	// sees one viewer fewer and can pause Azure when nobody is left. Coming back reconnects.
	window.addEventListener('pagehide', () => {
		closed = true;
		clearTimeout(retry);
		ws?.close();
	});
	window.addEventListener('pageshow', (ev) => {
		if (!ev.persisted) return;
		closed = false;
		backoff = 500;
		connect();
	});
	open();
	return {
		close() {
			closed = true;
			clearTimeout(retry);
			ws?.close();
		},
		/** Switch language: the room counts this viewer under the new one. */
		setLang(l) {
			lang = l;
			if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'lang', lang: l }));
		},
	};
}
