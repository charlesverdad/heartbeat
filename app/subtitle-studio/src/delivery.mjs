// Delivery to R2: the finished burned video is kept in the service's own bucket and downloaded
// from the page, behind the same Access sign-in. No Google credentials are involved.
//
// The runner uploads the file as an R2 multipart upload through three fenced calls:
//   start    declares name, size and MD5, returns the part size and the parts already stored
//   part n   one part (32 MiB) with its MD5; the Worker checks the MD5 before storing it
//   complete stitches the parts, checks the size, and writes the receipt (deliveries, kind 'r2')
// Every write carries the runner's epoch, and the epoch check is part of the SQL statement.
// R2 cannot list the parts it holds, so accepted parts are recorded in D1 (video_parts): a
// runner that restarts mid-upload resumes with what is there.

import { HttpError, json, readJson, md5hex } from './util.mjs';
import * as S from './store.mjs';

export const OUT_PART = 32 * 1024 ** 2; // buffered in memory for its MD5, so well under the 128 MB limit
export const MAX_OUT = 20 * 1024 ** 3;
const MD5 = /^[0-9a-f]{32}$/;
const NAME = /^[A-Za-z0-9._-]{1,150}$/;

const r2Of = (id, key) => `jobs/${id}/${key}`;

/** The job, if this runner still holds it at this epoch and it is in delivering. */
async function deliveringJob(db, id, runner, epoch) {
	if (epoch == null) throw new HttpError(400, 'X-Epoch required');
	const job = await S.fenced(db, id, runner, epoch);
	if (job.state !== 'delivering') throw new HttpError(409, `job is in ${job.state}, not delivering`, 'wrong_stage');
	return job;
}

const partsOf = (size, partSize) => Math.ceil(size / partSize);

async function abortUpload(env, up) {
	try {
		await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).abort();
	} catch {
		// completed or already gone
	}
}

/**
 * The receipt, written only while the lease holds. `extra(f)` adds more statements to the same
 * transaction (they carry the same fence). 0 changes on the first means the fence failed.
 */
function receiptStmt(db, job, rev, key, state, size, md5, now, f) {
	return db
		.prepare(
			`INSERT INTO deliveries (job, kind, lang, rev, key, state, ref, at, size, md5)
			 SELECT ?, 'r2', '', ?, ?, ?, ?, ?, ?, ? FROM jobs WHERE id = ? AND ${f.sql}
			 ON CONFLICT (job, kind, lang, rev) DO UPDATE SET key = excluded.key, state = excluded.state, ref = excluded.ref, at = excluded.at, size = excluded.size, md5 = excluded.md5`,
		)
		.bind(job.id, rev, key, state, key, now, size, md5, job.id, ...f.args);
}

async function writeReceipt(db, job, rev, key, state, size, md5, now, extra = () => []) {
	const f = S.fenceSql(job, ['delivering']);
	const rs = await db.batch([receiptStmt(db, job, rev, key, state, size, md5, now, f), ...extra(f)]);
	if (!rs[0].meta.changes) throw S.staleEpoch();
}

// R2 aborts a multipart upload left open for 7 days; leave a day of margin.
export const UPLOAD_MAX_AGE = 6 * 24 * 3600 * 1000;

/** R2 says the multipart upload no longer exists (aborted by its lifecycle rule, or by us). */
const isGone = (e) => /10024|NoSuchUpload|multipart upload does not exist|upload.*(not found|aborted)/i.test(String(e?.message ?? e));

/** The rows of a dead upload go (fenced); the runner is told to start the video again. */
async function uploadGone(db, job, rev) {
	await db.batch(clearRows(job, rev, db)(S.fenceSql(job, ['delivering'])));
	return new HttpError(410, 'the stored upload expired: start the video upload again', 'upload_gone');
}

function clearRows(job, rev, db) {
	return (f) => [
		db.prepare(`DELETE FROM video_parts WHERE job = ? AND rev = ? AND ${f.sql}`).bind(job.id, rev, ...f.args),
		db.prepare(`DELETE FROM video_uploads WHERE job = ? AND rev = ? AND ${f.sql}`).bind(job.id, rev, ...f.args),
	];
}

