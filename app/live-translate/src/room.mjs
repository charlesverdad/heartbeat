// One Durable Object per room (a fixed name such as "sydney"). The operator page is the single publisher;
// phones and FreeShow overlays are subscribers. Remote controls (an operator's phone, signed in through Access) press
// the operator page's buttons through the room: the sound and Azure stay on the operator's computer. Uses the WebSocket Hibernation API, so idle
// connections cost nothing and there is no wall-clock limit on how long a viewer stays connected.
// https://developers.cloudflare.com/durable-objects/best-practices/websockets/

import { DurableObject } from 'cloudflare:workers';
import { countLangs, parsePublisherMessage, parseRemoteMessage, parseViewerMessage, viewerLang } from './protocol.mjs';
import { STOP_GRACE_MS, cutoff, nextAlarm, purgeDue } from './retention.mjs';

const KEEP_CUES = 300; // history kept per channel (about an hour of sermon)
const SNAPSHOT_CUES = 40; // sent to a viewer when it (re)connects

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
		// Rooms written before retention existed may hold old lines and no alarm: clean up on first wake.
		ctx.blockConcurrencyWhile(() => this.expire(Date.now()));
	}

	/** Drops what is too old (or everything, once a Stop's grace is over), then sets the next alarm. */
	async expire(now) {
		if (purgeDue(now, this.getMeta('purgeAt', null))) {
			this.sql.exec(`DELETE FROM cues`);
			this.setMeta('interim', null);
			this.setMeta('purgeAt', null);
			this.broadcast({ t: 'clear' });
		} else {
			this.sql.exec(`DELETE FROM cues WHERE at < ?`, cutoff(now));
		}
		await this.schedule(now);
	}

	async schedule(now) {
		const oldest = this.sql.exec(`SELECT MIN(at) AS at FROM cues`).one().at;
		const when = nextAlarm(now, oldest ?? null, this.getMeta('purgeAt', null));
		if (when == null) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(when);
	}

	async alarm() {
		await this.expire(Date.now());
	}

	getMeta(k, def) {
		const row = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
		return row ? JSON.parse(row.v) : def;
	}

	setMeta(k, v) {
		this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v));
	}

	/** except: a publisher socket that is closing (still listed while its close handler runs). */
	status(except) {
		const s = this.getMeta('status', { live: false, hidden: false });
		return { t: 'status', live: s.live, hidden: s.hidden, pub: this.ctx.getWebSockets('pub').some((p) => p !== except), offer: this.getMeta('offer', null) };
	}

	snapshot() {
		const status = this.status();
		const cues = status.hidden
			? []
			: this.sql
					.exec(`SELECT id, seg, en, tr, at, src FROM cues WHERE at >= ? ORDER BY id DESC LIMIT ?`, cutoff(Date.now()), SNAPSHOT_CUES)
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

	/** Tell the operator page how many remote controls are open: it reports its state only while one is. */
	tellRemotes(except) {
		const data = JSON.stringify({ t: 'remotes', n: this.ctx.getWebSockets('ctl').filter((s) => s !== except).length });
		for (const ws of this.ctx.getWebSockets('pub')) {
			try {
				ws.send(data);
			} catch {}
		}
	}

	toRemotes(msg) {
		const data = JSON.stringify(msg);
		for (const ws of this.ctx.getWebSockets('ctl')) {
			try {
				ws.send(data);
			} catch {}
		}
	}

	/** Viewers and remote controls (which show the latest lines too). */
	broadcast(msg) {
		const data = JSON.stringify(msg);
		for (const ws of [...this.ctx.getWebSockets('sub'), ...this.ctx.getWebSockets('ctl')]) {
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
		const role = ['pub', 'ctl'].includes(params.get('role')) ? params.get('role') : 'sub';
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
		if (role === 'ctl') {
			server.serializeAttachment({ who: (params.get('who') || '').slice(0, 120) });
			server.send(JSON.stringify(this.snapshot()));
			if (this.opstate && this.ctx.getWebSockets('pub').length) server.send(JSON.stringify(this.opstate));
			this.tellRemotes(); // the operator page sends its state as soon as it hears a remote is open
		} else if (role === 'sub') {
			server.send(JSON.stringify(this.snapshot()));
			if (!preview) this.tellViewers();
		} else {
			this.broadcast({ ...this.status(), pub: true });
			this.tellViewers();
			this.tellRemotes();
			// Lines from earlier (kept for a while after a Stop): Start asks whether to clear them.
			const n = this.sql.exec(`SELECT COUNT(*) AS n FROM cues WHERE at >= ?`, cutoff(Date.now())).one().n;
			server.send(JSON.stringify({ t: 'history', n }));
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws, raw) {
		if (this.ctx.getTags(ws).includes('ctl')) {
			const m = parseRemoteMessage(typeof raw === 'string' ? raw : '');
			if (!m) return;
			const pubs = this.ctx.getWebSockets('pub').filter((p) => p.readyState === 1);
			if (!pubs.length) {
				ws.send(JSON.stringify({ t: 'ack', id: m.id, ok: false, error: 'The operator computer is not connected to this room.' }));
				return;
			}
			const by = ws.deserializeAttachment()?.who || '';
			for (const p of pubs) {
				try {
					p.send(JSON.stringify({ ...m, by }));
				} catch {}
			}
			return;
		}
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
		// For remote controls only: kept in memory (it is resent every second while a remote is open), never stored.
		if (msg.t === 'opstate') {
			this.opstate = msg;
			this.toRemotes(msg);
			return;
		}
		if (msg.t === 'ack') {
			this.toRemotes(msg);
			return;
		}
		const status = this.getMeta('status', { live: false, hidden: false });

		if (msg.t === 'status') {
			this.setMeta('status', { live: msg.live, hidden: msg.hidden });
			if (msg.hidden || !msg.live) this.setMeta('interim', null);
			// Stop: clear the room after a short grace. Start again before then: keep it.
			const now = Date.now();
			if (!msg.live && status.live) this.setMeta('purgeAt', now + STOP_GRACE_MS);
			if (msg.live) this.setMeta('purgeAt', null);
			await this.schedule(now);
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
			this.setMeta('purgeAt', null);
			await this.schedule(Date.now());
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
		this.sql.exec(`DELETE FROM cues WHERE id <= ? OR at < ?`, id - KEEP_CUES, cutoff(at));
		await this.schedule(at);
		this.setMeta('interim', null);
		this.broadcast({ t: 'final', id, seg: msg.seg, en: msg.en, tr: msg.tr, at, ...(msg.src ? { src: msg.src } : {}) });
	}

	async webSocketClose(ws, code, reason) {
		try {
			ws.close(code, reason);
		} catch {}
		this.gone(ws);
	}

	async webSocketError(ws) {
		this.gone(ws);
	}

	gone(ws) {
		const tags = this.ctx.getTags(ws);
		if (tags.includes('pub')) {
			// A replaced operator page closes after its successor connected: keep the successor's state.
			if (!this.ctx.getWebSockets('pub').some((p) => p !== ws)) this.opstate = null;
			this.broadcast(this.status(ws));
		} else if (tags.includes('ctl')) this.tellRemotes(ws);
		else this.tellViewers(ws);
	}
}
