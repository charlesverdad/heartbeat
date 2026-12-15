// Messages between the operator page (publisher), the channel room and viewers.
// Pure functions only, so they can be unit-tested with node --test.
//
// publisher → room
//   { t: 'interim', seg, en, tr: { vi: '...' } }
//   { t: 'final',   seg, en, tr: { vi: '...' }, lagMs?, src? }   src: language spoken, if not English (two-way)
//   { t: 'status',  live: bool, hidden: bool }
//   { t: 'clear' }
//   { t: 'opstate', running, paused, hidden, ... }   for remote controls only (see cleanOpState)
//   { t: 'ack', id, ok, error }                       the answer to a remote control's command
// remote control (a phone, signed in like the operator) → room → publisher
//   { t: 'cmd', cmd: 'start'|'stop'|'hide'|'show'|'force'|'volume'|'clear', value?, clear?, id }
// room → publisher
//   { t: 'viewers', n, langs }   { t: 'remotes', n }   { t: 'history', n }   { t: 'cmd', cmd, value?, clear?, id, by }
// room → viewer
//   { t: 'snapshot', cues: [cue], interim: msg|null, status }
//   { t: 'interim', seg, en, tr }
//   { t: 'final', id, seg, en, tr, at }
//   { t: 'status', live, hidden, pub }
//   { t: 'clear' }

export const MAX_TEXT = 2000; // characters per field; a 70 s Azure segment is well under this
export const LANGS = ['vi', 'fa', 'zh-Hant', 'zh-Hans', 'ko', 'en'];
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// Paths that can never be room names (they are routes).
const RESERVED = new Set(['operator', 'api', 'ws', 'c', 'o', 'healthz', 'guide', 'vendor', 'freeshow']);

/** Rooms are fixed, durable names configured on the Worker (ROOMS="sydney,gold-coast,..."). */
export function parseRooms(value) {
	return [...new Set(String(value || '').split(',').map((s) => s.trim().toLowerCase()))].filter((s) => SLUG.test(s) && !RESERVED.has(s));
}

export function isRoom(s, rooms) {
	return typeof s === 'string' && SLUG.test(s) && rooms.includes(s);
}

function cleanText(v) {
	if (typeof v !== 'string') return null;
	// Strip control characters except ordinary whitespace; captions are rendered as text, never HTML.
	const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
	return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s;
}

function cleanTr(tr) {
	if (!tr || typeof tr !== 'object' || Array.isArray(tr)) return {};
	const out = {};
	for (const lang of LANGS) {
		const s = cleanText(tr[lang]);
		if (s) out[lang] = s;
	}
	return out;
}

function cleanSeg(v) {
	return typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : null;
}

/** Validate and normalise one publisher message. Returns null when it must be dropped. */
export function parsePublisherMessage(raw) {
	if (typeof raw !== 'string' || raw.length > 20000) return null;
	let m;
	try {
		m = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!m || typeof m !== 'object') return null;
	switch (m.t) {
		case 'interim':
		case 'final': {
			const seg = cleanSeg(m.seg);
			const en = cleanText(m.en);
			if (!seg || en === null) return null;
			const msg = { t: m.t, seg, en, tr: cleanTr(m.tr) };
			// Two-way Zoom: the language spoken, when it was not English (en then holds the English translation).
			if (typeof m.src === 'string' && m.src !== 'en' && LANGS.includes(m.src)) msg.src = m.src;
			if (m.t === 'final' && Number.isFinite(m.lagMs)) msg.lagMs = Math.max(0, Math.min(600000, Math.round(m.lagMs)));
			return msg;
		}
		case 'status':
			return { t: 'status', live: m.live === true, hidden: m.hidden === true };
		case 'clear':
			return { t: 'clear' };
		case 'opstate':
			return cleanOpState(m);
		case 'ack':
			return { t: 'ack', id: cleanId(m.id), ok: m.ok === true, error: short(m.error, 300) };
		case 'offer':
			// The languages the operator offers; viewers choose among them, and only languages someone watches are translated.
			return { t: 'offer', langs: Array.isArray(m.langs) ? LANGS.filter((l) => m.langs.includes(l) && l !== 'en') : [] };
		default:
			return null;
	}
}

