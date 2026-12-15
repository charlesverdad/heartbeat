// Remote control: an operator's phone presses a running operator page's buttons, through the room's Durable Object.
// The operator page keeps the microphone and Azure; this page only sends presses and shows what the page reports.
import { describeRoom, levelBar, lineText, pill, roomName } from '/remote-core.mjs';

const $ = (id) => document.getElementById(id);
const KEEP_LINES = 8;
const ACK_TIMEOUT_MS = 20000;

let room = '';
let ws = null;
let backoff = 500;
let failures = 0; // connection attempts in a row that never opened (an expired sign-in looks like this)
let pingTimer = null;
let watchdog = null;
let pub = false; // the room says an operator page is connected
let op = null; // the operator page's latest state
let lines = [];
let interim = null;
const pending = new Map(); // command id → { cmd, timer }
let volumeTouchedAt = 0;
let stopArmed = null;
let clearArmed = null;

// ---------------------------------------------------------------- rooms
async function loadRooms() {
	$('rooms-note').textContent = 'Looking…';
	try {
		const res = await fetch('/api/rooms', { cache: 'no-store' });
		if (!res.ok) throw new Error(res.status === 403 ? 'Sign in again (reload this page).' : `error ${res.status}`);
		const { rooms } = await res.json();
		const list = $('rooms');
		list.innerHTML = '';
		for (const r of rooms) {
			const d = describeRoom(r);
			const li = document.createElement('li');
			const b = document.createElement('button');
			b.type = 'button';
			b.disabled = !d.usable;
			const dot = document.createElement('span');
			dot.className = `dot ${d.dot}`;
			const text = document.createElement('span');
			text.className = 'name';
			text.textContent = roomName(r.room);
			const what = document.createElement('span');
			what.className = 'what';
			what.textContent = d.what;
			b.append(dot, text, what);
			b.onclick = () => choose(r.room);
			li.append(b);
			list.append(li);
		}
		const open = rooms.filter((r) => r.pub).length;
		$('rooms-note').textContent = open ? '' : 'No operator page is open right now. Open one on the computer, then Refresh.';
	} catch (e) {
		$('rooms-note').textContent = `Could not load the rooms: ${e.message || e}`;
	}
}

function choose(r) {
	room = r;
	history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(r)}`);
	$('room-name').textContent = roomName(r);
	$('pick').hidden = true;
	$('ctl').hidden = false;
	op = null;
	pub = false;
	lines = [];
	interim = null;
	$('result').textContent = '';
	render();
	renderLines();
	connect();
}

function back() {
	room = '';
	disconnect();
	history.replaceState(null, '', location.pathname);
	$('ctl').hidden = true;
	$('pick').hidden = false;
	loadRooms();
}

// ---------------------------------------------------------------- socket
function setConn(text, cls = '') {
	$('conn').textContent = text;
	$('conn').className = `pill ${cls}`;
}

function disconnect() {
	const old = ws;
	ws = null;
	clearInterval(pingTimer);
	pingTimer = null;
	clearTimeout(watchdog);
	try {
		old?.close();
	} catch {}
	for (const [, p] of pending) clearTimeout(p.timer);
	pending.clear();
	setConn('offline');
}

function connect() {
	disconnect();
	if (!room) return;
	const proto = location.protocol === 'https:' ? 'wss' : 'ws';
	const sock = new WebSocket(`${proto}://${location.host}/ws/pub/${encodeURIComponent(room)}/remote`);
	ws = sock;
	setConn('connecting…', 'warn');
	const alive = () => {
		clearTimeout(watchdog);
		watchdog = setTimeout(() => ws === sock && sock.close(), 60000);
	};
	sock.onopen = () => {
		backoff = 500;
		failures = 0;
		if ($('result').dataset.conn) say('');
		setConn('connected', 'ok');
		pingTimer = setInterval(() => sock.readyState === 1 && sock.send('ping'), 25000);
		alive();
	};
	sock.onclose = () => {
		if (ws !== sock) return; // replaced on purpose
		clearInterval(pingTimer);
		if (!pingTimer) failures += 1; // never opened
		pingTimer = null;
		if (failures >= 3) {
			say('Cannot reach the room. If this keeps happening, reload this page to sign in again.', true);
			$('result').dataset.conn = '1';
		}
		setConn('reconnecting…', 'warn');
		op = null;
		render();
		setTimeout(() => ws === sock && connect(), backoff + Math.random() * 300);
		backoff = Math.min(backoff * 2, 10000);
	};
	sock.onerror = () => {};
	sock.onmessage = (ev) => {
		alive();
		if (typeof ev.data !== 'string' || ev.data[0] !== '{') return;
		let m;
		try {
			m = JSON.parse(ev.data);
		} catch {
			return;
		}
		onMessage(m);
	};
}

