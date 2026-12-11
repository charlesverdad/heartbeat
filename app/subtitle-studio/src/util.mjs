// Small helpers shared by the page API and the runner API.

export class HttpError extends Error {
	constructor(status, message, code = undefined) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export function json(body, status = 200, headers = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
	});
}

export async function readJson(request, max = 2_000_000) {
	const len = Number(request.headers.get('content-length') || 0);
	if (len > max) throw new HttpError(413, 'body too large');
	const text = await request.text();
	if (text.length > max) throw new HttpError(413, 'body too large');
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		throw new HttpError(400, 'invalid JSON');
	}
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** sha1(text) as 12 hex chars: the same value as the Python pipeline's sentence hash. */
export async function textHash(text) {
	return hex(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))).slice(0, 12);
}

/** MD5 of bytes, as 32 hex chars. Not for security: it is the checksum Drive and rclone speak too. */
export async function md5hex(buf) {
	return hex(await crypto.subtle.digest('MD5', buf));
}

export async function sha256hex(text) {
	return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export function randomId(bytes = 16) {
	return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Constant-time compare of two hex strings of equal length. */
export function safeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

export const LANGS = ['fa', 'zh'];
const SIZES = ['M', 'L', 'XL'];
const POS = ['top', 'bottom'];
const LOOKS = ['outline', 'box'];
const COLORS = ['white', 'yellow'];
const LAYOUTS = ['split', 'stacked', 'custom'];

/** Validate a style against the enums in API.md; returns a clean copy or throws 400. */
export function validateStyle(style) {
	const bad = (m) => {
		throw new HttpError(400, `style: ${m}`);
	};
	if (!style || typeof style !== 'object') bad('missing');
	if (!LAYOUTS.includes(style.layout)) bad('layout');
	if (!Array.isArray(style.subs) || style.subs.length < 1 || style.subs.length > 2) bad('1 or 2 subtitles');
	const subs = style.subs.map((s) => {
		if (!s || typeof s !== 'object') bad('subtitle');
		if (!LANGS.includes(s.lang)) bad('lang');
		if (!SIZES.includes(s.size)) bad('size');
		if (!POS.includes(s.pos)) bad('pos');
		if (!LOOKS.includes(s.look)) bad('look');
		if (!COLORS.includes(s.color)) bad('color');
		return { lang: s.lang, size: s.size, pos: s.pos, look: s.look, color: s.color };
	});
	if (subs.length === 2 && subs[0].lang === subs[1].lang) bad('two different languages');
	return { layout: style.layout, subs };
}

/** An artifact key under a job: plain path segments only. */
export function checkKey(key) {
	if (typeof key !== 'string' || !key || key.length > 200) throw new HttpError(400, 'bad key');
	if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(key)) throw new HttpError(400, 'bad key');
	if (key.split('/').some((p) => p === '.' || p === '..')) throw new HttpError(400, 'bad key');
	return key;
}

export const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,100}$/;

/** A recording in a folder on the church computer: an opaque id (hash of the file name), never a path. */
export const LOCAL_ID = /^local-[0-9a-f]{32}$/;
