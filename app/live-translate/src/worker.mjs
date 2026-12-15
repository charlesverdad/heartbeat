// Heartbeat live translation: Worker entry.
//
//   /                      home: choose what you are doing (public)
//   /operator              operator console (Cloudflare Access); /operator#zoom is its Zoom-class lens
//   /api/token             short-lived Azure Speech token for the operator's browser (Access)
//   /api/config            vocabulary + defaults for the operator page (Access)
//   /api/correct           LLM correction + translation of one settled sentence (Access)
//   /api/session           operator reports a session's audio time; returns usage and cost (Access)
//   /api/zoom              relay one caption to a Zoom meeting's caption API link (Access)
//   /api/lines             logged lines (raw Azure, AI-corrected, translations) for review (Access)
//   /api/usage             today's usage against the caps, and recent sessions with cost (Access)
//   /ws/pub/<room>         operator → room WebSocket (Access)
//   /operator/remote       remote control for a running operator page, from a phone (Access)
//   /api/rooms             each room's state, for the remote control's room list (Access)
//   /ws/pub/<room>/remote  remote control ↔ room WebSocket (Access); the room passes its presses to the operator page
//   /<room>                short link for the phone QR → /c/<room>
//   /c/<room>              phone view (public)
//   /o/<room>              transparent overlay for a FreeShow Website item (public)
//   /ws/sub/<room>         viewer WebSocket (public)
//   /guide                 how to set it up with FreeShow (public)
//
// Rooms are fixed names from the ROOMS var (e.g. "sydney,gold-coast,melbourne,test"), so the
// FreeShow overlay link and the phone QR never change from week to week.
//
// The Azure key never leaves the Worker: the browser gets a 10-minute authorization token.
// Spending caps (budget.mjs) are enforced here, before a token is issued or the LLM is called.

import { verifyAccess } from './access.mjs';
import { budgetStub } from './budget.mjs';
import { correctSentence, PREV_COUNT, worthCorrecting } from './correct.mjs';
import { checkZoomLink, isRoom, LANGS, MAX_TEXT, parseRooms, viewerLang, zoomCaptionUrl } from './protocol.mjs';
import vocab from './vocab.json';
import glossary from './glossary.json';

export { ChannelRoom } from './room.mjs';
export { Budget } from './budget.mjs';

const SECURITY_HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
};

const OVERLAY_OPTIONS = { lang: /^(vi|fa|zh-Hant|en)$/, lines: /^[1-6]$/, size: /^(?:[2-9]\d|1[0-5]\d|160)$/, pos: /^(top|bottom)$/, bg: /^[01]$/, en: /^[01]$/, interim: /^[01]$/, pair: /^[01]$/, hold: /^\d{1,3}$/ };

/** FreeShow overlay (plain-JSON .fsoverlay): one Website item covering the slide, pointing at /o/<room>. */
export function freeshowOverlay(url, room) {
	const q = new URLSearchParams({ lang: 'vi', lines: '2', size: '54' });
	for (const [k, re] of Object.entries(OVERLAY_OPTIONS)) {
		const v = url.searchParams.get(k);
		if (v !== null && re.test(v)) q.set(k, v);
	}
	const name = room.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
	const lang = q.get('lang');
	const overlay = {
		id: `live-translate-${room}-${lang}`,
		name: `Live translation (${lang}) · ${name}`,
		color: '#e5322d',
		category: null,
		items: [
			{
				id: 'live-translate-web',
				type: 'web',
				style: 'top:0px;left:0px;height:1080px;width:1920px;',
				web: { src: `${url.origin}/o/${room}?${q}`, noNavigation: true, zoom: 100 },
			},
		],
		modified: Date.now(),
	};
	return new Response(JSON.stringify({ overlay }, null, '\t'), {
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'content-disposition': `attachment; filename="live-translation-${room}-${lang}.fsoverlay"`,
			'cache-control': 'no-store',
		},
	});
}

function json(body, status = 200, extra = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra },
	});
}

