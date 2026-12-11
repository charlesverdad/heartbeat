// End-to-end smoke test against `npm run dev` (wrangler dev with DEV_NO_ACCESS=1).
// Usage: node test/smoke.mjs [http://localhost:8794]
import assert from 'node:assert/strict';
const base = process.argv[2] || 'http://localhost:8794';
const ws = base.replace(/^http/, 'ws');
const ch = 'test'; // a fixed room from ROOMS
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const collect = (sock) => { const got = []; sock.onmessage = (e) => e.data !== 'pong' && got.push(JSON.parse(e.data)); return got; };
const opened = (sock) => new Promise((ok, fail) => { sock.onopen = ok; sock.onerror = fail; });

// pages and guards
assert.equal((await fetch(`${base}/c/${ch}`)).status, 200);
const ov = await fetch(`${base}/o/${ch}`);
assert.equal(ov.status, 200);
assert.equal(ov.headers.get('x-frame-options'), null, 'overlay must be frameable');
assert.equal((await fetch(`${base}/c/not-a-room`)).status, 404);
assert.equal((await fetch(`${base}/o/operator`)).status, 404);
{
	const r = await fetch(`${base}/freeshow/${ch}.fsoverlay?lines=3&size=999&pos=top`);
	assert.equal(r.status, 200);
	assert.match(r.headers.get('content-disposition'), /\.fsoverlay"$/);
	const { overlay } = await r.json();
	assert.equal(overlay.items[0].type, 'web');
	assert.equal(overlay.items[0].web.src, `${base}/o/${ch}?lang=vi&lines=3&size=54&pos=top`); // bad size ignored
	assert.equal((await fetch(`${base}/freeshow/not-a-room.fsoverlay`)).status, 404);
}
const short = await fetch(`${base}/${ch}`, { redirect: 'manual' });
assert.equal(short.status, 302);
assert.ok(short.headers.get('location').endsWith(`/c/${ch}`));
const home = await fetch(`${base}/`, { redirect: 'manual' });
assert.equal(home.status, 200, 'home page is public');
const homeHtml = await home.text();
assert.ok(homeHtml.includes('What are you translating today?') && homeHtml.includes('<meta name="rooms" content="') && homeHtml.includes('/operator#zoom'), 'home lists the jobs and rooms');
for (const f of ['/home.js', '/console.css', '/console-ui.js', '/status.mjs', '/phone.css']) assert.equal((await fetch(base + f)).status, 200, f);
const guide = await (await fetch(`${base}/guide`)).text();
assert.ok(guide.includes('<meta name="rooms" content="') && guide.includes(ch), 'guide lists rooms');
assert.equal((await fetch(`${base}/view.html`)).status, 404);
assert.equal((await fetch(`${base}/operator`)).headers.get('x-frame-options'), 'DENY');
const cfg = await (await fetch(`${base}/api/config`)).json();
assert.ok(cfg.phrases.length > 10);
assert.ok(cfg.rooms.includes(ch));
assert.ok((await fetch(`${base}/vendor/speech-sdk.min.js`)).ok);
for (const f of ['/operator.js', '/view.js', '/overlay.js', '/viewer.mjs', '/captions.mjs', '/pipeline.mjs', '/lag.mjs', '/app.css', '/vendor/qrcode.mjs', '/brand/heartbeat-lockup-black.svg', '/fonts/InterTight-Bold.woff2']) assert.equal((await fetch(base + f)).status, 200, f);

// guardrails: no LLM call for text that is not a sentence; sessions record usage and cost
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
assert.deepEqual(await (await post('/api/correct', { en: 'Mmm.' })).json(), { skipped: 'too short' });
const session = crypto.randomUUID();
const tok = await (await post('/api/token', { session, room: ch })).json();
assert.ok(tok.token && tok.budget.speechCapMinutes > 0, 'token carries today\'s budget');
const rep = await (await post('/api/session', { session, room: ch, audioSec: 3600, segments: 12, ended: true, stopReason: 'smoke' })).json();
assert.equal(rep.audioSec, 3600);
assert.equal(rep.speechUsd, 2.5);
assert.equal(rep.tokensIssued, 1);
const usage = await (await fetch(`${base}/api/usage`)).json();
assert.ok(usage.sessions.some((x) => x.id === session && x.stopReason === 'smoke'));
assert.equal((await post('/api/session', { session: 'nope' })).status, 400);

// publisher without our Origin is refused
const bad = new WebSocket(`${ws}/ws/pub/${ch}`, { headers: { Origin: 'https://evil.example' } });
await new Promise((ok) => { bad.onerror = ok; bad.onclose = ok; });

// early viewer, then publisher
const sub1 = new WebSocket(`${ws}/ws/sub/${ch}`); const got1 = collect(sub1); await opened(sub1);
const pub = new WebSocket(`${ws}/ws/pub/${ch}`, { headers: { Origin: base } }); await opened(pub);
pub.send(JSON.stringify({ t: 'clear' })); // the room is durable: start from an empty history
pub.send(JSON.stringify({ t: 'status', live: true, hidden: false }));
pub.send(JSON.stringify({ t: 'interim', seg: '1.0', en: 'God is', tr: { vi: 'Chúa là' } }));
pub.send(JSON.stringify({ t: 'final', seg: '1.0', en: 'God is good.', tr: { vi: 'Chúa là tốt lành.' }, lagMs: 900 }));
pub.send('garbage');
await sleep(400);
assert.equal(got1[0].t, 'snapshot');
const finals = got1.filter((m) => m.t === 'final');
assert.ok(got1.some((m) => m.t === 'clear'));
assert.equal(finals.length, 1);
assert.equal(finals[0].tr.vi, 'Chúa là tốt lành.');
assert.ok(got1.some((m) => m.t === 'interim'));
assert.ok(got1.some((m) => m.t === 'status' && m.live && m.pub));

// viewers cannot publish
sub1.send(JSON.stringify({ t: 'final', seg: '9.9', en: 'spoof', tr: {} }));
await sleep(200);

// late viewer gets history
const sub2 = new WebSocket(`${ws}/ws/sub/${ch}`); const got2 = collect(sub2); await opened(sub2);
await sleep(300);
assert.equal(got2[0].t, 'snapshot');
assert.deepEqual(got2[0].cues.map((c) => c.en), ['God is good.']);

// hide: nothing stored or sent, snapshot empty
pub.send(JSON.stringify({ t: 'status', live: true, hidden: true }));
pub.send(JSON.stringify({ t: 'final', seg: '1.5', en: 'private prayer', tr: { vi: 'x' } }));
await sleep(300);
assert.ok(!got1.some((m) => m.en === 'private prayer'));
const sub3 = new WebSocket(`${ws}/ws/sub/${ch}`); const got3 = collect(sub3); await opened(sub3);
await sleep(300);
assert.deepEqual(got3[0].cues, []);
assert.equal(got3[0].status.hidden, true);

// the operator hears how many are watching; its own preview frame does not count
{
	// Other real viewers (a phone, FreeShow) may be on this room: compare against a count taken now.
	const ops = collect(pub);
	const sub4 = new WebSocket(`${ws}/ws/sub/${ch}`); await opened(sub4);
	await sleep(300);
	const before = ops.filter((m) => m.t === 'viewers').at(-1)?.n;
	assert.ok(before >= 4, 'sub1-4 counted');
	const prev = new WebSocket(`${ws}/ws/sub/${ch}?preview=1`); await opened(prev);
	await sleep(200);
	assert.equal(ops.filter((m) => m.t === 'viewers').at(-1)?.n, before, 'preview must not count');
	sub4.close();
	await sleep(300);
	assert.equal(ops.filter((m) => m.t === 'viewers').at(-1)?.n, before - 1, 'a viewer leaving is counted');
	prev.close();
}

// a second operator page replaces the first (close code 4000)
const closed = new Promise((ok) => (pub.onclose = (e) => ok(e.code)));
const pub2 = new WebSocket(`${ws}/ws/pub/${ch}`, { headers: { Origin: base } }); await opened(pub2);
assert.equal(await closed, 4000);

// ping is auto-answered
const pong = new Promise((ok) => (sub2.onmessage = (e) => e.data === 'pong' && ok()));
sub2.send('ping'); await pong;

pub2.send(JSON.stringify({ t: 'status', live: false, hidden: false }));
pub2.send(JSON.stringify({ t: 'clear' }));
await sleep(200);
for (const s of [sub1, sub2, sub3, pub2]) s.close();
console.log('smoke ok');
