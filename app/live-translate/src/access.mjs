// Cloudflare Access check, done in the Worker as well as at the edge (defence in depth: a
// misconfigured Access application, or a request reaching the workers.dev URL, must not get
// an Azure token). Verifies the Cf-Access-Jwt-Assertion header against the team's JWKS.
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

const JWKS_TTL_MS = 60 * 60 * 1000;
let jwksCache = { url: '', at: 0, keys: new Map() };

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

async function getKey(certsUrl, kid, fetchImpl) {
	const now = Date.now();
	if (jwksCache.url !== certsUrl || now - jwksCache.at > JWKS_TTL_MS || !jwksCache.keys.has(kid)) {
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
	return jwksCache.keys.get(kid) || null;
}

/**
 * Returns the verified identity ({ email }) or null.
 * env: ACCESS_TEAM_DOMAIN (e.g. "heartbeat.cloudflareaccess.com"), ACCESS_AUD (application audience tag).
 */
export async function verifyAccess(request, env, { fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
	if (env.DEV_NO_ACCESS === '1') return { email: 'dev@localhost' };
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
		const key = await getKey(`${issuer}/cdn-cgi/access/certs`, header.kid, fetchImpl);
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
}
