// Runner keys, made on the website (the setup page) instead of scripts/add-runner.sh.
//
// A key is "<name>.<secret>". The secret is 32 random bytes (base64url); only its SHA-256 is
// stored (runners.token_hash), which is what runnerAuth in worker.mjs verifies. The token is
// returned once, in the response to the create call, and is not logged or kept.

import { HttpError, json, readJson, sha256hex } from './util.mjs';
import { MACHINE } from './store.mjs';

export const MAX_ACTIVE_RUNNERS = 5;
export const ONLINE_MS = 90_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

function base64url(bytes) {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function versionOk(have, min) {
	if (!min) return true;
	const p = (v) => String(v || '0').split('.').map((x) => parseInt(x, 10) || 0);
	const a = p(have);
	const b = p(min);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
	}
	return true;
}

/** GET /api/runners: every key not revoked, with what the heartbeat last said. */
export async function list(env, now) {
	const { results } = await env.DB
		.prepare('SELECT name, version, git_commit, busy_heavy, disk_free_gb, low_disk, last_seen, revoked, delivers, local_dir, recordings_dir, created_at, created_by FROM runners ORDER BY created_at, name')
		.all();
	const min = env.MIN_RUNNER_VERSION || null;
	return {
		min_version: min,
		max_runners: MAX_ACTIVE_RUNNERS,
		runners: results
			.filter((x) => !x.revoked)
			.map((x) => ({
				name: x.name,
				version: x.version,
				git_commit: x.git_commit,
				busy_heavy: x.busy_heavy,
				disk_free_gb: x.disk_free_gb,
				low_disk: x.low_disk,
				last_seen: x.last_seen,
				revoked: 0,
				local_dir: x.local_dir,
				recordings_dir: x.recordings_dir,
				created_at: x.created_at,
				created_by: x.created_by,
				online: now - (x.last_seen || 0) < ONLINE_MS,
				outdated: !!x.version && !versionOk(x.version, min),
			})),
	};
}

/** POST /api/runners {name?}: a new key. The response is the only time the token is shown. */
export async function create(request, env, who, now) {
	const body = await readJson(request, 2_000);
	const name = String(body.name ?? 'church-mini').trim().toLowerCase();
	if (!NAME.test(name)) throw new HttpError(400, 'The name can use lowercase letters, digits and dashes (up to 40).', 'bad_name');
	const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const hash = await sha256hex(secret);
	// One statement: the limit and the name are checked where the row is written, so two
	// requests at once cannot both take the last slot. A revoked key's name can be used again.
	const r = await env.DB
		.prepare(
			`INSERT INTO runners (name, token_hash, created_at, created_by) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM runners WHERE revoked = 0) < ?
			 ON CONFLICT (name) DO UPDATE SET token_hash = excluded.token_hash, revoked = 0, version = NULL, git_commit = NULL, busy_heavy = 0, disk_free_gb = NULL, low_disk = 0, last_seen = NULL, delivers = NULL, local_dir = NULL, recordings_dir = NULL, created_at = excluded.created_at, created_by = excluded.created_by
			 WHERE runners.revoked = 1`,
		)
		.bind(name, hash, now, who.email, MAX_ACTIVE_RUNNERS)
		.run();
	if (!r.meta.changes) {
		const have = await env.DB.prepare('SELECT revoked FROM runners WHERE name = ?').bind(name).first();
		if (have && !have.revoked) throw new HttpError(409, `There is already a key called "${name}". Pick another name, or revoke that one first.`, 'name_taken');
		throw new HttpError(409, `There are already ${MAX_ACTIVE_RUNNERS} church computers set up. Revoke one you no longer use first.`, 'runner_limit');
	}
	return json({ name, token: `${name}.${secret}`, note: 'shown once' }, 201);
}

/** DELETE /api/runners/:name: the key stops working at once; the row stays for the record. */
export async function revoke(env, name) {
	if (!NAME.test(name)) throw new HttpError(404, 'not found');
	const r = await env.DB.prepare('UPDATE runners SET revoked = 1 WHERE name = ? AND revoked = 0').bind(name).run();
	if (!r.meta.changes) throw new HttpError(404, 'no such church computer');
	// Its jobs are free at once: the lease goes (the next claim bumps the epoch, so anything the revoked
	// computer still sends is refused), and the claim no longer waits for it as their home.
	await env.DB.prepare(`UPDATE jobs SET runner = NULL, lease_until = 0 WHERE runner = ? AND state IN (${MACHINE.map(() => '?').join(',')})`)
		.bind(name, ...MACHINE)
		.run();
	return json({ ok: true });
}