function onMessage(m) {
	switch (m.t) {
		case 'snapshot':
			pub = !!m.status?.pub;
			lines = (m.cues || []).slice(-KEEP_LINES);
			interim = m.interim || null;
			renderLines();
			render();
			break;
		case 'status':
			pub = !!m.pub;
			if (!pub) op = null;
			render();
			break;
		case 'opstate':
			pub = true;
			op = m;
			render();
			break;
		case 'ack':
			onAck(m);
			break;
		case 'interim':
			interim = m;
			renderLines();
			break;
		case 'final':
			lines.push(m);
			if (lines.length > KEEP_LINES) lines.shift();
			interim = null;
			renderLines();
			break;
		case 'clear':
			lines = [];
			interim = null;
			renderLines();
			break;
	}
}

// ---------------------------------------------------------------- presses
function send(cmd, value, extra = {}) {
	if (!ws || ws.readyState !== 1) return say('Not connected to the room yet.', true);
	const id = crypto.randomUUID().slice(0, 18);
	const timer = setTimeout(() => {
		pending.delete(id);
		say('No answer from the computer. Check that its operator page is still open.', true);
		render();
	}, ACK_TIMEOUT_MS);
	pending.set(id, { cmd, key: extra.key, value, timer });
	ws.send(JSON.stringify({ t: 'cmd', cmd, id, ...(value !== undefined ? { value } : {}), ...extra }));
	if (TEXT_KEYS.includes(extra.key)) $('today-saved').textContent = 'Saving…';
	else if (cmd !== 'volume') say(cmd === 'start' ? 'Starting on the computer…' : 'Sent…');
	render();
}

function onAck(m) {
	const p = pending.get(m.id);
	if (!p) return; // another phone's press, or one that timed out
	clearTimeout(p.timer);
	pending.delete(m.id);
	if (TEXT_KEYS.includes(p.key)) $('today-saved').textContent = m.ok ? 'Saved on the computer.' : '';
	// Refused: a switch or list shows the computer's value again straight away.
	if (!m.ok && p.key && !TEXT_KEYS.includes(p.key)) delete touched[p.key];
	if (!m.ok) say(m.error || 'The computer could not do that.', true);
	else if (p.key === 'fix') {
		if ($('fix').value.trim() === p.value) $('fix').value = ''; // not a next name already being typed
		say('Added. The next sentences use it.');
	} else if (p.cmd !== 'volume' && !TEXT_KEYS.includes(p.key)) say('Done.');
	render();
}

function say(text, bad = false) {
	delete $('result').dataset.conn;
	$('result').textContent = text;
	$('result').classList.toggle('bad', bad);
}

const busy = (cmd) => [...pending.values()].some((p) => p.cmd === cmd);
const busyKey = (key) => [...pending.values()].some((p) => p.key === key);

// ---------------------------------------------------------------- the operator page's own controls
// Each [data-key] control is the operator page's control of that name: changing it here changes it there. The page's
// state comes back every second; a control this phone touched a moment ago (or is typing in) keeps what it shows.
const TEXT_KEYS = ['passage', 'notes', 'extra'];
const touched = {}; // key → when this phone last changed it
const textTimers = {};
const controls = () => document.querySelectorAll('[data-key]');
function sendSet(key, value) {
	touched[key] = performance.now();
	send('set', value, { key });
}
for (const el of controls()) {
	const key = el.dataset.key;
	if (el.type === 'checkbox') el.onchange = () => sendSet(key, el.checked);
	else if (el.tagName === 'SELECT') el.onchange = () => sendSet(key, el.value);
	else {
		// Typing: sent a moment after the last key, and at once when the field is left.
		el.oninput = () => {
			touched[key] = performance.now();
			$('today-saved').textContent = '';
			clearTimeout(textTimers[key]);
			textTimers[key] = setTimeout(() => sendSet(key, el.value), 900);
		};
		el.onchange = () => {
			clearTimeout(textTimers[key]);
			sendSet(key, el.value);
		};
	}
}
$('fix-form').onsubmit = (e) => {
	e.preventDefault();
	const name = $('fix').value.trim();
	if (name) send('set', name, { key: 'fix' });
};

