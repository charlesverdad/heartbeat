// The phone and overlay connection (public/viewer.mjs subscribe): one socket at a time, each line delivered once,
// however a phone sleeps, wakes and leaves the page. Lines were seen three times on a phone until a refresh.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const sockets = [];
class FakeSocket {
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		sockets.push(this);
	}
	send(d) {
		this.sent.push(d);
	}
	close() {
		if (this.readyState >= 2) return;
		this.readyState = 2; // closing; the close event comes later (as on a phone waking up)
	}
	// test helpers
	opened() {
		this.readyState = 1;
		this.onopen?.();
	}
	closedNow() {
		this.readyState = 3;
		this.onclose?.();
	}
	msg(m) {
		if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(m) });
	}
}
const listeners = {};
const on = (name, fn) => (listeners[name] ||= []).push(fn);
const fire = (name, ev = {}) => (listeners[name] || []).forEach((fn) => fn(ev));
globalThis.WebSocket = FakeSocket;
globalThis.location = { protocol: 'https:', host: 'example.test' };
globalThis.document = { visibilityState: 'visible', addEventListener: on };
globalThis.window = { addEventListener: on };

const { subscribe } = await import('../public/viewer.mjs');

let finals;
const live = () => sockets.filter((s) => s.readyState <= 1);
const broadcast = (m) => sockets.forEach((s) => s.msg(m)); // the room sends to every socket it holds
const flush = () => new Promise((r) => setTimeout(r, 1200)); // past the first reconnect delay

beforeEach(() => {
	sockets.length = 0;
	for (const k of Object.keys(listeners)) delete listeners[k];
	finals = [];
});

const start = () => subscribe('sydney', { onFinal: (m) => finals.push(m.id), onSnapshot: () => {} });

test('a wake while the old socket is still closing leaves one live socket, and lines arrive once', async () => {
	const sub = start();
	sockets[0].opened();
	broadcast({ t: 'final', id: 1, en: 'a' });
	sockets[0].close(); // the watchdog gave up on it while the phone slept
	fire('visibilitychange'); // the phone wakes: a new socket at once
	sockets[1].opened();
	sockets[0].closedNow(); // the old close event lands late: it must not schedule another socket
	await flush();
	assert.equal(sockets.length, 2);
	assert.equal(live().length, 1);
	broadcast({ t: 'final', id: 2, en: 'b' });
	assert.deepEqual(finals, [1, 2]);
	sub.close();
	sockets.forEach((s) => s.readyState < 3 && s.closedNow()); // end each socket so its timers stop
});

test('a wake during a pending reconnect does not open a second socket when the timer fires', async () => {
	const sub = start();
	sockets[0].opened();
	sockets[0].closedNow(); // dropped: a reconnect is scheduled
	fire('visibilitychange'); // and the phone wakes before it fires
	await flush();
	assert.equal(sockets.length, 2);
	sockets[1].opened();
	broadcast({ t: 'final', id: 7, en: 'x' });
	assert.deepEqual(finals, [7]);
	sub.close();
	sockets.forEach((s) => s.readyState < 3 && s.closedNow()); // end each socket so its timers stop
});

test('back/forward cache: leaving and coming back keeps one socket', async () => {
	const sub = start();
	sockets[0].opened();
	fire('pagehide');
	fire('pageshow', { persisted: true });
	sockets[0].closedNow(); // the close of the page-hide socket lands after the return
	await flush();
	assert.equal(live().length, 1);
	sub.close();
	sockets.forEach((s) => s.readyState < 3 && s.closedNow()); // end each socket so its timers stop
});

test('a line repeated by the room or a stray socket is delivered once; Clear starts afresh', () => {
	const sub = start();
	sockets[0].opened();
	sockets[0].msg({ t: 'snapshot', cues: [{ id: 3 }], status: {} });
	sockets[0].msg({ t: 'final', id: 3 });
	sockets[0].msg({ t: 'final', id: 4 });
	sockets[0].msg({ t: 'final', id: 4 });
	sockets[0].msg({ t: 'clear' });
	sockets[0].msg({ t: 'final', id: 4 });
	assert.deepEqual(finals, [4, 4]);
	sub.close();
	sockets.forEach((s) => s.readyState < 3 && s.closedNow()); // end each socket so its timers stop
});
