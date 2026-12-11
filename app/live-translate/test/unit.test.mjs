import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePublisherMessage, isRoom, parseRooms, MAX_TEXT, zoomCaptionUrl } from '../src/protocol.mjs';
import { verifyAccess, _resetJwksCache } from '../src/access.mjs';
import { finalLagMs, percentile } from '../public/lag.mjs';
import { textFor, channelFromPath, chunkText } from '../public/viewer.mjs';

const CH = 'sydney';

test('rooms are fixed slugs from config; routes cannot be rooms', () => {
	const rooms = parseRooms(' Sydney, gold-coast,operator,api,bad room,-x,test,sydney ');
	assert.deepEqual(rooms, ['sydney', 'gold-coast', 'test']);
	assert.ok(isRoom('gold-coast', rooms));
	for (const bad of ['', 'melbourne', 'SYDNEY', 'operator', '../../etc', null, 'sydney/x']) assert.equal(isRoom(bad, rooms), false);
	assert.deepEqual(parseRooms(undefined), []);
});

test('publisher messages are validated and normalised', () => {
	assert.deepEqual(parsePublisherMessage(JSON.stringify({ t: 'interim', seg: '1.100', en: ' hello ', tr: { vi: 'xin chào', xx: 'no', fa: 5 } })), {
		t: 'interim',
		seg: '1.100',
		en: 'hello',
		tr: { vi: 'xin chào' },
	});
	const f = parsePublisherMessage(JSON.stringify({ t: 'final', seg: '2.5', en: 'a', tr: {}, lagMs: 1234.6 }));
	assert.equal(f.lagMs, 1235);
	assert.deepEqual(parsePublisherMessage('{"t":"status","live":true,"hidden":"yes"}'), { t: 'status', live: true, hidden: false });
	assert.deepEqual(parsePublisherMessage('{"t":"clear"}'), { t: 'clear' });
});

test('two-way: a line spoken in another language keeps its src; English or junk does not', () => {
	const m = (src) => parsePublisherMessage(JSON.stringify({ t: 'final', seg: '3.1', en: 'Thank you.', tr: { vi: 'Cảm ơn anh.' }, src }));
	assert.equal(m('vi').src, 'vi');
	assert.equal(m('en').src, undefined);
	assert.equal(m('xx').src, undefined);
	assert.equal(m(5).src, undefined);
	assert.equal(parsePublisherMessage(JSON.stringify({ t: 'interim', seg: '3.2', en: 'Yes', tr: {}, src: 'fa' })).src, 'fa');
});

test('bad publisher messages are dropped', () => {
	for (const raw of ['nope', '{}', '{"t":"final"}', '{"t":"final","seg":"bad seg!","en":"x"}', '{"t":"evil"}', 'x'.repeat(30000), null, '[1]']) {
		assert.equal(parsePublisherMessage(raw), null, String(raw).slice(0, 30));
	}
});

test('control characters are stripped and long text is capped', () => {
	const m = parsePublisherMessage(JSON.stringify({ t: 'final', seg: 's', en: 'a\u0000b\u001bc', tr: { vi: 'y'.repeat(MAX_TEXT + 50) } }));
	assert.equal(m.en, 'abc');
	assert.equal(m.tr.vi.length, MAX_TEXT);
});