function short(v, n) {
	const s = cleanText(v);
	return s ? s.slice(0, n) : '';
}

function cleanId(v) {
	return typeof v === 'string' && /^[\w-]{1,40}$/.test(v) ? v : '';
}

const finite = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);

/** The operator page's state, as a remote control shows it. Only these fields, each bounded. */
export function cleanOpState(m) {
	return {
		t: 'opstate',
		running: m.running === true,
		paused: m.paused === true,
		hidden: m.hidden === true,
		starting: m.starting === true,
		headline: short(m.headline, 200),
		state: short(m.state, 500),
		viewers: Number.isInteger(m.viewers) ? finite(m.viewers, 0, 100000) : null,
		volume: finite(m.volume, 0.05, 3) ?? 1,
		level: finite(m.level, -120, 0),
		input: short(m.input, 120),
		pair: short(m.pair, 80),
		langs: short(m.langs, 200),
		audio: ['ok', 'click', 'none'].includes(m.audio) ? m.audio : 'none',
		needs: short(m.needs, 300),
		history: Number.isInteger(m.history) ? finite(m.history, 0, 100000) : 0,
		note: short(m.note, 300),
		texts: cleanTexts(m.texts),
		controls: cleanControls(m.controls),
		mics: Array.isArray(m.mics)
			? m.mics.slice(0, 24).flatMap((o) => (o && typeof o.v === 'string' && o.v.length <= 200 ? [{ v: o.v, l: short(o.l, 120), off: o.off === true }] : []))
			: [],
	};
}

// The operator page's words a phone repeats (the same ids as on the operator page), and how long each may be.
export const REMOTE_TEXTS = {
	'ready-note': 300, 'sound-chip': 60, 'where-chip': 60, 'hw-sound': 120, 'hw-delay': 120, 'hw-delay-chip': 40, 'hw-net': 120, 'hw-net-chip': 40,
	'langs-watched': 200, 'now-tr': 800, 'now-en': 800, 'att-title': 120, 'att-text': 600, 'two-way-room-note': 400, 'mic-note': 400,
	lag50: 40, segs: 20, fixed: 20, viewers: 20,
};
function cleanTexts(t) {
	const out = {};
	if (!t || typeof t !== 'object') return out;
	for (const [k, n] of Object.entries(REMOTE_TEXTS)) if (typeof t[k] === 'string') out[k] = short(t[k], n);
	return out;
}

// The operator page's controls a phone may change: what each holds, and the longest text it takes.
export const REMOTE_CONTROLS = {
	'target:vi': 'bool', 'target:fa': 'bool', 'target:zh-Hant': 'bool',
	'dest:projector': 'bool', 'dest:phones': 'bool', 'dest:livestream': 'bool', 'dest:zoom': 'bool',
	'zoom-en': 'bool', 'two-way-room': 20, mic: 200, passage: 120, notes: 500, extra: 3000, fix: 60,
};
/** Text typed into a field: control characters out, the length kept to what the field takes (not trimmed: it is being typed). */
function field(v, n) {
	return typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, n) : null;
}
function cleanControls(c) {
	const out = {};
	if (!c || typeof c !== 'object') return out;
	for (const [k, kind] of Object.entries(REMOTE_CONTROLS)) {
		const x = c[k];
		if (!x || typeof x !== 'object') continue;
		const v = kind === 'bool' ? x.v === true : field(x.v, kind);
		if (v === null) continue;
		out[k] = { v, off: x.off === true, hid: x.hid === true };
		// A list's choices, with the words the operator page shows for them.
		if (k === 'two-way-room' && Array.isArray(x.opts))
			out[k].opts = x.opts.slice(0, 6).flatMap((o) => (o && typeof o.v === 'string' && o.v.length <= 20 ? [{ v: o.v, l: short(o.l, 80), off: o.off === true }] : []));
	}
	return out;
}

