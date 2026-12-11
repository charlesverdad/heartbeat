// In-memory D1 and R2 for tests: D1 over node:sqlite (same SQLite dialect as D1), R2 over a Map.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Workers' WebCrypto does MD5; Node's does not. Teach the test runtime the same.
const realDigest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (alg, data) => {
	if (String(alg?.name ?? alg).toUpperCase() !== 'MD5') return realDigest(alg, data);
	const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	const d = createHash('md5').update(u8).digest();
	return Promise.resolve(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
};

class Stmt {
	constructor(db, sql, args = []) {
		this.db = db;
		this.sql = sql;
		this.args = args;
	}
	bind(...args) {
		return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : a)));
	}
	_s() {
		return this.db.prepare(this.sql);
	}
	async first(col) {
		const row = this._s().get(...this.args);
		if (!row) return null;
		const o = { ...row };
		return col ? o[col] : o;
	}
	async all() {
		return { results: this._s().all(...this.args).map((r) => ({ ...r })), meta: {} };
	}
	async run() {
		if (/\breturning\b/i.test(this.sql)) {
			const rows = this._s().all(...this.args);
			return { results: rows, meta: { changes: rows.length } };
		}
		const r = this._s().run(...this.args);
		return { meta: { changes: Number(r.changes) } };
	}
}

export function fakeD1() {
	const db = new DatabaseSync(':memory:');
	const dir = new URL('../migrations/', import.meta.url);
	for (const f of readdirSync(dir).sort()) if (f.endsWith('.sql')) db.exec(readFileSync(new URL(f, dir), 'utf8'));
	let tail = Promise.resolve();
	async function batchNow(stmts) {
		db.exec('BEGIN');
		try {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			db.exec('COMMIT');
			return out;
		} catch (e) {
			db.exec('ROLLBACK');
			throw e;
		}
	}
	return {
		_db: db,
		prepare: (sql) => new Stmt(db, sql),
		// One transaction at a time, as D1 does (the fake shares one connection).
		batch(stmts) {
			const run = tail.then(() => batchNow(stmts));
			tail = run.catch(() => {});
			return run;
		},
	};
}

async function bytes(body) {
	if (body == null) return new Uint8Array();
	if (typeof body === 'string') return new TextEncoder().encode(body);
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	return new Uint8Array(await new Response(body).arrayBuffer());
}

export function fakeR2() {
	const store = new Map();
	const meta = new Map();
	const uploads = new Map();
	const obj = (key, data, range) => {
		let off = range?.offset ?? 0;
		let len = range?.length ?? data.length - off;
		if (range?.suffix !== undefined) (len = Math.min(range.suffix, data.length)), (off = data.length - len);
		if (off > data.length || (range && off === data.length && data.length > 0)) throw new Error('The requested range is not satisfiable (10039)');
		return { key, size: data.length, customMetadata: meta.get(key) || {}, range: range ? { offset: off, length: Math.min(len, data.length - off) } : undefined, body: new Response(data.slice(off, off + len)).body };
	};
	return {
		_store: store,
		_meta: meta,
		_uploads: uploads,
		async put(key, body, opts = {}) {
			const data = await bytes(body);
			store.set(key, data);
			meta.set(key, opts.customMetadata || {});
			return { key, size: data.length };
		},
		async head(key) {
			const d = store.get(key);
			return d ? { ...obj(key, d), body: undefined } : null;
		},
		async get(key, opts = {}) {
			const d = store.get(key);
			return d ? obj(key, d, opts.range) : null;
		},
		async delete(key) {
			for (const k of Array.isArray(key) ? key : [key]) {
				store.delete(k);
				meta.delete(k);
			}
		},
		// R2 list: keys under a prefix in order, paged by an opaque cursor (the index to resume from).
		async list({ prefix = '', cursor, limit = 1000 } = {}) {
			const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
			const from = cursor ? Number(cursor) : 0;
			const page = all.slice(from, from + limit);
			const truncated = from + limit < all.length;
			return { objects: page.map((key) => ({ key, size: store.get(key).length })), truncated, cursor: truncated ? String(from + limit) : undefined };
		},
		async createMultipartUpload(key, opts = {}) {
			const uploadId = 'u' + Math.random().toString(36).slice(2);
			uploads.set(uploadId, { key, parts: new Map(), customMetadata: opts.customMetadata });
			return { key, uploadId };
		},
		resumeMultipartUpload(key, uploadId) {
			const up = uploads.get(uploadId);
			// R2's error for an upload it no longer has (aborted, or expired by lifecycle).
			const alive = () => {
				if (!up) throw new Error('The specified multipart upload does not exist. (10024)');
				return up;
			};
			return {
				async uploadPart(n, body) {
					alive().parts.set(n, await bytes(body));
					return { partNumber: n, etag: 'e' + n };
				},
				async abort() {
					alive();
					uploads.delete(uploadId);
				},
				async complete(parts) {
					alive();
					const chunks = parts.sort((a, b) => a.partNumber - b.partNumber).map((p) => up.parts.get(p.partNumber));
					const total = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
					let o = 0;
					for (const c of chunks) total.set(c, o), (o += c.length);
					store.set(key, total);
					meta.set(key, up.customMetadata || {});
					uploads.delete(uploadId);
					return { key, size: total.length };
				},
			};
		},
	};
}

export const ORIGIN = 'https://live-translate.example';

export function env(extra = {}) {
	return { DB: fakeD1(), MEDIA: fakeR2(), DEV_NO_ACCESS: '1', ...extra };
}
