// Subtitle Studio: the /video part of the live-translation site.
//
// The Worker keeps jobs, edits and small files and serves the pages. All heavy work
// (fetching the recording, Whisper, translation, burning, Drive and YouTube delivery)
// happens on a runner: a daemon on a church Mac that polls /video/api/runner/*.
// See DESIGN.md and API.md.

import * as PAYLOAD from './payload.mjs';
import * as ENGINE from './server/engine.mjs';
import * as TASKS from './server/tasks.mjs';
import * as CHOICES from './server/choices.mjs';
import { verifyAccess } from './access.mjs';
import { HttpError, json, readJson, randomId, sha256hex, safeEqual, validateStyle, checkKey, YOUTUBE_ID, DRIVE_ID, LOCAL_ID } from './util.mjs';
import * as S from './store.mjs';
import * as RW from './rewind.mjs';
import * as D from './delivery.mjs';
import * as L from './limits.mjs';
import * as R from './runners.mjs';
import * as LLM from './llm.mjs';
import * as RET from './retention.mjs';
import * as PG from './progress.mjs';
import * as ASR from './asr.mjs';
import { MAC_APP_PREFIX, macAppVersion, macAppFilename } from './macapp.mjs';

const BASE = '/video';
const MAX_UPLOAD = 8 * 1024 ** 3;
const PART_SIZE = 64 * 1024 ** 2; // under the Worker request-body limit
const ONLINE_MS = R.ONLINE_MS;

export default {
	async fetch(request, env, ctx) {
		try {
			return await route(request, env, ctx);
		} catch (e) {
			if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
			console.error('unhandled', e?.stack || e);
			return json({ error: 'internal error' }, 500);
		}
	},
	// Cron Trigger (wrangler.jsonc triggers.crons): idle expiry and the retention purge run hourly,
	// also while no runner is online to send heartbeats.
	async scheduled(event, env, ctx) {
		await RET.sweep(env, Date.now(), L.expireIdle);
		await ENGINE.kick(env, ctx, Date.now(), { max: 20 }); // also restarts a server stage whose instance died
	},
};

export async function route(request, env, ctx, now = Date.now()) {
	const res = await routeOnly(request, env, ctx, now);
	// 0.6: a request may have moved a job into a server stage (a runner's report, Next, go back,
	// try again): start it now rather than at the next cron.
	if (ENGINE.thin(env) && request.method !== 'GET' && request.method !== 'HEAD' && res.status < 400) {
		const k = ENGINE.kick(env, ctx, now).catch((e) => console.error('kick', e?.message || e));
		if (ctx?.waitUntil) ctx.waitUntil(k);
		else await k;
	}
	return res;
}

async function routeOnly(request, env, ctx, now) {
	const url = new URL(request.url);
	let path = url.pathname;
	if (path !== BASE && !path.startsWith(BASE + '/')) throw new HttpError(404, 'not found');
	// The home page links to /video; the pages and their relative scripts live under /video/.
	if (path === BASE && (request.method === 'GET' || request.method === 'HEAD')) {
		return new Response(null, { status: 301, headers: { location: BASE + '/' + url.search } });
	}
	path = path.slice(BASE.length) || '/';

	// The runner area is the exact root and everything under it: runner token or 404, never the
	// Access JWT path (terraform bypasses Access for this prefix, so a JWT here proves nothing).
	if (path === '/api/runner' || path.startsWith('/api/runner/')) return runnerApi(request, env, path.slice('/api/runner'.length) || '/', now, ctx);

	const who = await verifyAccess(request, env);
	if (!who) throw new HttpError(401, 'sign in through Cloudflare Access');

	if (path.startsWith('/api/')) {
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			// Access cookies ride along on cross-site requests; a mutation must come from our own pages.
			const origin = request.headers.get('origin');
			if (!origin || origin !== url.origin) throw new HttpError(403, 'bad origin');
		}
		return pageApi(request, env, path.slice(4), who, now);
	}
	// The Mac app (scripts/build-mac-app.sh, uploaded by scripts/publish-mac-app.sh): too big for static
	// assets (25 MiB a file), so it lives in R2 under app/, which no retention rule touches.
	if (path === '/runner/SubtitleStudio.dmg' && (request.method === 'GET' || request.method === 'HEAD')) return serveMacApp(env, request);
	if (env.ASSETS) {
		// Pages: /video/ -> /video/index.html etc. Assets live under public/video/.
		const assetUrl = new URL(url);
		if (assetUrl.pathname.endsWith('/')) assetUrl.pathname += 'index.html';
		const res = await env.ASSETS.fetch(new Request(assetUrl, request));
		if (res.status !== 404) return path.startsWith('/runner/') ? downloadOf(res, path) : res;
	}
	throw new HttpError(404, 'not found');
}

const m = (path, re) => path.match(re);


