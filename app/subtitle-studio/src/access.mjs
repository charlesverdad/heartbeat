// Cloudflare Access check, done in the Worker as well as at the edge (defence in depth: a
// misconfigured Access application, or a request reaching the workers.dev URL, must not get
// an Azure token). Verifies the Cf-Access-Jwt-Assertion header against the team's JWKS.
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

import { HttpError } from './util.mjs';

const JWKS_TTL_MS = 60 * 60 * 1000;
/** Unknown key ids can force at most one JWKS fetch per this long (a forged token must not make us fetch and import keys each time). */
export const JWKS_MIN_REFRESH_MS = 60 * 1000;
let jwksCache = { url: '', at: 0, keys: new Map() };
let lastAttempt = -Infinity; // when a refresh last started (success or not)
let inflight = null; // the refresh in progress, shared by concurrent requests

function b64urlToBytes(s) {
	const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
	const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function b64urlJson(s) {
	return JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
}

async function refresh(certsUrl, fetchImpl, now) {
	const res = await fetchImpl(certsUrl);
	if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
	const { keys = [] } = await res.json();
	const map = new Map();
	for (const jwk of keys) {
		if (jwk.kty !== 'RSA' || !jwk.kid) continue;
		map.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
	}
	jwksCache = { url: certsUrl, at: now, keys: map };
}

async function getKey(certsUrl, kid, fetchImpl, nowMs) {
	const now = nowMs();
	const same = jwksCache.url === certsUrl;
	const fresh = same && now - jwksCache.at <= JWKS_TTL_MS;
	if (fresh && jwksCache.keys.has(kid)) return jwksCache.keys.get(kid);
	// A refresh already running answers this request too (concurrent requests share one fetch).
	if (inflight) {
		await inflight.catch(() => {});
		return jwksCache.keys.get(kid) || null;
	}
	// Refresh at most once per minute, whether it was for an unknown kid or an expired cache.
	// In between: a key we still hold may be used, anything else is simply unknown (401, no fetch).
	if (now - lastAttempt < JWKS_MIN_REFRESH_MS) return (same && jwksCache.keys.get(kid)) || null;
	lastAttempt = now;
	inflight = refresh(certsUrl, fetchImpl, now).finally(() => {
		inflight = null;
	});
	await inflight;
	return jwksCache.keys.get(kid) || null;
}

/**
 * Returns the verified identity ({ email }) or null.
 * env: ACCESS_TEAM_DOMAIN (e.g. "heartbeat.cloudflareaccess.com"), ACCESS_AUD (application audience tag).
 */
export async function verifyAccess(request, env, { fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000), nowMs = () => Date.now() } = {}) {
	if (env.DEV_NO_ACCESS === '1') {
		// The bypass is for `wrangler dev` only. Next to a real Access configuration it is a deploy
		// mistake that would open every job to the world: refuse everything instead.
		if (env.ACCESS_TEAM_DOMAIN || env.ACCESS_AUD) {
			console.error('DEV_NO_ACCESS=1 together with ACCESS_TEAM_DOMAIN/ACCESS_AUD: refusing all requests');
			throw new HttpError(500, 'misconfigured: sign-in bypass is on');
		}
		return { email: 'dev@localhost' };
	}
	if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null; // fail closed when unconfigured
	const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
	if (!jwt) return null;
	const parts = jwt.split('.');
	if (parts.length !== 3) return null;
	try {
		const header = b64urlJson(parts[0]);
		const payload = b64urlJson(parts[1]);
		if (header.alg !== 'RS256' || !header.kid) return null;
		const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
		const key = await getKey(`${issuer}/cdn-cgi/access/certs`, header.kid, fetchImpl, nowMs);
		if (!key) return null;
		const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
		if (!ok) return null;
		const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		const now = nowSec();
		if (payload.iss !== issuer) return null;
		if (!aud.includes(env.ACCESS_AUD)) return null;
		if (typeof payload.exp !== 'number' || payload.exp < now - 30) return null;
		if (typeof payload.nbf === 'number' && payload.nbf > now + 30) return null;
		return { email: payload.email || payload.common_name || 'service-token' };
	} catch {
		return null;
	}
}

/** For tests. */
export function _resetJwksCache() {
	jwksCache = { url: '', at: 0, keys: new Map() };
	lastAttempt = -Infinity;
	inflight = null;
}
