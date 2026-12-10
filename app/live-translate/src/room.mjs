// One Durable Object per room (a fixed name such as "sydney"). The operator page is the single publisher;
// phones and FreeShow overlays are subscribers. Uses the WebSocket Hibernation API, so idle
// connections cost nothing and there is no wall-clock limit on how long a viewer stays connected.
// https://developers.cloudflare.com/durable-objects/best-practices/websockets/

import { DurableObject } from 'cloudflare:workers';
import { countLangs, parsePublisherMessage, parseViewerMessage, viewerLang } from './protocol.mjs';

const KEEP_CUES = 300; // history kept per channel (about an hour of sermon)
const SNAPSHOT_CUES = 40; // sent to a viewer when it (re)connects
const CUE_TTL_MS = 6 * 60 * 60 * 1000; // history older than this is dropped on the next write

export class ChannelRoom extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS cues (id INTEGER PRIMARY KEY AUTOINCREMENT, seg TEXT, en TEXT, tr TEXT, at INTEGER)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
		// Two-way Zoom (2026-12): the language a line was spoken in, when not English. Rooms made before have no column.
		// 2026-12-10: the language a line was spoken in (two-way). Added only when missing, so any other failure shows.
		if (!this.sql.exec(`PRAGMA table_info(cues)`).toArray().some((c) => c.name === 'src')) this.sql.exec(`ALTER TABLE cues ADD COLUMN src TEXT`);
		// Keep-alive pings are answered at the edge without waking the object.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
	}

	getMeta(k, def) {
		const row = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
		return row ? JSON.parse(row.v) : def;
	}

	setMeta(k, v) {
		this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v));
	}

	status() {
		const s = this.getMeta('status', { live: false, hidden: false });
		return { t: 'status', live: s.live, hidden: s.hidden, pub: this.ctx.getWebSockets('pub').length > 0, offer: this.getMeta('offer', null) };
	}

	snapshot() {
		const status = this.status();
		const cues = status.hidden
			? []
			: this.sql
					.exec(`SELECT id, seg, en, tr, at, src FROM cues ORDER BY id DESC LIMIT ?`, SNAPSHOT_CUES)
					.toArray()
					.reverse()
					.map((r) => ({ id: r.id, seg: r.seg, en: r.en, tr: JSON.parse(r.tr), at: r.at, ...(r.src ? { src: r.src } : {}) }));
		const interim = status.hidden ? null : this.getMeta('interim', null);
		return { t: 'snapshot', cues, interim, status };
	}

	/** Phones and FreeShow overlays connected now (not the operator's preview). */
	viewers(except) {
		return this.ctx.getWebSockets('sub').filter((s) => s !== except && !this.ctx.getTags(s).includes('preview')).length;
	}

	/** Languages the viewers (not the operator's preview) are showing, one entry each. */
	viewerLangs(except) {
		return this.ctx
			.getWebSockets('sub')
			.filter((s) => s !== except && !this.ctx.getTags(s).includes('preview'))
			.map((s) => s.deserializeAttachment()?.lang || '');
	}

	/** Tell the operator how many are watching, and in which languages: with nobody watching it pauses Azure, and it
	 * translates only the languages someone is reading. */
	tellViewers(except) {
		const data = JSON.stringify({ t: 'viewers', n: this.viewers(except), langs: countLangs(this.viewerLangs(except)) });
		for (const ws of this.ctx.getWebSockets('pub')) {
			try {
				ws.send(data);
			} catch {}
		}
	}

	broadcast(msg) {
		const data = JSON.stringify(msg);
		for (const ws of this.ctx.getWebSockets('sub')) {
			try {
				ws.send(data);
			} catch {
				// A dead socket is cleaned up by webSocketClose/Error.
			}
		}
	}

	async fetch(request) {
		if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
		const params = new URL(request.url).searchParams;
		const role = params.get('role') === 'pub' ? 'pub' : 'sub';
		const { 0: client, 1: server } = new WebSocketPair();
		if (role === 'pub') {
			// One operator at a time: a new operator page replaces the old one (e.g. after a reload).
			for (const old of this.ctx.getWebSockets('pub')) {
				try {
					old.close(4000, 'replaced by a newer operator page');
				} catch {}
			}
		}
		const preview = role === 'sub' && params.get('preview') === '1';
		this.ctx.acceptWebSocket(server, preview ? [role, 'preview'] : [role]);
		if (role === 'sub') server.serializeAttachment({ lang: viewerLang(params.get('lang')) });
		if (role === 'sub') {
			server.send(JSON.stringify(this.snapshot()));
			if (!preview) this.tellViewers();
		} else {
			this.broadcast({ ...this.status(), pub: true });
			this.tellViewers();
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws, raw) {
		if (!this.ctx.getTags(ws).includes('pub')) {
			// A viewer only says which language it is showing now.
			const m = parseViewerMessage(typeof raw === 'string' ? raw : '');
			if (m) {
				ws.serializeAttachment({ lang: m.lang });
				if (!this.ctx.getTags(ws).includes('preview')) this.tellViewers();
			}
			return;
		}
		const msg = parsePublisherMessage(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
		if (!msg) return;
		const status = this.getMeta('status', { live: false, hidden: false });

		if (msg.t === 'status') {
			this.setMeta('status', { live: msg.live, hidden: msg.hidden });
			if (msg.hidden || !msg.live) this.setMeta('interim', null);
			this.broadcast(this.status());
			return;
		}
		if (msg.t === 'offer') {
			this.setMeta('offer', msg.langs);
			this.broadcast(this.status());
			return;
		}
		if (msg.t === 'clear') {
			this.sql.exec(`DELETE FROM cues`);
			this.setMeta('interim', null);
			this.broadcast({ t: 'clear' });
			return;
		}
		if (status.hidden) return; // the operator hid captions: nothing is stored or sent

		if (msg.t === 'interim') {
			this.setMeta('interim', msg);
			this.broadcast(msg);
			return;
		}
		// final
		const at = Date.now();
		this.sql.exec(`INSERT INTO cues (seg, en, tr, at, src) VALUES (?, ?, ?, ?, ?)`, msg.seg, msg.en, JSON.stringify(msg.tr), at, msg.src || null);
		const id = this.sql.exec(`SELECT last_insert_rowid() AS id`).one().id;
		this.sql.exec(`DELETE FROM cues WHERE id <= ? OR at < ?`, id - KEEP_CUES, at - CUE_TTL_MS);
		this.setMeta('interim', null);
		this.broadcast({ t: 'final', id, seg: msg.seg, en: msg.en, tr: msg.tr, at, ...(msg.src ? { src: msg.src } : {}) });
	}

	async webSocketClose(ws, code, reason) {
		try {
			ws.close(code, reason);
		} catch {}
		if (this.ctx.getTags(ws).includes('pub')) this.broadcast(this.status());
		else this.tellViewers(ws);
	}

	async webSocketError(ws) {
		if (this.ctx.getTags(ws).includes('pub')) this.broadcast(this.status());
		else this.tellViewers(ws);
	}
}