async function asset(env, request, path, { frameable = false } = {}) {
	const url = new URL(request.url);
	url.pathname = path;
	const res = await env.ASSETS.fetch(new Request(url, request));
	const out = new Response(res.body, res);
	for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
	// The overlay is shown inside FreeShow's webview, so it may be framed; nothing else may.
	if (!frameable) out.headers.set('X-Frame-Options', 'DENY');
	out.headers.set('Cache-Control', 'no-cache');
	return out;
}

async function issueSpeechToken(env) {
	const region = env.AZURE_SPEECH_REGION;
	const res = await fetch(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
		method: 'POST',
		headers: { 'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY, 'Content-Length': '0' },
	});
	if (!res.ok) throw new Error(`Azure token request failed: ${res.status}`);
	return { token: await res.text(), region, expiresInSec: 600 };
}

function roomStub(env, room) {
	return env.CHANNELS.get(env.CHANNELS.idFromName(room));
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const path = url.pathname;
		const parts = path.split('/').filter(Boolean);
		const rooms = parseRooms(env.ROOMS);

		if (path === '/healthz') return json({ ok: true });
		if (path === '/guide' || path === '/guide/' || path === '/') {
			// The home page and the guide list each room's fixed links: hand them the room names.
			const page = await asset(env, request, path === '/' ? '/home.html' : '/guide.html');
			return new HTMLRewriter().on('head', { element: (el) => el.append(`<meta name="rooms" content="${rooms.join(',')}">`, { html: true }) }).transform(page);
		}
		if (parts.length === 1 && isRoom(parts[0], rooms)) return Response.redirect(`${url.origin}/c/${parts[0]}${url.search}`, 302);

		// ---- public: viewers ---------------------------------------------------
		if ((parts[0] === 'c' || parts[0] === 'o') && parts.length === 2) {
			if (!isRoom(parts[1], rooms)) return new Response('Not found', { status: 404 });
			return asset(env, request, parts[0] === 'c' ? '/view.html' : '/overlay.html', { frameable: parts[0] === 'o' });
		}
		// Camera with captions: a webcam picture with the room's captions on top, to share as a window in Zoom.
		if (parts[0] === 'cam' && parts.length === 2) {
			if (!isRoom(parts[1], rooms)) return new Response('Not found', { status: 404 });
			return asset(env, request, '/cam.html');
		}
		// A FreeShow overlay file for the room: Import → FreeShow Overlay File. Same options as /o/<room>.
		if (parts[0] === 'freeshow' && parts.length === 2 && parts[1].endsWith('.fsoverlay')) {
			const room = parts[1].slice(0, -'.fsoverlay'.length);
			if (!isRoom(room, rooms)) return new Response('Not found', { status: 404 });
			return freeshowOverlay(url, room);
		}
		if (parts[0] === 'ws' && parts[1] === 'sub' && parts.length === 3) {
			if (!isRoom(parts[2], rooms)) return new Response('Not found', { status: 404 });
			if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
			const u = new URL(request.url);
			// The operator's own preview frame says so: it must not count as someone watching.
			const sp = new URL(request.url).searchParams;
			const fwd = new URLSearchParams({ role: 'sub' });
			if (sp.get('preview') === '1') fwd.set('preview', '1');
			if (viewerLang(sp.get('lang'))) fwd.set('lang', sp.get('lang')); // counted per language
			u.search = `?${fwd}`;
			return roomStub(env, parts[2]).fetch(new Request(u, request));
		}

		// ---- operator: Cloudflare Access ----------------------------------------
		// /operator/remote and /ws/pub/<room>/remote sit under the Access application's /operator and /ws/pub paths.
		const needsAccess = path === '/operator' || path === '/operator/' || path === '/operator/remote' || path.startsWith('/api/') || (parts[0] === 'ws' && parts[1] === 'pub');
		if (needsAccess) {
			const who = await verifyAccess(request, env);
			if (!who) return json({ error: 'forbidden' }, 403);
			// The Access cookie is SameSite=None, so another site could make a signed-in operator's browser POST here
			// (CSRF) and spend Azure money. Browsers always send Origin on POST, including sendBeacon.
			if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
				return json({ error: 'bad origin' }, 403);
			}

			if (path === '/operator' || path === '/operator/') return asset(env, request, '/operator.html');
			if (path === '/operator/remote') return asset(env, request, '/remote.html');
			if (path === '/api/rooms' && request.method === 'GET') {
				const list = await Promise.all(
					rooms.map(async (room) => {
						const s = await roomStub(env, room).status().catch(() => null);
						return { room, pub: !!s?.pub, live: !!s?.live, hidden: !!s?.hidden };
					}),
				);
				return json({ rooms: list });
			}

			if (path === '/api/token' && request.method === 'POST') {
				if (!env.AZURE_SPEECH_KEY || !env.AZURE_SPEECH_REGION) return json({ error: 'Azure Speech is not configured' }, 503);
				const tb = await request.json().catch(() => ({}));
				const budget = await budgetStub(env).speech({ session: tb?.session, room: rooms.includes(tb?.room) ? tb.room : '', user: who.email });
				if (!budget.ok) return json({ error: `Today's limit of ${budget.speechCapMinutes} minutes of live translation is used up. It resets at midnight (Sydney).`, budget }, 429);
				try {
					return json({ ...(await issueSpeechToken(env)), budget });
				} catch (e) {
					await budgetStub(env).speechRelease({ session: tb?.session }); // nothing was issued: give the time back
					return json({ error: String(e.message || e) }, 502);
				}
			}
			if (path === '/api/correct' && request.method === 'POST') {
				if (!env.AZURE_OPENAI_KEY || !env.AZURE_OPENAI_ENDPOINT) return json({ skipped: 'not configured' });
				const body = await request.json().catch(() => null);
				const en = typeof body?.en === 'string' ? body.en.slice(0, MAX_TEXT) : '';
				const session = typeof body?.session === 'string' ? body.session : '';
				const asrTr = body?.tr && typeof body.tr === 'object' ? Object.fromEntries(Object.entries(body.tr).filter(([k, v]) => LANGS.includes(k) && typeof v === 'string').map(([k, v]) => [k, v.slice(0, MAX_TEXT)])) : null;
				const line = { session, room: rooms.includes(body?.room) ? body.room : '', seg: typeof body?.seg === 'string' ? body.seg.slice(0, 64) : '', asrEn: en, asrTr };
				const log = (extra) => budgetStub(env).logLine({ ...line, ...extra }).catch(() => {});
				if (body?.logOnly === true) {
					if (en.trim()) await log({ outcome: worthCorrecting(en) ? 'not corrected' : 'too short' });
					return json({ skipped: 'logged' });
				}
				// No speech, no LLM call: silence, "Mmm" and one-word fragments are passed through as they are.
				if (!worthCorrecting(en)) {
					await budgetStub(env).llmDone({ session: body?.session, skipped: true });
					if (en.trim()) await log({ outcome: 'too short' });
					return json({ skipped: 'too short' });
				}
				const budget = await budgetStub(env).llm({ session });
				if (!budget.ok) {
					await log({ outcome: 'daily limit' });
					return json({ skipped: 'daily limit', budget });
				}
				const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
				const input = {
					en,
					prev: Array.isArray(body.prev) ? body.prev.slice(-PREV_COUNT).map((s) => str(s, 1000)) : [],
					targets: Array.isArray(body.targets) ? [...new Set(body.targets.filter((t) => LANGS.includes(t)))].slice(0, 3) : ['vi'],
					passage: str(body.passage, 120),
					notes: str(body.notes, 500),
					carry: body.carry === true,
					// The operator's names for tonight first: the prompt keeps the first 120.
					names: [...new Set([...(Array.isArray(body.names) ? body.names.filter((n) => typeof n === 'string').map((n) => n.trim().slice(0, 60)).filter(Boolean).slice(0, 60) : []), ...vocab.phrases])],
					glossary,
				};
				try {
					const { result, promptTokens, completionTokens } = await correctSentence(env, input);
					await budgetStub(env).llmDone({ session, promptTokens, completionTokens, failed: !result });
					const model = env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5.4-mini';
					await log(result ? { en: result.en, tr: result.tr, parts: result.parts, prev: input.prev, outcome: result.drop ? 'dropped' : result.rest ? (result.parts.length ? 'corrected, end carried' : 'carried') : 'corrected', model } : { prev: input.prev, outcome: 'unusable answer', model });
					return json(result ? { ...result, model } : { skipped: 'unusable answer' });
				} catch (e) {
					await budgetStub(env).llmDone({ session, failed: true });
					await log({ prev: input.prev, outcome: `error: ${String(e.message || e).slice(0, 200)}` });
					return json({ skipped: String(e.message || e) });
				}
			}
			// Relay one caption to a Zoom meeting (its third-party caption API sends no CORS headers, so the page cannot).
			if (path === '/api/zoom' && request.method === 'POST') {
				const b = await request.json().catch(() => null);
				const target = zoomCaptionUrl(b?.url, b?.seq, b?.lang);
				const text = typeof b?.text === 'string' ? b.text.trim().slice(0, 1000) : '';
				if (!text) return json({ error: 'no caption text' }, 400);
				if (!target) return json({ error: `link refused: ${checkZoomLink(b?.url, b?.seq).problem}` }, 400);
				const res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: text, redirect: 'manual', signal: AbortSignal.timeout(8000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e.message || e) }));
				if (!res.ok) return json({ error: `Zoom ${res.status}: ${(await res.text()).slice(0, 120)}` }, 502);
				return json({ ok: true });
			}
			// Logged lines for accuracy review: ?room=sydney&since=<ms>&session=<id>
			if (path === '/api/lines' && request.method === 'GET') {
				const q = url.searchParams;
				return json({ lines: await budgetStub(env).lines({ session: q.get('session') || '', room: rooms.includes(q.get('room')) ? q.get('room') : '', since: Number(q.get('since')) || 0 }) });
			}
			if (path === '/api/usage' && request.method === 'GET') return json({ today: await budgetStub(env).usage(), sessions: await budgetStub(env).sessions(30) });
			if (path === '/api/session' && request.method === 'POST') {
				const b = await request.json().catch(() => null);
				if (!b) return json({ error: 'bad request' }, 400);
				const s = await budgetStub(env).report({ session: b.session, room: rooms.includes(b.room) ? b.room : '', user: who.email, audioSec: b.audioSec, segments: b.segments, ended: b.ended === true, stopReason: b.stopReason });
				if (b.ended === true || b.paused === true) await budgetStub(env).speechRelease({ session: b.session });
				return s ? json(s) : json({ error: 'bad session' }, 400);
			}
			if (path === '/api/config' && request.method === 'GET') {
				return json({
					user: who.email,
					phrases: vocab.phrases,
					rooms,
					customSpeechEndpointId: env.CUSTOM_SPEECH_ENDPOINT_ID || '',
				});
			}
			if (parts[0] === 'ws' && parts[1] === 'pub' && parts.length === 4 && parts[3] === 'remote') {
				if (!isRoom(parts[2], rooms)) return json({ error: 'unknown room' }, 400);
				// The same cross-site guard as the operator's socket: a remote presses the operator's buttons.
				if (request.headers.get('Origin') !== url.origin) return json({ error: 'bad origin' }, 403);
				if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
				const u = new URL(request.url);
				u.search = `?${new URLSearchParams({ role: 'ctl', who: who.email })}`;
				return roomStub(env, parts[2]).fetch(new Request(u, request));
			}
			if (parts[0] === 'ws' && parts[1] === 'pub' && parts.length === 3) {
				if (!isRoom(parts[2], rooms)) return json({ error: 'unknown room' }, 400);
				// Cross-site WebSocket hijacking guard: only our own operator page may publish.
				if (request.headers.get('Origin') !== url.origin) return json({ error: 'bad origin' }, 403);
				if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
				const u = new URL(request.url);
				u.search = '?role=pub';
				return roomStub(env, parts[2]).fetch(new Request(u, request));
			}
			return json({ error: 'not found' }, 404);
		}

		// Static files (scripts, styles, the SDK bundle). HTML pages are only served through the routes above.
		if (path.endsWith('.html')) return new Response('Not found', { status: 404 });
		return env.ASSETS.fetch(request);
	},
};