let micsShown = '';
function renderMirror(ready) {
	const texts = (ready && op.texts) || {};
	for (const el of document.querySelectorAll('[data-text]')) {
		el.textContent = texts[el.dataset.text] || '';
		if (el.hasAttribute('data-hide-empty')) el.hidden = !el.textContent;
	}
	$('attention').hidden = !texts['att-title'];
	for (const el of document.querySelectorAll('[data-live]')) el.hidden = !(ready && op.running);
	// The input list, as on the computer ("another app or tab" needs the computer, so it is shown but not choosable).
	const mics = (ready && op.mics) || [];
	const sig = JSON.stringify(mics);
	if (sig !== micsShown) {
		micsShown = sig;
		$('mic').replaceChildren(...mics.map((m) => Object.assign(document.createElement('option'), { value: m.v, textContent: m.off ? `${m.l} (on the computer)` : m.l, disabled: m.off })));
	}
	const now = performance.now();
	for (const el of [...controls(), $('fix')]) {
		const key = el.dataset.key || 'fix';
		const c = ready && op.controls ? op.controls[key] : null;
		const row = el.closest('[data-row]') || el;
		row.hidden = !c || c.hid;
		if (!c) continue;
		el.disabled = c.off;
		if (el === $('fix')) continue;
		// What the computer has, unless this phone changed it a moment ago (its own echo would undo the typing).
		// Untouched fields always take the computer's text (a field focused before the first state arrived too).
		const since = key in touched ? now - touched[key] : Infinity;
		const typing = TEXT_KEYS.includes(key) && key in touched && (document.activeElement === el || since < 3000);
		if (typing || busyKey(key) || since < 1500) continue;
		if (el.tagName === 'SELECT' && key !== 'mic' && c.opts) {
			// The choices' words as on the computer ("English and Farsi" when Farsi is the first language).
			const sig = JSON.stringify(c.opts);
			if (el.dataset.opts !== sig) {
				el.dataset.opts = sig;
				el.replaceChildren(...c.opts.map((o) => Object.assign(document.createElement('option'), { value: o.v, textContent: o.l, disabled: o.off })));
			}
		}
		if (el.type === 'checkbox') el.checked = c.v;
		else if (el.value !== c.v) el.value = c.v;
	}
	// A card with nothing on the operator page in this mode (Where captions show, in a Zoom class) goes too.
	for (const card of document.querySelectorAll('[data-card]')) card.hidden = ![...card.querySelectorAll('[data-row]')].some((r) => !r.hidden);
	if (!ready) $('fix').closest('[data-row]').hidden = true;
}

$('start').onclick = () => {
	if (!op) return;
	if (!op.running) {
		// Lines from earlier: ask, as the computer does, whether to clear them first.
		if (!op.history) return send('start');
		const n = op.history;
		$('start-ask-text').textContent = `${n === 1 ? 'One line' : `${n} lines`} from earlier ${n === 1 ? 'is' : 'are'} still in the transcript and on the phones and screens. Clear ${n === 1 ? 'it' : 'them'} before starting?`;
		$('start-ask').hidden = false;
		return;
	}
	// Stopping ends captions for everyone in the room: a second tap confirms (a pocket press must not do it).
	if (!stopArmed) {
		stopArmed = setTimeout(() => {
			stopArmed = null;
			render();
		}, 4000);
		render();
		return;
	}
	clearTimeout(stopArmed);
	stopArmed = null;
	send('stop');
};
$('start-clear').onclick = () => (($('start-ask').hidden = true), send('start', undefined, { clear: true }));
$('start-keep').onclick = () => (($('start-ask').hidden = true), send('start', undefined, { clear: false }));
$('start-cancel').onclick = () => ($('start-ask').hidden = true);
// Clearing empties every phone and screen in the room: a second tap confirms.
$('clear').onclick = () => {
	if (!clearArmed) {
		clearArmed = setTimeout(() => {
			clearArmed = null;
			render();
		}, 4000);
		return render();
	}
	clearTimeout(clearArmed);
	clearArmed = null;
	send('clear');
};
$('hide').onclick = () => op?.running && send(op.hidden ? 'show' : 'hide');
$('force').onclick = () => send('force');