export const REMOTE_CMDS = ['start', 'stop', 'hide', 'show', 'force', 'volume', 'clear', 'set'];

/** The only message a remote control sends: one button press. */
export function parseRemoteMessage(raw) {
	if (typeof raw !== 'string' || raw.length > 8000) return null; // 3000 characters of names, JSON-escaped
	let m;
	try {
		m = JSON.parse(raw);
	} catch {
		return null;
	}
	if (m?.t !== 'cmd' || !REMOTE_CMDS.includes(m.cmd)) return null;
	if (m.cmd !== 'set' && raw.length > 500) return null;
	const id = cleanId(m.id);
	if (!id) return null;
	if (m.cmd === 'volume') {
		const v = finite(m.value, 0.05, 2);
		return v === null ? null : { t: 'cmd', cmd: 'volume', value: v, id };
	}
	// One of the operator page's controls: a switch takes true or false, a list or a field its text.
	if (m.cmd === 'set') {
		const kind = Object.hasOwn(REMOTE_CONTROLS, m.key) ? REMOTE_CONTROLS[m.key] : null;
		if (!kind) return null;
		if (kind === 'bool') return typeof m.value === 'boolean' ? { t: 'cmd', cmd: 'set', key: m.key, value: m.value, id } : null;
		if (typeof m.value !== 'string' || m.value.length > kind) return null;
		return { t: 'cmd', cmd: 'set', key: m.key, value: field(m.value, kind), id };
	}
	// Start, when the room holds lines from earlier: the phone asks first, then says whether to clear them.
	if (m.cmd === 'start' && typeof m.clear === 'boolean') return { t: 'cmd', cmd: 'start', clear: m.clear, id };
	return { t: 'cmd', cmd: m.cmd, id };
}

/** A language a viewer can ask for (English is the source and always there), or '' if it is not one. */
export function viewerLang(lang) {
	return LANGS.includes(lang) ? lang : '';
}

/** The only message a viewer sends: the language it is showing. */
export function parseViewerMessage(raw) {
	if (typeof raw !== 'string' || raw.length > 200) return null;
	try {
		const m = JSON.parse(raw);
		return m?.t === 'lang' && viewerLang(m.lang) ? { t: 'lang', lang: m.lang } : null;
	} catch {
		return null;
	}
}

/** Viewers per language, from the languages they report. */
export function countLangs(langs) {
	const out = {};
	for (const l of langs) if (l) out[l] = (out[l] || 0) + 1;
	return out;
}

/**
 * A Zoom meeting's caption link ("Copy the API token" in Zoom) with seq and lang added, or null if it is not one.
 * Only Zoom's own hosts and path: the Worker must never become a relay to anywhere else.
 */
export function zoomCaptionUrl(url, seq, lang) {
	const r = checkZoomLink(url, seq);
	if (r.problem) return null;
	r.url.searchParams.set('seq', String(seq));
	r.url.searchParams.set('lang', /^[a-z]{2}-[A-Z]{2}$/.test(lang || '') ? lang : 'en-US');
	return r.url.toString();
}

/** Why a pasted Zoom caption link is refused (never echoes the query: it holds the meeting's signature). */
export function checkZoomLink(url, seq) {
	let u;
	try {
		u = new URL(String(url || '').trim().replace(/^[<"'\s]+|[>"'\s]+$/g, ''));
	} catch {
		return { problem: 'it is not a web address' };
	}
	const where = `${u.protocol}//${u.hostname}${u.pathname}`;
	if (u.protocol !== 'https:') return { problem: `it is not https (${where})` };
	if (!/(^|\.)(zoom\.us|zoom\.com|zoomgov\.com)$/.test(u.hostname)) return { problem: `it is not a Zoom address (${where})` };
	if (!/^\/closedcaption\/?$/.test(u.pathname)) return { problem: `it is not Zoom's caption address (${where})` };
	if (u.username || u.password || (u.port && u.port !== '443')) return { problem: `unexpected address (${where})` };
	if (!Number.isInteger(seq) || seq < 1 || seq > 1e9) return { problem: `bad sequence number ${seq}` };
	return { url: u };
}
