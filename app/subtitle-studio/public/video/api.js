// Talking to the Page API (see app/subtitle-studio/API.md). Errors are turned into plain words.

export class ApiError extends Error {
	constructor(status, body) {
		super(body?.error || `error ${status}`);
		this.status = status;
		this.code = body?.code;
		this.body = body;
	}
}

export async function api(method, path, body, { keepalive = false } = {}) {
	let res;
	try {
		res = await fetch('/video/api' + path, {
			method,
			headers: body !== undefined ? { 'content-type': 'application/json' } : {},
			body: body !== undefined ? JSON.stringify(body) : undefined,
			credentials: 'same-origin',
			keepalive,
		});
	} catch {
		throw new ApiError(0, { error: 'network' });
	}
	const text = await res.text();
	let data = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = { error: text.slice(0, 200) };
	}
	if (!res.ok) throw new ApiError(res.status, data);
	return data;
}

const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');

/** What to tell a person about a failed call. */
export function say(e) {
	if (!(e instanceof ApiError)) return 'Something went wrong. Try again.';
	if (e.status === 0) return "Can't reach the server. Check your connection and try again.";
	if (e.status === 401) return 'Your sign-in has expired. Reload the page to sign in again.';
	if (e.status === 403) return "That wasn't allowed. Reload the page and try again.";
	if (e.status === 404) return "That can't be found any more.";
	if (e.status === 413) return 'That is too big. Videos can be up to 8 GB.';
	// The Worker's own words for a limit it enforces (too many videos, no storage room).
	if (e.status === 429 && (e.code === 'job_limit' || e.code === 'storage_limit') && e.message) return sentence(e.message);
	if (e.status === 429) return 'Too many requests. Wait a minute and try again.';
	if (e.status === 409) {
		if (e.code === 'locked') return "That step has already been finished, so it can't be changed here. Reload to see where the video is.";
		if (e.code === 'conflict') return 'The English for that line changed after you saw it. Reload the page to see the latest.';
		if (e.code === 'wrong_state' || e.code === 'wrong_stage') return 'The video has already moved on, maybe from another tab or by someone else.';
		return sentence(e.message);
	}
	return e.message ? sentence(e.message) : 'Something went wrong. Try again.';
}

export const artifact = (id, key) => `/video/api/jobs/${id}/artifact/${key}`;

/** sha1(text)[:12], the same hash the Worker keeps for each line. */
export async function textHash(text) {
	const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
}
export const normText = (t) => t.replace(/\s+/g, ' ').trim();

export const loadSentences = (id) => api('GET', `/jobs/${id}/sentences`);