// Volume: the label moves at once; the computer hears at most every 150 ms, and the last value always.
let volTimer = null;
let volLast = 0;
function sendVolume() {
	clearTimeout(volTimer);
	volTimer = null;
	volLast = performance.now();
	send('volume', +$('volume').value / 100);
}
$('volume').oninput = () => {
	volumeTouchedAt = performance.now();
	$('volume-val').textContent = `${$('volume').value}%`;
	if (performance.now() - volLast > 150) sendVolume();
	else if (!volTimer) volTimer = setTimeout(sendVolume, 150);
};
$('volume').onchange = () => sendVolume();

// ---------------------------------------------------------------- render
function render() {
	const connected = !!ws && ws.readyState === 1;
	const ready = connected && pub && !!op;
	$('offline').hidden = !connected || pub;
	const p = pill(op);
	$('pill').textContent = ready ? p.text : connected && !pub ? 'No operator' : 'Waiting';
	$('pill').className = `pill ${ready ? p.cls : ''}`;
	$('viewers').textContent = ready && op.viewers !== null ? `${op.viewers} watching` : '';
	$('headline').textContent = ready ? op.headline : connected ? (pub ? 'Asking the computer…' : 'No operator page open') : 'Connecting…';
	$('state').textContent = ready ? op.state : '';
	const bar = levelBar(ready ? op.level : null);
	$('level').style.width = `${bar.pct}%`;
	$('level').className = bar.cls;
	$('input').textContent = ready && op.input ? `Listening to ${op.input}${op.pair ? ` · ${op.pair}` : ''}` : '';
	$('audio-warn').hidden = !(ready && op.audio === 'click');
	$('needs').textContent = ready ? op.needs : '';
	$('needs').hidden = !(ready && op.needs);

	const start = $('start');
	start.disabled = !ready || op.starting || busy('start') || busy('stop');
	start.classList.toggle('primary', !(ready && op.running));
	start.classList.toggle('stop', !!(ready && op.running) && !stopArmed);
	start.classList.toggle('confirm', !!(ready && op.running && stopArmed));
	start.textContent = !ready ? 'Start captions' : op.starting || busy('start') ? 'Starting…' : op.running ? (stopArmed ? 'Tap again to stop for everyone' : 'Stop captions') : 'Start captions';

	const hide = $('hide');
	hide.disabled = !ready || !op.running || busy('hide') || busy('show');
	hide.textContent = ready && op.hidden ? 'Show on screens' : 'Hide from screens';
	hide.classList.toggle('hiding', !!(ready && op.hidden));
	$('force').hidden = !(ready && op.running && op.paused);
	if (!ready || op.running) $('start-ask').hidden = true;
	const clear = $('clear');
	clear.disabled = !ready || busy('clear');
	clear.textContent = clearArmed ? 'Tap again to clear for everyone' : 'Clear transcript';
	clear.classList.toggle('armed', !!clearArmed);

	const vol = $('volume');
	vol.disabled = !ready;
	// The computer's value, unless this phone moved the slider a moment ago (its own echo would make it jump).
	if (ready && performance.now() - volumeTouchedAt > 1500 && !busy('volume')) {
		const v = Math.round(op.volume * 100);
		vol.value = String(v);
		$('volume-val').textContent = `${v}%`;
	}
	$('last').textContent = ready && op.note ? `On the computer: ${op.note}` : '';
	renderMirror(ready);
}

function renderLines() {
	const ol = $('lines');
	ol.innerHTML = '';
	const items = [...lines].reverse();
	if (interim) items.unshift({ ...interim, interim: true });
	for (const cue of items) {
		const { said, other } = lineText(cue);
		if (!said && !other) continue;
		const li = document.createElement('li');
		if (cue.interim) li.className = 'interim';
		const a = document.createElement('span');
		a.textContent = said;
		li.append(a);
		if (other) {
			const b = document.createElement('span');
			b.className = 'tr';
			b.textContent = other;
			li.append(b);
		}
		ol.append(li);
	}
	$('lines-empty').hidden = ol.children.length > 0;
}

// ---------------------------------------------------------------- start
$('back').onclick = back;
$('rooms-refresh').onclick = loadRooms;
// A phone that slept may hold a dead socket: check on waking.
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState !== 'visible') return;
	if (room && (!ws || ws.readyState > 1)) connect();
	if (!room) loadRooms();
});

const wanted = new URLSearchParams(location.search).get('room');
if (wanted && /^[a-z0-9-]{1,32}$/.test(wanted)) choose(wanted);
else loadRooms();
