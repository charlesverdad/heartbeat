// Messages between the operator page (publisher), the channel room and viewers.
// Pure functions only, so they can be unit-tested with node --test.
//
// publisher → room
//   { t: 'interim', seg, en, tr: { vi: '...' } }
//   { t: 'final',   seg, en, tr: { vi: '...' }, lagMs?, src? }   src: language spoken, if not English (two-way)
//   { t: 'status',  live: bool, hidden: bool }
//   { t: 'clear' }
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
		case 'offer':
			// The languages the operator offers; viewers choose among them, and only languages someone watches are translated.
			return { t: 'offer', langs: Array.isArray(m.langs) ? LANGS.filter((l) => m.langs.includes(l) && l !== 'en') : [] };
		default:
			return null;
	}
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
