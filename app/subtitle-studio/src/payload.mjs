// The runner payload (0.6): the church computer's Python code, updated without a new .dmg.
//
// R2 holds runner-payload/manifest.json = {version, sha256, size} and runner-payload/<version>.tar.gz,
// both put there by runner/make_payload.py's printed commands (a person publishes; nothing here
// writes them). The heartbeat answers with the manifest; the runner downloads the archive through
// GET /api/runner/payload/<version>, checks the sha256 from the manifest, and switches to it
// between tasks. The archive only ever comes from this Worker's own bucket, under the runner's key.
import { HttpError } from './util.mjs';

export const MANIFEST_KEY = 'runner-payload/manifest.json';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.]{1,20})?$/;
const SHA = /^[0-9a-f]{64}$/;

export const archiveKey = (version) => `runner-payload/${version}.tar.gz`;

/** The published manifest, or null (none yet, or not well-formed: then the runner keeps what it has). */
export async function manifest(env) {
	const obj = await env.MEDIA.get(MANIFEST_KEY);
	if (!obj) return null;
	let m;
	try {
		m = JSON.parse(await new Response(obj.body).text());
	} catch {
		return null;
	}
	if (!m || !VERSION.test(String(m.version)) || !SHA.test(String(m.sha256))) return null;
	return { version: m.version, sha256: m.sha256, size: Number(m.size) || null };
}

/** GET /api/runner/payload/<version>: the archive, only for a well-formed version. */
export async function archive(env, version) {
	if (!VERSION.test(version)) throw new HttpError(400, 'bad version');
	const obj = await env.MEDIA.get(archiveKey(version));
	if (!obj) throw new HttpError(404, 'no such payload');
	return new Response(obj.body, { headers: { 'content-type': 'application/gzip', 'cache-control': 'no-store' } });
}