/** The Mac app as one download: its parts, in order, streamed back to back. Whole file only (no ranges). */
async function serveMacApp(env, request) {
	const parts = [];
	let cursor;
	do {
		const page = await env.MEDIA.list({ prefix: MAC_APP_PREFIX, cursor });
		parts.push(...page.objects.filter((o) => /\.part\d{3}$/.test(o.key)));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (!parts.length) throw new HttpError(404, 'the Mac app has not been published yet');
	parts.sort((a, b) => (a.key < b.key ? -1 : 1));
	const length = parts.reduce((n, o) => n + o.size, 0);
	const version = await macAppVersion(env);
	const headers = {
		'content-type': 'application/x-apple-diskimage',
		'content-disposition': `attachment; filename="${macAppFilename(version)}"`,
		...(version ? { 'x-app-version': version } : {}),
		'content-length': String(length),
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
	};
	if (request.method === 'HEAD') return new Response(null, { headers });
	// eslint-disable-next-line no-undef
	const { readable, writable } = typeof FixedLengthStream === 'function' ? new FixedLengthStream(length) : new TransformStream();
	(async () => {
		for (const p of parts) {
			const obj = await env.MEDIA.get(p.key);
			if (!obj) throw new Error('a part of the Mac app went missing');
			await obj.body.pipeTo(writable, { preventClose: true });
		}
		await writable.close();
	})().catch((e) => writable.abort(e).catch(() => {}));
	return new Response(readable, { headers });
}

/** The installer and the runner bundle: a download, never cached, never sniffed into something else. */
function downloadOf(res, path) {
	const h = new Headers(res.headers);
	h.set('cache-control', 'no-store');
	h.set('x-content-type-options', 'nosniff');
	if (path.endsWith('.command')) h.set('content-type', 'application/octet-stream');
	if (/\.(command|gz)$/.test(path)) h.set('content-disposition', `attachment; filename="${path.split('/').pop()}"`);
	return new Response(res.body, { status: res.status, headers: h });
}

/** Bulky, re-creatable files live under tmp/ (30-day lifecycle rule, and the retention purge); the rest is kept. */
const TMP_KEY = /^(audio-32k\.m4a|frames\/|previews\/|qa\/|source\.)/;
export const r2Key = (job, key) => `${TMP_KEY.test(key) ? 'tmp' : 'jobs'}/${job}/${key}`;

// ---------------------------------------------------------------- pages

async function pageApi(request, env, path, who, now) {
	const db = env.DB;
	const method = request.method;
	let r;

	if (path === '/jobs' && method === 'GET') {
		const { results } = await db
			.prepare('SELECT id, title, date, source_kind, state, failed_stage, progress, created_by, created_at, updated_at, runner, lease_until, langs, render_rev, rev, purged_at FROM jobs ORDER BY created_at DESC LIMIT 50')
			.all();
		return json({
			jobs: results.map(({ lease_until, ...j }) => ({ ...j, runner: PG.held({ ...j, lease_until }, now) ? j.runner : null, langs: j.langs ? JSON.parse(j.langs) : null, overall: PG.overall(j), waiting_on: PG.waitingOn({ ...j, lease_until }, now) })),
		});
	}
	if (path === '/jobs' && method === 'POST') {
		const body = await readJson(request);
		const job = await createJob(env, body, who.email, now);
		return json({ job: S.publicJob(job) }, 201);
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})$/)) && method === 'GET') {
		const job = await S.getJob(db, r[1]);
		const online = await onlineRunners(db, now);
		// "Last heard from the church computer": the runner holding the job, else the one that holds its files.
		const who = job.runner || job.home;
		const seen = who ? await db.prepare('SELECT last_seen FROM runners WHERE name = ?').bind(who).first('last_seen') : null;
		const home = job.home ? await db.prepare('SELECT name, last_seen, revoked FROM runners WHERE name = ?').bind(job.home).first() : null;
		return json({
			job: S.publicJob(job, now),
			// Why a machine stage is waiting (src/progress.mjs waitReason), so the page never shows a silent bar.
			wait: PG.waitReason(job, home, online, now, S.HOME_STALE_MS),
			activity: await S.recentActivity(db, job.id),
			runner_seen_at: seen ?? null,
			now,
			runner_online: online.length > 0,
			runner_low_disk: online.length > 0 && online.every((x) => x.low_disk),
			delivers: deliverTargets(online),
			local_dir: online.find((x) => x.local_dir)?.local_dir ?? null,
			video: await D.latestVideo(db, job),
		});
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/video$/)) && method === 'DELETE') {
		const job = await S.getJob(db, r[1]);
		RET.refusePurged(job);
		if (job.state !== 'done') throw new HttpError(409, 'a video can be deleted once the job is done');
		return json(await D.deleteVideos(env, job.id, now));
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/purge$/)) && method === 'POST') {
		// "Delete now": the text of a done or failed job goes at once (Access and the Origin check are above).
		await RET.deleteNow(env, r[1], now);
		return json({ job: S.publicJob(await S.getJob(db, r[1])) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/sentences$/)) && method === 'GET') {
		const job = await S.getJob(db, r[1]);
		const { sentences, translations } = await S.exportJob(db, job);
		const tr = new Map();
		for (const t of translations) {
			const o = tr.get(t.sid) || {};
			o[t.lang] = { text: t.text, stale: false, source: t.source, hash: null };
			tr.set(t.sid, o);
		}
		// Translation hash for conflict checks, and whether it still matches today's English.
		const { results: th } = await db.prepare('SELECT sid, lang, hash, en_hash FROM translations WHERE job = ?').bind(job.id).all();
		const enHash = new Map(sentences.map((s) => [s.sid, s.hash]));
		for (const t of th) {
			const o = tr.get(t.sid)?.[t.lang];
			if (o) Object.assign(o, { hash: t.hash, stale: t.en_hash !== enHash.get(t.sid) });
		}
		return json({ rev: job.rev, sentences: sentences.map((s) => ({ ...s, tr: tr.get(s.sid) || {} })) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/edits$/)) && method === 'POST') {
		const body = await readJson(request);
		return json(await S.applyEdits(db, r[1], body.edits, who.email, now));
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/replace$/)) && method === 'POST') {
		const body = await readJson(request);
		if (body.preview === true) return json(await S.previewReplace(db, r[1], body.find, body.replace));
		const confirm = Number.isInteger(body.confirm) ? body.confirm : null;
		return json(await S.replaceAll(db, r[1], body.find, body.replace, { remember: body.remember === true, confirm, author: who.email, now }));
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/options$/)) && method === 'POST') {
		// 0.6: ready-made translations for a line that needs a look (src/server/choices.mjs).
		const b = await readJson(request);
		const job = await S.getJob(db, r[1]);
		if (typeof b.sid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(b.sid)) throw new HttpError(400, 'sid');
		return json(await CHOICES.choices(env, job, { sid: b.sid, lang: String(b.lang), problem: typeof b.problem === 'string' ? b.problem : '' }, now));
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/replaces$/)) && method === 'GET') {
		return json({ replaces: await S.listReplaces(db, r[1]) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/replaces\/([^/]{1,300})\/undo$/)) && method === 'POST') {
		let op;
		try {
			op = decodeURIComponent(r[2]);
		} catch {
			throw new HttpError(400, 'op');
		}
		return json(await S.undoReplace(db, r[1], op, who.email, now));
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/recheck$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.recheck(db, r[1], now, { thin: ENGINE.thin(env) }), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/choices$/)) && method === 'PUT') {
		const body = await readJson(request);
		return json({ job: S.publicJob(await S.saveChoices(db, r[1], validateStyle(body.style), now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/notes$/)) && method === 'PUT') {
		const body = await readJson(request);
		return json({ job: S.publicJob(await S.saveNotes(db, r[1], body.notes, now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/span$/)) && method === 'POST') {
		const body = await readJson(request);
		return json({ job: S.publicJob(await S.setSpan(db, r[1], body.start, body.end, now)) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/advance$/)) && method === 'POST') {
		const body = await readJson(request);
		const clean = { publish_tracks: !!body.publish_tracks };
		if (body.from === 'style') clean.style = validateStyle(body.style);
		return json({ job: S.publicJob(await S.advance(db, r[1], String(body.from), clean, now)) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/back$/)) && method === 'POST') {
		const body = await readJson(request);
		return json({ job: S.publicJob(await RW.goBack(db, r[1], String(body.to), now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/redo$/)) && method === 'POST') {
		const body = await readJson(request);
		const opts = { keep_edits: body.keep_edits === true, lines: body.lines === 'all' ? 'all' : 'untouched' };
		return json({ job: S.publicJob(await RW.redo(db, r[1], String(body.what), opts, now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/pause$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.pause(db, r[1], who.email, now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/resume$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.resume(db, r[1], who.email, now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/retry$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.retry(db, r[1], now)) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/restyle$/)) && method === 'POST') {
		const body = await readJson(request);
		return json({ job: S.publicJob(await S.restyle(db, r[1], validateStyle(body.style), now)) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/publish-tracks$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.publishTracks(db, r[1], now)) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/artifact\/(.+)$/)) && (method === 'GET' || method === 'HEAD')) {
		await S.getJob(db, r[1]);
		const key = checkKey(r[2]);
		if (key.startsWith('source')) throw new HttpError(404, 'not found'); // the raw upload is the runner's
		return serveObject(env, r2Key(r[1], key), request);
	}
	if (path === '/uploads' && method === 'POST') return startUpload(request, env, who, now);
	if ((r = m(path, /^\/uploads\/([0-9a-f]{32})\/(\d{1,5})$/)) && method === 'PUT') return putPart(request, env, r[1], Number(r[2]), now);
	if ((r = m(path, /^\/uploads\/([0-9a-f]{32})\/complete$/)) && method === 'POST') return completeUpload(request, env, r[1], now);
	if ((r = m(path, /^\/uploads\/([0-9a-f]{32})$/)) && method === 'DELETE') return abortUpload(env, r[1]);
	if (path === '/recordings' && method === 'GET') {
		const row = await db.prepare(`SELECT value, at FROM kv WHERE key = 'recordings'`).first();
		const online = await onlineRunners(db, now);
		return json({ items: row ? JSON.parse(row.value) : [], at: row?.at ?? null, folder: online.find((x) => x.recordings_dir)?.recordings_dir ?? null });
	}
	if (path === '/words' && method === 'GET') {
		const { results } = await db.prepare('SELECT id, from_text, to_text, added_by, at FROM words ORDER BY at DESC').all();
		return json({ words: results });
	}
	if ((r = m(path, /^\/words\/(\d{1,12})$/)) && method === 'DELETE') {
		const d = await db.prepare('DELETE FROM words WHERE id = ?').bind(Number(r[1])).run();
		if (!d.meta.changes) throw new HttpError(404, 'no such word');
		return json({ ok: true });
	}
	if (path === '/runners' && method === 'GET') {
		return json(await R.list(env, now));
		}
		if (path === '/runners' && method === 'POST') return R.create(request, env, who, now);
		if ((r = m(path, /^\/runners\/([a-z0-9][a-z0-9-]{0,39})$/)) && method === 'DELETE') return R.revoke(env, r[1]);
	throw new HttpError(404, 'not found');
}

async function onlineRunners(db, now) {
	const { results } = await db.prepare('SELECT name, delivers, low_disk, local_dir, recordings_dir FROM runners WHERE revoked = 0 AND last_seen > ?').bind(now - ONLINE_MS).all();
	return results;
}

/** Where finished videos can go right now: what the online runners report (R2 is the default). */
function deliverTargets(runners) {
	const out = new Set();
	for (const r of runners) {
		let xs = [];
		try {
			xs = r.delivers ? JSON.parse(r.delivers) : ['r2'];
		} catch {
			// unreadable: treat as the default
			xs = ['r2'];
		}
		for (const x of xs) out.add(x);
	}
	return [...out].sort();
}

async function createJob(env, body, email, now) {
	const db = env.DB;
	const src = body.source || {};
	const title = String(body.title || '').trim().slice(0, 200);
	if (!title) throw new HttpError(400, 'title');
	const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
	if (src.kind === 'youtube') {
		if (!YOUTUBE_ID.test(src.id || '')) throw new HttpError(400, 'not a YouTube video id');
	} else if (src.kind === 'drive') {
		// Only recordings the runner listed: the runner is never pointed at an arbitrary file.
		if (!DRIVE_ID.test(src.id || '') || LOCAL_ID.test(src.id)) throw new HttpError(400, 'bad Drive id');
		await listedRecording(db, 'drive', src.id);
		} else if (src.kind === 'local') {
		// A file in the church computer's recordings folder, by the opaque id the runner listed.
		if (!LOCAL_ID.test(src.id || '')) throw new HttpError(400, 'bad recording id');
		await listedRecording(db, 'local', src.id);
		} else {
		throw new HttpError(400, 'source.kind must be local, drive or youtube (uploads go through /uploads)');
	}
	const id = randomId();
	// The limits are in the INSERT's WHERE, so counting and inserting cannot be split by a second request.
	const adm = L.admissionSql(env, email, now);
	const [made] = await db.batch([
		db
			.prepare(`INSERT INTO jobs (id, title, date, source_kind, source_id, state, created_by, created_at, updated_at) SELECT ?,?,?,?,?, 'fetching', ?,?,? WHERE ${adm.sql}`)
			.bind(id, title, date, src.kind, src.id, email, now, now, ...adm.args),
		L.startRowStmt(db, id, email, now),
	]);
	if (!made.meta.changes) throw (await L.refusal(db, env, email, now)) ?? new HttpError(429, 'Too many videos are being started right now. Try again in a minute.', 'job_limit');
	return S.getJob(db, id);
}

async function listedRecording(db, kind, id) {
	const row = await db.prepare(`SELECT value FROM kv WHERE key = 'recordings'`).first();
	const items = row ? JSON.parse(row.value) : [];
	if (!items.some((it) => it.id === id && (it.kind || 'drive') === kind)) throw new HttpError(400, 'that recording is not in the recordings folder');
}

async function startUpload(request, env, who, now) {
	const body = await readJson(request);
	const size = Number(body.size);
	if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD) throw new HttpError(413, 'files up to 8 GB');
	const ext = /\.(mp4|mov|m4v|mkv)$/i.exec(String(body.name || ''))?.[1]?.toLowerCase();
	if (!ext) throw new HttpError(400, 'MP4 or MOV files only');
	const title = String(body.title || body.name).trim().slice(0, 200);
	const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
	// Refuse early (before opening anything in R2), then again atomically in the INSERT.
	const early = await L.refusal(env.DB, env, who.email, now, size);
	if (early) throw early;
	const id = randomId();
	const key = r2Key(id, `source.${ext}`);
	const mp = await env.MEDIA.createMultipartUpload(key);
	const adm = L.admissionSql(env, who.email, now, size);
	const [made] = await env.DB.batch([
		env.DB.prepare(`INSERT INTO jobs (id, title, date, source_kind, source_id, state, created_by, created_at, updated_at) SELECT ?,?,?, 'upload', ?, 'uploading', ?,?,? WHERE ${adm.sql}`).bind(
			id,
			title,
			date,
			`source.${ext}`,
			who.email,
			now,
			now,
			...adm.args,
		),
		L.startRowStmt(env.DB, id, who.email, now),
		env.DB.prepare('INSERT INTO uploads (job, upload_id, r2_key, size) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)').bind(id, mp.uploadId, key, size, id),
	]);
	if (!made.meta.changes) {
		// Lost a race for the last slot: undo what R2 opened.
		try {
			await env.MEDIA.resumeMultipartUpload(key, mp.uploadId).abort();
		} catch {
			// already gone
		}
		throw (await L.refusal(env.DB, env, who.email, now, size)) ?? new HttpError(429, 'Too many videos are being started right now. Try again in a minute.', 'job_limit');
	}
	return json({ job_id: id, part_size: PART_SIZE, parts: Math.ceil(size / PART_SIZE) }, 201);
}

async function uploadRow(env, job) {
	const up = await env.DB.prepare('SELECT * FROM uploads WHERE job = ? AND done = 0').bind(job).first();
	if (!up) throw new HttpError(404, 'no upload in progress');
	return up;
}

async function putPart(request, env, job, n, now) {
	const up = await uploadRow(env, job);
	if (n < 1 || n > Math.ceil(up.size / PART_SIZE)) throw new HttpError(400, 'part number');
	const len = Number(request.headers.get('content-length') || 0);
	if (!len || len > PART_SIZE) throw new HttpError(413, 'part size');
	const part = await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).uploadPart(n, request.body);
	// An upload that is still sending parts is not idle: keep it from expiring mid-upload.
	await env.DB.prepare(`UPDATE jobs SET updated_at = ? WHERE id = ? AND state = 'uploading'`).bind(now, job).run();
	return json({ n, etag: part.etag });
}

/** Drop an unusable upload: its R2 pieces, the upload row, and the job (which has no work yet). */
async function dropUpload(env, up) {
	try {
		await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).abort();
	} catch {
		// Already completed or already gone: nothing left to abort.
	}
	await env.MEDIA.delete(up.r2_key);
	await env.DB.batch([
		env.DB.prepare('DELETE FROM uploads WHERE job = ?').bind(up.job),
		env.DB.prepare(`DELETE FROM jobs WHERE id = ? AND state = 'uploading'`).bind(up.job),
	]);
}

/** Give up on an upload (the person cancelled, or a part is lost): the job disappears. */
async function abortUpload(env, job) {
	const up = await env.DB.prepare('SELECT * FROM uploads WHERE job = ?').bind(job).first();
	if (!up) throw new HttpError(404, 'no such upload');
	if (up.done) throw new HttpError(409, 'the upload is finished: the job is already running');
	await dropUpload(env, up);
	return json({ ok: true });
}

async function completeUpload(request, env, job, now) {
	const up = await env.DB.prepare('SELECT * FROM uploads WHERE job = ?').bind(job).first();
	if (!up) throw new HttpError(404, 'no upload in progress');
	if (up.done) return json({ job: S.publicJob(await S.getJob(env.DB, job)) }); // a repeated complete
	// A previous complete may have finished in R2 and then failed in D1: the file is there,
	// so just move the job on instead of asking the client for parts R2 no longer has.
	const have = await env.MEDIA.head(up.r2_key);
	if (!(have && have.size === up.size)) {
		const body = await readJson(request);
		const parts = (Array.isArray(body.parts) ? body.parts : []).map((p) => ({ partNumber: Number(p?.n), etag: String(p?.etag ?? '') }));
		// Exactly parts 1..N, each once: a missing or extra part would silently change the file.
		const want = Math.ceil(up.size / PART_SIZE);
		const nums = parts.map((p) => p.partNumber).sort((a, b) => a - b);
		if (nums.length !== want || nums.some((n, i) => n !== i + 1) || parts.some((p) => !p.etag)) throw new HttpError(400, `parts must be exactly 1..${want}`);
		const done = await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).complete(parts);
		const size = done?.size ?? (await env.MEDIA.head(up.r2_key))?.size;
		if (size !== up.size) {
			await dropUpload(env, up);
			throw new HttpError(400, `the file is ${size} bytes, not the ${up.size} announced: upload it again`);
		}
	}
	await env.DB.batch([
		env.DB.prepare('UPDATE uploads SET done = 1 WHERE job = ?').bind(job),
		env.DB.prepare(`UPDATE jobs SET state = 'fetching', updated_at = ? WHERE id = ? AND state = 'uploading'`).bind(now, job),
	]);
	return json({ job: S.publicJob(await S.getJob(env.DB, job)) });
}

const TYPES = { json: 'application/json', jpg: 'image/jpeg', png: 'image/png', m4a: 'audio/mp4', mp4: 'video/mp4', srt: 'text/plain; charset=utf-8', ass: 'text/plain; charset=utf-8' };

async function serveObject(env, key, request) {
	const range = request.headers.get('range');
	let opts = {};
	// One range only: a-b, a- or -N (the last N bytes). Anything else is served whole.
	const rm = range && /^bytes=(\d*)-(\d*)$/.exec(range);
	if (rm && (rm[1] || rm[2])) {
		if (!rm[1]) opts = { range: { suffix: Number(rm[2]) } };
		else if (rm[2]) opts = { range: { offset: Number(rm[1]), length: Number(rm[2]) - Number(rm[1]) + 1 } };
		else opts = { range: { offset: Number(rm[1]) } };
		if (rm[1] && rm[2] && Number(rm[2]) < Number(rm[1])) opts = {};
	}
	let obj;
	try {
		obj = await env.MEDIA.get(key, opts);
	} catch (e) {
		if (opts.range) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */*' } }); // not satisfiable
		throw e;
	}
	if (!obj) throw new HttpError(404, 'not found');
	const headers = new Headers({ 'content-type': TYPES[key.split('.').pop()] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=60' });
	// A finished video is a download with a sensible name; everything else is shown in the page.
	if (/^jobs\/[0-9a-f]{32}\/out\//.test(key)) headers.set('content-disposition', `attachment; filename="${key.split('/').pop()}"`);
	if (opts.range && obj.range) {
		const r = obj.range;
		const start = r.suffix !== undefined ? Math.max(0, obj.size - r.suffix) : (r.offset ?? 0);
		const end = r.suffix !== undefined ? obj.size - 1 : Math.min(start + (r.length ?? obj.size - start), obj.size) - 1;
		headers.set('content-range', `bytes ${start}-${end}/${obj.size}`);
		headers.set('content-length', String(end - start + 1));
		return new Response(request.method === 'HEAD' ? null : obj.body, { status: 206, headers });
	}
	headers.set('content-length', String(obj.size));
	return new Response(request.method === 'HEAD' ? null : obj.body, { headers });
}

// ---------------------------------------------------------------- runners

async function runnerAuth(request, env) {
	const h = request.headers.get('authorization') || '';
	const mt = /^Bearer ([a-z0-9-]{1,40})\.([A-Za-z0-9_-]{20,200})$/.exec(h);
	if (!mt) throw new HttpError(401, 'runner token');
	const row = await env.DB.prepare('SELECT * FROM runners WHERE name = ?').bind(mt[1]).first();
	if (!row || row.revoked || !safeEqual(row.token_hash, await sha256hex(mt[2]))) throw new HttpError(401, 'runner token');
	return row;
}

const versionOk = R.versionOk;

/** A folder path the runner reports, for display only. */
const shortPath = (p) => (typeof p === 'string' && p ? p.replace(/[\u0000-\u001f]/g, '').slice(0, 300) : null);

async function runnerApi(request, env, path, now, ctx) {
	const runner = await runnerAuth(request, env);
	const db = env.DB;
	const method = request.method;
	let r;

	if (path === '/heartbeat' && method === 'POST') {
		const b = await readJson(request);
		await db
			.prepare('UPDATE runners SET version = ?, git_commit = ?, busy_heavy = ?, disk_free_gb = ?, low_disk = ?, last_seen = ?, delivers = COALESCE(?, delivers), local_dir = ?, recordings_dir = ? WHERE name = ?')
			.bind(String(b.version || '').slice(0, 40), String(b.commit || '').slice(0, 64), b.busy_heavy ? 1 : 0, Number(b.disk_free_gb) || null, b.low_disk ? 1 : 0, now, Array.isArray(b.delivers) ? JSON.stringify(b.delivers.filter((x) => ['local', 'r2', 'drive'].includes(x))) : null, shortPath(b.local_dir), shortPath(b.recordings_dir), runner.name)
			.run();
		try {
			await L.expireIdle(env, now); // idle unfinished jobs become failed "expired" (awaited: cheap, one UPDATE)
		} catch (e) {
			console.error('expireIdle', e?.message || e); // never costs the heartbeat
		}
		// The purge can touch R2 for several jobs: keep it off the heartbeat's latency. Without a ctx (tests) it is awaited.
		const purge = RET.purgeQuietly(env, now);
		if (ctx?.waitUntil) ctx.waitUntil(purge);
		else await purge;
		let payload = null;
		try {
			payload = await PAYLOAD.manifest(env);
		} catch (e) {
			console.error('payload manifest', e?.message || e); // never costs the heartbeat
		}
		return json({ ok: true, min_version: env.MIN_RUNNER_VERSION || null, payload });
	}
	if (path.startsWith('/payload/') && method === 'GET') return PAYLOAD.archive(env, decodeURIComponent(path.slice('/payload/'.length)));
	// The Mac app's Pause / Resume for the job it is working on (same rules as the page's).
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/pause$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.pause(db, r[1], `the church computer (${runner.name})`, now), now) });
	}
	if ((r = m(path, /^\/jobs\/([0-9a-f]{32})\/resume$/)) && method === 'POST') {
		return json({ job: S.publicJob(await S.resume(db, r[1], `the church computer (${runner.name})`, now), now) });
	}
	if (path === '/self' && method === 'GET') {
	// The installer's "is it online yet": the runner's own row, read with its own key.
	const me = await db.prepare('SELECT name, version, last_seen FROM runners WHERE name = ?').bind(runner.name).first();
	return json({ name: me.name, version: me.version, last_seen: me.last_seen, now, online: now - (me.last_seen || 0) < ONLINE_MS, min_version: env.MIN_RUNNER_VERSION || null });
	}
	if (path === '/expired' && method === 'GET') {
		// Jobs the Worker expired or purged (text deleted): the runner deletes their working folders.
		const { results } = await db
			.prepare(`SELECT id FROM jobs WHERE (state = 'failed' AND error = 'expired' AND updated_at > ?) OR purged_at > ? ORDER BY COALESCE(purged_at, updated_at) DESC LIMIT 500`)
			.bind(now - 60 * L.DAY_MS, now - 60 * L.DAY_MS)
			.all();
		return json({ ids: results.map((r) => r.id) });
	}
	if (path === '/claim' && method === 'POST') {
		const b = await readJson(request);
		// The claim carries the version too: the first claim can beat the first heartbeat.
		const version = String(b.version || runner.version || '').slice(0, 40);
		if (!versionOk(version, env.MIN_RUNNER_VERSION)) throw new HttpError(426, `runner ${version || '(unknown version)'} is older than ${env.MIN_RUNNER_VERSION}: update it`);
		await db.prepare('UPDATE runners SET last_seen = ?, version = ? WHERE name = ?').bind(now, version, runner.name).run();
		const thin = ENGINE.thin(env);
		// A runner from before 0.6 would do the thinking itself next to the server: no work for it.
		if (thin && b.protocol !== 2) throw new HttpError(426, 'this website hands out tasks (0.6): update the Subtitle Studio app', 'protocol');
		const job = await S.claim(db, runner.name, { heavyOk: !!b.heavy_ok, now, thin });
		if (!job) return new Response(null, { status: 204 });
		await S.addActivity(db, job.id, job.state, `The church computer (${runner.name}) started ${S.STAGE_WORDS[job.state] || job.state}.`, now);
		if (thin && job.state === 'rendering') {
			// The text check and the .ass are the Worker's now; problems go back to the check screen.
			const qa = await ENGINE.prepareRender(env, job, now);
			if (qa) {
				await S.report(db, job.id, runner.name, { epoch: job.epoch, stage: 'rendering', ok: true, goto: 'check', data: { qa: { issues: qa.issues.slice(0, 200), warnings: qa.warnings.slice(0, 200), cues: qa.cues } } }, now, { thin });
				return new Response(null, { status: 204 });
			}
		}
		// 0.6: what to do, as a task with its inputs (a runner from before 0.6 ignores it and runs the stage).
		const task = thin ? await TASKS.describe(env, job) : undefined;
		return json({ job: { ...S.publicJob(job), epoch: job.epoch }, epoch: job.epoch, ...(task ? { task } : {}) });
	}
	if (path === '/recordings' && method === 'PUT') {
		const b = await readJson(request);
		if (!Array.isArray(b.items) || b.items.length > 500) throw new HttpError(400, 'items');
		const items = b.items
			.filter((it) => DRIVE_ID.test(it.id || ''))
			.map((it) => ({ kind: LOCAL_ID.test(it.id) ? 'local' : 'drive', id: it.id, name: String(it.name || '').slice(0, 200), size: Number(it.size) || null, duration: Number(it.duration) || null, modified: String(it.modified || '').slice(0, 40) }));
		await db.prepare(`INSERT INTO kv (key, value, at) VALUES ('recordings', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at`).bind(JSON.stringify(items), now).run();
		return json({ ok: true, count: items.length });
	}
	if (path === '/words' && method === 'GET') {
		const { results } = await db.prepare('SELECT from_text, to_text FROM words ORDER BY id').all();
		return json({ words: results });
	}

	if (!(r = m(path, /^\/jobs\/([0-9a-f]{32})\/(.+)$/))) throw new HttpError(404, 'not found');
	const id = r[1];
	const rest = r[2];

	if (rest === 'renew' && method === 'POST') {
		const b = await readJson(request);
		await S.renew(db, id, runner.name, Number(b.epoch), now);
		return json({ ok: true });
	}
	if (rest === 'report' && method === 'POST') {
		const b = await readJson(request);
		if (ENGINE.thin(env)) await TASKS.beforeReport(env, id, runner.name, b, now);
		const job = await S.report(db, id, runner.name, b, now, { thin: ENGINE.thin(env) });
		return json({ job: S.publicJob(job) });
	}
	if (rest === 'usage' && method === 'POST') {
		// {epoch, tokens}: add tokens (input + output) to the job's persistent total, fenced.
		// tokens 0 just reads the budget. The runner stops paid calls when remaining reaches 0.
		const b = await readJson(request);
		const job = await S.fenced(db, id, runner.name, b.epoch);
		const tokens = Number(b.tokens ?? 0);
		if (!Number.isInteger(tokens) || tokens < 0 || tokens > 10_000_000) throw new HttpError(400, 'tokens');
		const used = await S.addUsage(db, job, tokens);
		const budget = L.limit(env, 'JOB_TOKEN_BUDGET');
		return json({ used, budget, remaining: Math.max(0, budget - used) });
	}
	if (rest === 'export' && method === 'GET') {
		const job = await S.fenced(db, id, runner.name, request.headers.get('x-epoch'));
		return json({ ...(await S.exportJob(db, job)), epoch: job.epoch });
	}
	if (rest === 'sentences' && method === 'PUT') {
		const b = await readJson(request, 20_000_000);
		const job = await S.fenced(db, id, runner.name, b.epoch);
		return json(await S.putSentences(db, job, b.sentences, now));
	}
	if (rest === 'suggestions' && method === 'PUT') {
		const b = await readJson(request, 20_000_000);
		const job = await S.fenced(db, id, runner.name, b.epoch);
		return json(await S.putSuggestions(db, job, b.items, now, b.fixes ?? []));
	}
	if (rest === 'translations' && method === 'PUT') {
		const b = await readJson(request, 20_000_000);
		const job = await S.fenced(db, id, runner.name, b.epoch);
		return json(await S.putTranslations(db, job, String(b.lang), b.items, now));
	}
	if (rest === 'delivery' && method === 'POST') {
		const b = await readJson(request);
		const job = await S.fenced(db, id, runner.name, b.epoch);
		if (!['drive', 'yt', 'local'].includes(b.kind) || !['intent', 'done'].includes(b.state)) throw new HttpError(400, 'delivery');
		const rev = job.render_rev ?? job.rev;
		const key = String(b.key || '').slice(0, 300);
		// A Drive file name belongs to one job (unique index): if another job holds it, the
		// runner picks another name. Checked first for a clear answer; the index is the real guard.
		if (b.kind === 'drive') {
			const held = await db.prepare(`SELECT job FROM deliveries WHERE kind = 'drive' AND key = ? AND job != ?`).bind(key, id).first();
			if (held) throw new HttpError(409, 'that Drive file name belongs to another job', 'name_taken');
		}
		// A local receipt says what was saved: the file's size and MD5 (a path is the ref).
		const size = b.kind === 'local' && Number.isSafeInteger(b.size) && b.size >= 0 ? b.size : null;
		const md5 = b.kind === 'local' && /^[0-9a-f]{32}$/.test(String(b.md5 || '')) ? String(b.md5) : null;
		const f = S.fenceSql(job);
		let r;
		try {
			// The fence is in the statement: a runner that lost its lease just now writes nothing.
			// (SELECT .. FROM jobs: the row's own revision, and the WHERE is what the fence hangs on.)
			r = await db
				.prepare(
					`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at, size, md5)
					 SELECT ?, ?, ?, COALESCE(render_rev, rev), ?, ?, ?, ?, ?, ? FROM jobs WHERE id = ? AND ${f.sql}
					 ON CONFLICT (job, kind, lang, rev) DO UPDATE SET key = excluded.key, state = excluded.state, ref = COALESCE(excluded.ref, deliveries.ref), at = excluded.at, size = COALESCE(excluded.size, deliveries.size), md5 = COALESCE(excluded.md5, deliveries.md5)`,
				)
				.bind(id, b.kind, String(b.lang || ''), key, b.state, b.ref ? String(b.ref).slice(0, 300) : null, now, size, md5, id, ...f.args)
				.run();
		} catch (e) {
			if (/UNIQUE constraint failed/i.test(String(e?.message))) throw new HttpError(409, 'that Drive file name belongs to another job', 'name_taken');
			throw e;
		}
		if (!r.meta.changes) throw S.staleEpoch();
		return json({ ok: true, rev });
	}
	if (rest === 'llm' && method === 'POST') return LLM.chat(request, env, runner, id, now, ctx);
	if (rest === 'transcribe' && method === 'POST') return ASR.transcribe(request, env, runner, id, r2Key(id, 'audio-32k.m4a'), now);
	if (rest === 'video' && method === 'POST') return D.startVideo(request, env, runner, id, now);
	if (rest === 'video/complete' && method === 'POST') return D.completeVideo(request, env, runner, id, now);
	const vp = /^video\/parts\/(\d{1,5})$/.exec(rest);
	if (vp && method === 'PUT') return D.putVideoPart(request, env, runner, id, Number(vp[1]));
	if (rest === 'deliveries' && method === 'GET') {
		await S.fenced(db, id, runner.name, request.headers.get('x-epoch'));
		const { results } = await db.prepare('SELECT * FROM deliveries WHERE job = ?').bind(id).all();
		return json({ deliveries: results });
	}
	let a;
	if ((a = /^artifact\/(.+)$/.exec(rest))) {
		const key = checkKey(a[1]);
		const epoch = request.headers.get('x-epoch');
		if (epoch == null) throw new HttpError(400, 'X-Epoch required');
		const job = await S.fenced(db, id, runner.name, epoch);
		if (method === 'GET' || method === 'HEAD') return serveObject(env, r2Key(id, key), request);
		if (method === 'PUT') {
			const k = r2Key(id, key);
			// A newer holder's file stays: refuse to overwrite an object written at a higher epoch.
			const have = await env.MEDIA.head(k);
			if (Number(have?.customMetadata?.epoch ?? 0) > job.epoch) throw S.staleEpoch();
			const obj = await env.MEDIA.put(k, request.body, { customMetadata: { epoch: String(job.epoch) } });
			// Lost the lease while uploading? Say so. We don't delete: the newer holder may
			// have written meanwhile. (Remaining tiny race: it can write between our fence
			// check and our put landing; its file then loses to ours until it writes again,
			// and it will, since its own upload is fenced the same way.)
			await S.fenced(db, id, runner.name, epoch);
			return json({ key, size: obj?.size ?? null });
		}
		if (method === 'DELETE') {
			await env.MEDIA.delete(r2Key(id, key));
			return json({ ok: true });
		}
	}
	throw new HttpError(404, 'not found');
}