/** POST .../video  {epoch, name, size, md5} */
export async function startVideo(request, env, runner, id, now) {
	const db = env.DB;
	const b = await readJson(request);
	const job = await deliveringJob(db, id, runner.name, b.epoch);
	const rev = job.render_rev ?? job.rev;
	const name = String(b.name || '');
	const size = Number(b.size);
	const md5 = String(b.md5 || '').toLowerCase();
	if (!NAME.test(name)) throw new HttpError(400, 'bad file name');
	if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_OUT) throw new HttpError(400, 'size');
	if (!MD5.test(md5)) throw new HttpError(400, 'md5');
	const key = `out/${name.replace(/\.mp4$/i, '')}-r${rev}.mp4`;
	const r2k = r2Of(id, key);

	const have = await env.MEDIA.head(r2k);
	// A newer holder's file stays: refuse to write over an object stored at a higher epoch.
	if (Number(have?.customMetadata?.epoch ?? 0) > job.epoch) throw S.staleEpoch();
	let up = await db.prepare('SELECT * FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev).first();

	if (have && have.size === size && have.customMetadata?.md5 === md5) {
		// A previous try finished in R2 and died before the receipt: same bytes, just record it.
		await writeReceipt(db, job, rev, key, 'done', size, md5, now, up ? clearRows(job, rev, db) : () => []);
		if (up) await abortUpload(env, up);
		return json({ done: true, key, size, md5 });
	}
	if (up && (!(up.size === size && up.md5 === md5 && up.r2_key === r2k) || now - up.created_at > UPLOAD_MAX_AGE)) {
		// The file changed (re-rendered), or the upload is old enough that R2 may have dropped it.
		await abortUpload(env, up);
		await db.batch([db.prepare('DELETE FROM video_parts WHERE job = ? AND rev = ?').bind(id, rev), db.prepare('DELETE FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev)]);
		up = null;
	}
	if (!up) {
		const mp = await env.MEDIA.createMultipartUpload(r2k, { customMetadata: { epoch: String(job.epoch), md5 }, httpMetadata: { contentType: 'video/mp4' } });
		const f = S.fenceSql(job, ['delivering']);
		// One transaction, every statement fenced: if the lease is lost, none of it lands (no row
		// pointing at an upload we abort below).
		let rs;
		try {
			rs = await db.batch([
				db.prepare(`DELETE FROM video_parts WHERE job = ? AND rev = ? AND ${f.sql}`).bind(id, rev, ...f.args),
				db
					.prepare(`INSERT OR REPLACE INTO video_uploads (job, rev, upload_id, r2_key, size, md5, part_size, created_at) SELECT ?,?,?,?,?,?,?,? FROM jobs WHERE id = ? AND ${f.sql}`)
					.bind(id, rev, mp.uploadId, r2k, size, md5, Number(env.VIDEO_PART_SIZE) || OUT_PART, now, id, ...f.args),
				receiptStmt(db, job, rev, key, 'intent', size, md5, now, f),
			]);
		} catch (e) {
			await abortUpload(env, { r2_key: r2k, upload_id: mp.uploadId });
			throw e;
		}
		if (!rs[1].meta.changes || !rs[2].meta.changes) {
			await abortUpload(env, { r2_key: r2k, upload_id: mp.uploadId });
			throw S.staleEpoch();
		}
		up = await db.prepare('SELECT * FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev).first();
		if (!up || up.upload_id !== mp.uploadId) {
			await abortUpload(env, { r2_key: r2k, upload_id: mp.uploadId });
			throw S.staleEpoch();
		}
	}
	const { results } = await db.prepare('SELECT n, md5 FROM video_parts WHERE job = ? AND rev = ?').bind(id, rev).all();
	return json({ key, size, part_size: up.part_size, parts: partsOf(up.size, up.part_size), have: Object.fromEntries(results.map((p) => [p.n, p.md5])) });
}

/** PUT .../video/parts/:n  bytes, X-Epoch, X-Part-MD5 */
export async function putVideoPart(request, env, runner, id, n) {
	const db = env.DB;
	const job = await deliveringJob(db, id, runner.name, request.headers.get('x-epoch'));
	const rev = job.render_rev ?? job.rev;
	const up = await db.prepare('SELECT * FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev).first();
	if (!up) throw new HttpError(404, 'start the video upload first');
	const parts = partsOf(up.size, up.part_size);
	if (!(n >= 1 && n <= parts)) throw new HttpError(400, 'part number');
	const want = n < parts ? up.part_size : up.size - (parts - 1) * up.part_size;
	const claimed = String(request.headers.get('x-part-md5') || '').toLowerCase();
	if (!MD5.test(claimed)) throw new HttpError(400, 'X-Part-MD5 required');
	if (Number(request.headers.get('content-length') || 0) !== want) throw new HttpError(413, `part ${n} must be ${want} bytes`);
	const buf = await request.arrayBuffer();
	if (buf.byteLength !== want) throw new HttpError(400, `part ${n} must be ${want} bytes`);
	const got = await md5hex(buf);
	if (got !== claimed) throw new HttpError(422, `part ${n} arrived damaged (checksum differs): send it again`, 'part_md5');
	let part;
	try {
		part = await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).uploadPart(n, buf);
	} catch (e) {
		if (isGone(e)) throw await uploadGone(db, job, rev);
		throw e;
	}
	const f = S.fenceSql(job, ['delivering']);
	const r = await db
		.prepare(
			`INSERT INTO video_parts (job, rev, n, etag, md5) SELECT ?,?,?,?,? FROM jobs WHERE id = ? AND ${f.sql}
			 ON CONFLICT (job, rev, n) DO UPDATE SET etag = excluded.etag, md5 = excluded.md5`,
		)
		.bind(id, rev, n, part.etag, got, id, ...f.args)
		.run();
	if (!r.meta.changes) throw S.staleEpoch();
	return json({ n, etag: part.etag, md5: got });
}

/** POST .../video/complete  {epoch} */
export async function completeVideo(request, env, runner, id, now) {
	const db = env.DB;
	const b = await readJson(request);
	const job = await deliveringJob(db, id, runner.name, b.epoch);
	const rev = job.render_rev ?? job.rev;
	const up = await db.prepare('SELECT * FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev).first();
	if (!up) {
		const d = await db.prepare(`SELECT key, size, md5 FROM deliveries WHERE job = ? AND kind = 'r2' AND rev = ? AND state = 'done'`).bind(id, rev).first();
		if (d) return json({ ok: true, ...d }); // a repeated complete
		throw new HttpError(404, 'no video upload in progress');
	}
	const key = up.r2_key.slice(`jobs/${id}/`.length);
	const have = await env.MEDIA.head(up.r2_key);
	if (!(have && have.size === up.size && have.customMetadata?.md5 === up.md5)) {
		const { results } = await db.prepare('SELECT n, etag FROM video_parts WHERE job = ? AND rev = ? ORDER BY n').bind(id, rev).all();
		const want = partsOf(up.size, up.part_size);
		const missing = [];
		for (let i = 1; i <= want; i++) if (!results.some((p) => p.n === i)) missing.push(i);
		if (missing.length) throw new HttpError(409, `parts missing: ${missing.slice(0, 20).join(',')}`, 'missing_parts');
		let done;
		try {
			done = await env.MEDIA.resumeMultipartUpload(up.r2_key, up.upload_id).complete(results.map((p) => ({ partNumber: p.n, etag: p.etag })));
		} catch (e) {
			if (isGone(e)) throw await uploadGone(db, job, rev);
			throw e;
		}
		const size = done?.size ?? (await env.MEDIA.head(up.r2_key))?.size;
		if (size !== up.size) {
			await env.MEDIA.delete(up.r2_key);
			await db.batch([db.prepare('DELETE FROM video_parts WHERE job = ? AND rev = ?').bind(id, rev), db.prepare('DELETE FROM video_uploads WHERE job = ? AND rev = ?').bind(id, rev)]);
			throw new HttpError(409, `the video is ${size} bytes, not the ${up.size} announced: send it again`, 'size');
		}
	}
	await writeReceipt(db, job, rev, key, 'done', up.size, up.md5, now, clearRows(job, rev, db));
	return json({ ok: true, key, size: up.size, md5: up.md5 });
}

// ---------------------------------------------------------------- page side

/** The newest delivered video of a job (any revision), or null. */
export async function latestVideo(db, job) {
	const d = await db.prepare(`SELECT rev, key, size, md5, at FROM deliveries WHERE job = ? AND kind = 'r2' AND state = 'done' ORDER BY rev DESC LIMIT 1`).bind(job.id).first();
	if (!d) return null;
	return { rev: d.rev, key: d.key, name: d.key.split('/').pop(), size: d.size, md5: d.md5, at: d.at, current: d.rev === (job.render_rev ?? job.rev) };
}

/** Delete the stored videos of a finished job (the receipts stay, marked deleted). */
export async function deleteVideos(env, id, now) {
	const db = env.DB;
	// Receipts first, guarded by the job being done; only the objects whose receipts this
	// statement changed are deleted, so a restyle that just re-delivered keeps its file.
	const { results } = await db
		.prepare(`UPDATE deliveries SET state = 'deleted', at = ? WHERE job = ? AND kind = 'r2' AND state = 'done' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state = 'done') RETURNING key`)
		.bind(now, id, id)
		.all();
	for (const d of results) await env.MEDIA.delete(r2Of(id, d.key));
	return { deleted: results.length, changed: results.length };
}