test('lag and percentiles', () => {
	// spoken end = 1000 + (20000000+5000000)/1e4 = 3500 ms; now 4700 → 1200 ms behind
	assert.equal(finalLagMs(4700, 1000, 20_000_000, 5_000_000), 1200);
	assert.equal(finalLagMs(0, 1000, 0, 0), 0);
	assert.equal(percentile([], 50), null);
	assert.equal(percentile([5, 1, 3], 50), 3);
	assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('viewer helpers', () => {
	const cue = { en: 'hello', tr: { vi: 'xin chào' } };
	assert.equal(textFor(cue, 'vi'), 'xin chào');
	assert.equal(textFor(cue, 'en'), 'hello');
	assert.equal(textFor(cue, 'fa'), '');
	assert.equal(textFor(null, 'vi'), '');
	assert.equal(channelFromPath(`/c/${CH}`), CH);
	assert.equal(channelFromPath('/c/Not_A_Room'), null);
});

// ---------------------------------------------------------------- Cloudflare Access JWT
const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function makeIssuer() {
	const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
	const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
	const sign = async (payload, header = { alg: 'RS256', kid: 'k1', typ: 'JWT' }) => {
		const h = b64url(JSON.stringify(header));
		const p = b64url(JSON.stringify(payload));
		const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
		return `${h}.${p}.${b64url(sig)}`;
	};
	const fetchImpl = async () => new Response(JSON.stringify({ keys: [jwk] }));
	return { sign, fetchImpl };
}

const ENV = { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud123' };
const NOW = 1_800_000_000;
const req = (jwt) => new Request('https://x/api/token', { headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} });

test('Access: a valid token is accepted', async () => {
	_resetJwksCache();
	const { sign, fetchImpl } = await makeIssuer();
	const jwt = await sign({ iss: 'https://team.cloudflareaccess.com', aud: ['aud123'], exp: NOW + 60, email: 'op@example.org' });
	assert.deepEqual(await verifyAccess(req(jwt), ENV, { fetchImpl, nowSec: () => NOW }), { email: 'op@example.org' });
});

test('Access: wrong audience, issuer, expiry, signature or missing header are refused', async () => {
	_resetJwksCache();
	const { sign, fetchImpl } = await makeIssuer();
	const other = await makeIssuer();
	const opts = { fetchImpl, nowSec: () => NOW };
	const base = { iss: 'https://team.cloudflareaccess.com', aud: ['aud123'], exp: NOW + 60 };
	assert.equal(await verifyAccess(req(await sign({ ...base, aud: ['other'] })), ENV, opts), null);
	assert.equal(await verifyAccess(req(await sign({ ...base, iss: 'https://evil.cloudflareaccess.com' })), ENV, opts), null);
	assert.equal(await verifyAccess(req(await sign({ ...base, exp: NOW - 120 })), ENV, opts), null);
	assert.equal(await verifyAccess(req(await other.sign(base)), ENV, opts), null); // signed by a different key, same kid
	assert.equal(await verifyAccess(req(await sign(base, { alg: 'none', kid: 'k1' })), ENV, opts), null);
	assert.equal(await verifyAccess(req(null), ENV, opts), null);
	assert.equal(await verifyAccess(req('a.b'), ENV, opts), null);
});

test('Access: fails closed when not configured; dev bypass only with the explicit flag', async () => {
	assert.equal(await verifyAccess(req('x.y.z'), {}), null);
	assert.deepEqual(await verifyAccess(req(null), { DEV_NO_ACCESS: '1' }), { email: 'dev@localhost' });
	assert.equal(await verifyAccess(req(null), { DEV_NO_ACCESS: 'true' }), null);
});

test('caption lines break at punctuation, then words, and never exceed the limit', () => {
	const vi = 'Vào thời điểm này, người mẹ muốn là con gái đi học đại học, con gái đang tìm việc làm, Dora có đối xử tốt với cô ấy không, không không, không ai trong số họ quan trọng. Cô ấy chỉ khóc thôi.';
	const lines = chunkText(vi, 40);
	for (const l of lines) assert.ok(l.length <= 40, l);
	assert.equal(lines.join(' '), vi.replace(/\s+/g, ' '));
	assert.ok(lines[0].endsWith(','), lines[0]); // clause break preferred over a mid-phrase cut
	assert.deepEqual(chunkText('short', 50), ['short']);
	assert.deepEqual(chunkText('', 50), []);
	const zh = '我们领受恩典而不是赚取恩典我们领受恩典而不是赚取恩典我们领受恩典';
	for (const l of chunkText(zh, 10)) assert.ok(l.length <= 10);
	assert.equal(chunkText(zh, 10).join(''), zh);
});

test('only Zoom caption links are relayed, with seq and lang added', () => {
	const ok = zoomCaptionUrl('https://wmcc.zoom.us/closedcaption?id=123&ns=abc&expire=86400&sparams=id%2Cns%2Cexpire&signature=xyz', 7, 'vi-VN');
	const u = new URL(ok);
	assert.equal(u.hostname, 'wmcc.zoom.us');
	assert.equal(u.searchParams.get('seq'), '7');
	assert.equal(u.searchParams.get('lang'), 'vi-VN');
	assert.equal(u.searchParams.get('signature'), 'xyz');
	assert.equal(zoomCaptionUrl('https://evil.example/closedcaption?id=1', 1, 'vi-VN'), null);
	assert.equal(zoomCaptionUrl('https://zoom.us.evil.example/closedcaption', 1, 'vi-VN'), null);
	assert.equal(zoomCaptionUrl('http://wmcc.zoom.us/closedcaption', 1, 'vi-VN'), null);
	assert.equal(zoomCaptionUrl('https://wmcc.zoom.us/other', 1, 'vi-VN'), null);
	assert.equal(zoomCaptionUrl('https://user:pw@wmcc.zoom.us/closedcaption', 1, 'vi-VN'), null);
	assert.equal(zoomCaptionUrl('https://wmcc.zoom.us/closedcaption', 0, 'vi-VN'), null);
	assert.equal(new URL(zoomCaptionUrl('https://wmcc.zoom.us/closedcaption', 1, 'bad')).searchParams.get('lang'), 'en-US');
	assert.ok(zoomCaptionUrl(' "https://us02wmcc.zoom.us/closedcaption/?id=1&signature=x" ', 2, 'vi-VN'));
	assert.ok(zoomCaptionUrl('https://wmcc.zoom.com/closedcaption?id=1', 2, 'vi-VN'));
});

test('language on demand: offer, viewer language messages and per-language counts', async () => {
	const { parsePublisherMessage: pub, parseViewerMessage, countLangs, viewerLang } = await import('../src/protocol.mjs');
	assert.deepEqual(pub(JSON.stringify({ t: 'offer', langs: ['fa', 'vi', 'xx', 'en'] })), { t: 'offer', langs: ['vi', 'fa'] });
	assert.deepEqual(pub(JSON.stringify({ t: 'offer', langs: 'vi' })), { t: 'offer', langs: [] });
	assert.deepEqual(parseViewerMessage(JSON.stringify({ t: 'lang', lang: 'fa' })), { t: 'lang', lang: 'fa' });
	assert.equal(parseViewerMessage(JSON.stringify({ t: 'lang', lang: 'xx' })), null);
	assert.equal(parseViewerMessage(JSON.stringify({ t: 'final', en: 'x' })), null);
	assert.equal(parseViewerMessage('x'.repeat(300)), null);
	assert.equal(viewerLang('zh-Hant'), 'zh-Hant');
	assert.equal(viewerLang('<b>'), '');
	assert.deepEqual(countLangs(['vi', 'vi', 'fa', '', 'en']), { vi: 2, fa: 1, en: 1 });
});

test('setup: destinations decide which console sections show', async () => {
	const { normalizeDest, sectionsFor } = await import('../public/setup.mjs');
	assert.deepEqual(normalizeDest(['zoom', 'phones', 'phones', 'bogus']), ['phones', 'zoom']);
	assert.equal(normalizeDest([]), null);
	assert.equal(normalizeDest('phones'), null);
	assert.deepEqual(sectionsFor(['phones']), { phones: true, freeshow: false, zoom: false });
	assert.deepEqual(sectionsFor(['livestream']), { phones: false, freeshow: true, zoom: false });
	assert.deepEqual(sectionsFor(['projector', 'zoom']), { phones: false, freeshow: true, zoom: true });
	assert.deepEqual(sectionsFor(['zoom']), { phones: false, freeshow: true, zoom: true }); // look options style the camera page
	assert.deepEqual(sectionsFor(undefined), { phones: true, freeshow: true, zoom: true }); // no setup: everything
});

// ---- retention (privacy: nothing said lingers)
import { CUE_TTL_MS, LOG_KEEP_MS, STOP_GRACE_MS, cutoff, logCutoff, nextAlarm, purgeDue } from '../src/retention.mjs';

test('retention: room lines live 3 hours, the session log a week', () => {
	const now = Date.UTC(2026, 11, 13, 1);
	assert.equal(cutoff(now), now - 3 * 3600e3);
	assert.equal(logCutoff(now), now - 7 * 86400e3);
	assert.ok(CUE_TTL_MS < LOG_KEEP_MS && STOP_GRACE_MS < CUE_TTL_MS);
});

test('retention: the alarm fires for the earliest of expiry and a Stop clear-out, never in the past', () => {
	const now = 1_000_000_000;
	assert.equal(nextAlarm(now, null, null), null);
	assert.equal(nextAlarm(now, now - 1000, null), now - 1000 + CUE_TTL_MS);
	assert.equal(nextAlarm(now, now, now + STOP_GRACE_MS), now + STOP_GRACE_MS);
	assert.equal(nextAlarm(now, now - 2 * CUE_TTL_MS, null), now + 1000); // overdue: soon, not in the past
	assert.equal(purgeDue(now, null), false);
	assert.equal(purgeDue(now, now + 1), false);
	assert.equal(purgeDue(now, now), true);
});
