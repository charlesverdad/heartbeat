// Operator console. Runs in Chrome on the FreeShow Mac mini (or any laptop on the desk).
// Captures the speech feed, streams it to Azure Speech Translation directly from the browser with a
// short-lived token from our Worker, optionally sends each settled sentence through the LLM
// correction pass, and publishes captions to the room.
import qrcode from '/vendor/qrcode.mjs';
import { finalLagMs, percentile } from '/lag.mjs';
import { RTL } from '/viewer.mjs';
import { detectedLocale, duration, FinalQueue, recognizerTargets, shapeHeard, splitLong, SPOKEN, usd, wantedLangs, worthCorrecting } from '/pipeline.mjs';
import { initSetup } from '/setup-flow.js';
import { getMode, initConsoleUi, READY } from '/console-ui.js';

const SDK = window.SpeechSDK;
const $ = (id) => document.getElementById(id);
const TOKEN_REFRESH_MS = 8 * 60 * 1000; // Azure tokens last 10 minutes
const CORRECT_TIMEOUT_MS = 2500; // plus 30 ms a word; past this, Azure's own version goes on screen
const REPORT_EVERY_MS = 5 * 60 * 1000;
const LANG_NAMES = { vi: 'Vietnamese', fa: 'Farsi', 'zh-Hant': 'Traditional Chinese' };

// ---------------------------------------------------------------- settings
const DEFAULTS = {
	room: '',
	mic: '',
	micLabel: '',
	source: 'en-US',
	targets: ['vi'],
	correct: true,
	strategy: 'Time', // pause-based: a speaker who never pauses for a full stop otherwise holds one segment for 30 s
	silence: 300,
	maxms: 20000,
	stable: true,
	always: false, // caption even with nobody watching (e.g. to keep a transcript)
	maxhours: 3,
	idlemin: 20,
	extra: '',
	passage: '',
	zoomUrl: '', // a Zoom meeting's caption API link (per meeting; it expires)
	twoWayMix: false, // two-way with headphones: also capture the Zoom window (with speakers the microphone hears it)
	twoWay: false, // both ways: English <-> the first language, detected per sentence (in the room, or on Zoom)
	twoWayAt: 0, // when two-way was turned on (the Sunday console turns it back off a day and a half later)
	notes: '', // tonight's context for the AI (the occasion, the speaker, the topic), sent with each correction
	volume: 1, // the input's volume before the level bar and Azure (1 = as captured); lower it for a loud speaker
	agc: true, // Chrome's automatic gain: a quiet desk feed otherwise reaches Azure as silence (Sydney, 2026-12-08)
	overlay: { lines: '2', size: '54', pos: 'bottom', bg: '0', en: false, interim: true, hold: 12 },
	setup: null, // { v, dest: [...] } once the guided setup has been finished (or skipped); null opens it
};
// The Zoom-class lens (/operator#zoom) keeps its own settings, seeded from the Sunday ones, so teaching a class never
// changes what Sunday opens with.
const MODE = getMode();
const KEY = MODE === 'zoom' ? 'lt.settings.zoom' : 'lt.settings';
const stored = JSON.parse(localStorage.getItem(KEY) || (MODE === 'zoom' ? localStorage.getItem('lt.settings') : null) || '{}');
if (MODE === 'zoom' && !localStorage.getItem(KEY)) Object.assign(stored, { room: 'online', setup: null, twoWay: false, targets: ['vi'], overlay: { ...(stored.overlay || {}), en: false } });
delete stored.channel; // pre-rooms versions kept a random channel id
// 2026-12-09: Semantic segmentation was the default; pause-based (300 ms) settles lines about twice as fast.
if (!stored.segV2 && stored.strategy === 'Semantic') Object.assign(stored, { strategy: 'Time', silence: 300 });
stored.segV2 = true;
// 2026-12-10: two-way first always mixed in the Zoom window (headphones); a setup saved then keeps doing so.
if (stored.twoWay && !('twoWayMix' in stored)) stored.twoWayMix = true;
const settings = { ...DEFAULTS, ...stored, overlay: { ...DEFAULTS.overlay, ...(stored.overlay || {}) } };
const save = () => localStorage.setItem(KEY, JSON.stringify(settings));
// Two-way is set up for one service (a funeral, a bilingual night). On the Sunday console it must not carry over to
// the next ordinary Sunday, where it would cost English accuracy: it switches itself off 36 hours after it was turned
// on (enough to set it up the evening before). The Zoom-class lens keeps its own settings and is left alone.
const TWO_WAY_KEEP_MS = 36 * 3600e3;
let twoWayExpired = false;
if (settings.twoWay && !settings.twoWayAt) settings.twoWayAt = Date.now(); // saved before the clock existed
if (MODE !== 'zoom' && settings.twoWay && Date.now() - settings.twoWayAt > TWO_WAY_KEEP_MS) {
	settings.twoWay = false;
	twoWayExpired = true;
}
let ui = null; // the console's chrome (console-ui.js), set at boot
let setupFlow = null; // the guided setup (setup-flow.js)

let config = { phrases: [], rooms: [], customSpeechEndpointId: '', user: '' };

// ---------------------------------------------------------------- state
let running = false;
let hidden = false;
let recognizer = null;
let mediaStream = null; // the audio that is translated
let displayStream = null; // when the input is another app or tab: the whole capture (its video keeps it alive)
let micStream = null; // two-way: the microphone, mixed with the shared window's sound
let mixCtx = null; // two-way: the mixer
const SHARE = 'share'; // the "another app or tab" choice in the input list
// Automatic gain is a setting (on by default); ?agc=1 / ?agc=0 in the address overrides it.
const AGC_PARAM = new URLSearchParams(location.search).get('agc');
const agcOn = () => (AGC_PARAM === '1' ? true : AGC_PARAM === '0' ? false : settings.agc);
let audioCtx = null;
let rawStream = null; // the sound as captured; mediaStream is it after the volume control
let volCtx = null;
let volNode = null;
let tokenTimer = null;
let restartTimer = null;
let guardTimer = null;
let reportTimer = null;
let recSession = 0;
let runId = 0; // bumped by start() and stop(): an open that finishes after either is thrown away
// Nobody watching (no phone, no FreeShow overlay): Azure is switched off until someone opens the captions.
let viewers = null; // null until the room has told us
let remotes = 0; // phones open on /operator/remote for this room
let remoteTimer = null;
let lastDb = null; // the level bar's latest reading, for the remote's bar
let remoteSaid = ''; // what the last remote press did, shown here and on the phones
let clearPending = false; // a Clear while the room socket was down: sent first when it is back
let roomLines = 0; // lines the room held from earlier when this page connected (Start asks whether to clear them)
let paused = false;
let pausedAt = 0;
let pausedMs = 0;
let force = false; // "Caption anyway" for this run
let pauseTimer = null;
const MAX_CARRY_WORDS = 45; // longer than this, the AI captions everything (no unfinished end carried)
const FRAGMENT_HOLD_MS = 4000; // how long a fragment waits for the rest of its sentence
const MAX_HOLDS = 3;
const PAUSE_GRACE_MS = 45000; // a phone reloading or FreeShow switching overlays is not "nobody watching"
let streamStartMs = 0;
let runStartedAt = 0; // performance.now() at Start
let lastSpeechAt = 0;
let sessionId = '';
let current = null; // the sentence being spoken now: { en, tr, offset }
// Speech that began while captions were hidden stays private even if it ends, or its correction lands, after
// "Show on screens": Azure offset (100 ns ticks from the stream start) before which nothing is published.
let privateBefore = 0;
const lags = [];
let segCount = 0;
let corrected = 0;
let changed = 0;
const transcript = [];
const published = []; // last few published English sentences, context for the LLM
const queue = new FinalQueue(publishFinal);

// ---------------------------------------------------------------- publisher socket
let ws = null;
let wsBackoff = 500;
let pingTimer = null;
const pendingFinals = [];

function setConn(text, cls) {
	$('conn').textContent = text;
	$('conn').className = `pill ${cls || ''}`;
	ui?.onNet(text);
}

function connectPublisher() {
	if (!settings.room) return;
	const proto = location.protocol === 'https:' ? 'wss' : 'ws';
	const sock = new WebSocket(`${proto}://${location.host}/ws/pub/${settings.room}`);
	ws = sock;
	setConn('connecting…');
	sock.onopen = () => {
		wsBackoff = 500;
		setConn('connected', 'ok');
		if (clearPending) {
			sock.send(JSON.stringify({ t: 'clear' }));
			clearPending = false;
		}
		sendStatus();
		sendOffer();
		while (pendingFinals.length && sock.readyState === 1) sock.send(pendingFinals.shift());
		clearInterval(pingTimer);
		pingTimer = setInterval(() => sock.readyState === 1 && sock.send('ping'), 25000);
		alive();
	};
	// No pong for 60 s: the socket is half-open (e.g. the room restarted during a deploy). Reconnect.
	let watchdog = null;
	const alive = () => {
		clearTimeout(watchdog);
		watchdog = setTimeout(() => ws === sock && sock.close(), 60000);
	};
	sock.addEventListener('close', () => clearTimeout(watchdog));
	sock.onclose = (ev) => {
		clearInterval(pingTimer);
		if (ws !== sock) return; // replaced on purpose (room change)
		if (ev.code === 4000) {
			setConn('another operator took over', 'bad');
			if (running) stop('Another operator page is now captioning this room, so this one stopped.', 'replaced');
			return; // do not fight over the room
		}
		setConn('reconnecting…', 'warn');
		setTimeout(() => ws === sock && connectPublisher(), wsBackoff + Math.random() * 300);
		wsBackoff = Math.min(wsBackoff * 2, 10000);
	};
	sock.onerror = () => {};
	sock.onmessage = (ev) => {
		alive(); // any message, including 'pong'
		if (typeof ev.data !== 'string' || ev.data[0] !== '{') return;
		let m;
		try {
			m = JSON.parse(ev.data);
		} catch {
			return;
		}
		if (m.t === 'viewers' && Number.isInteger(m.n)) {
			viewers = m.n;
			langCounts = m.langs && typeof m.langs === 'object' ? m.langs : null;
			onViewers();
		}
		if (m.t === 'remotes' && Number.isInteger(m.n)) onRemotes(m.n);
		if (m.t === 'history' && Number.isInteger(m.n)) roomLines = m.n;
		if (m.t === 'cmd' && typeof m.cmd === 'string') runRemote(m);
	};
}

// ---------------------------------------------------------------- translate only what someone is reading
// The ticked languages are offered; each viewer says which one it shows, and only those are translated (Azure and the
// AI both cost per language). Zoom's language always counts; so does everything while a viewer hasn't said (an old
// page), with "always" on, or before the room has told us.
let langCounts = null;
let liveTargets = null; // the languages the running recognizer translates
let livePair = null; // two-way: the language the running recognizer tells apart from English (null: one-way)
let langTimer = null;
let langRestartAt = 0;
const LANG_RESTART_GAP_MS = 15000; // a viewer flipping languages must not keep restarting the recogniser
function activeTargets() {
	// Zoom's language, and in two-way the language spoken back, is always needed.
	return wantedLangs({ offered: settings.targets, langCounts, viewers, force, always: settings.always, keepFirst: !!(settings.zoomUrl || twoWay()) });
}
const targets = () => liveTargets || settings.targets;
// Two-way: English and the first language are both spoken (in the room, or on Zoom); Azure tells them apart sentence
// by sentence (SPOKEN in pipeline.mjs).
const twoWay = () => !!(settings.twoWay && SPOKEN[settings.targets[0]]);
const pairText = () => `English ↔ ${LANG_NAMES[settings.targets[0]] || ''}`;
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
function onLangs() {
	$('langs-watched').textContent = settings.targets.map((l) => `${LANG_NAMES[l]} ${langCounts ? langCounts[l] || 0 : '–'}`).join(' · ');
	if (!running || paused || !liveTargets) return;
	const want = activeTargets();
	clearTimeout(langTimer);
	langTimer = null;
	if (sameSet(want, liveTargets)) return;
	// Someone new: start their language at once. Someone left: wait, a phone reloading is not leaving.
	const adds = want.some((l) => !liveTargets.includes(l));
	const wait = Math.max(adds ? 0 : PAUSE_GRACE_MS, langRestartAt + LANG_RESTART_GAP_MS - performance.now());
	langTimer = setTimeout(() => {
		langTimer = null;
		if (!running || paused || !liveTargets || sameSet(activeTargets(), liveTargets)) return;
		langRestartAt = performance.now();
		current = null; // the half-heard line belongs to the old recogniser
		showNow();
		scheduleRestart();
	}, wait);
}
function sendOffer() {
	publish({ t: 'offer', langs: settings.targets });
}

// ---------------------------------------------------------------- pause when nobody is watching
// A Zoom caption link counts as an audience: Zoom viewers never open our pages.
const wantsAudio = () => force || settings.always || !!settings.zoomUrl || viewers === null || viewers > 0;

function onViewers() {
	$('viewers').textContent = viewers === null ? '–' : String(viewers);
	onLangs(); // the Zoom link, "always" and the count all change which languages are needed
	if (!running) return;
	if (wantsAudio()) {
		clearTimeout(pauseTimer);
		pauseTimer = null;
		if (paused) resume();
	} else if (!paused && !pauseTimer) {
		pauseTimer = setTimeout(() => {
			pauseTimer = null;
			if (running && !paused && !wantsAudio()) pause();
		}, PAUSE_GRACE_MS);
	}
}

async function pause() {
	paused = true;
	pausedAt = performance.now();
	current = null;
	showNow();
	await closeRecognizer();
	showPaused();
	report(false, '', true); // the server gives back the rest of this session's speech reservation
}

async function resume() {
	if (!paused) return;
	paused = false;
	pausedMs += performance.now() - pausedAt;
	lastSpeechAt = performance.now(); // the idle guard counts from now
	showPaused();
	setState('Someone opened the captions: starting Azure again…');
	try {
		await openRecognizer();
	} catch (e) {
		if (e instanceof LimitError) return stop(e.message, 'daily limit');
		setState(`Could not start Azure again (${e.message}). Retrying…`);
		scheduleRestart();
	}
}

function forceOn() {
	force = true;
	clearTimeout(pauseTimer);
	pauseTimer = null;
	if (paused) resume();
	showPaused();
	onLangs();
}

function showPaused() {
	$('force').hidden = !(running && paused);
	sendStatus();
	if (running && paused) {
		$('headline').textContent = 'Waiting for someone to read';
		ui?.setLive(true, { paused: true });
	} else if (running) {
		$('headline').textContent = 'Captions are live';
		ui?.setLive(true, { places: ui.places() });
	}
}

function switchRoom(room) {
	settings.room = room;
	save();
	const old = ws;
	ws = null;
	try {
		old?.close();
	} catch {}
	pendingFinals.length = 0;
	viewers = null; // the new room tells us its own count
	onRemotes(0); // and its own remote controls
	connectPublisher();
	renderLinks();
}

function publish(msg) {
	const data = JSON.stringify(msg);
	if (ws && ws.readyState === 1) ws.send(data);
	else if (msg.t === 'final') {
		pendingFinals.push(data);
		if (pendingFinals.length > 50) pendingFinals.shift();
	}
}

function sendStatus() {
	publish({ t: 'status', live: running, hidden });
	ui?.setPill(!running ? 'Not live' : paused ? 'Paused: nobody reading' : hidden ? 'Hidden from screens' : 'Live', running && !hidden && !paused ? 'live' : running ? 'warn' : '');
}

// ---------------------------------------------------------------- links, overlay builder, QR
function overlayUrl({ demo = false, preview = false } = {}) {
	const o = settings.overlay;
	const q = new URLSearchParams({ lang: settings.targets[0] || 'vi', lines: o.lines, size: o.size });
	if (o.pos !== 'bottom') q.set('pos', o.pos);
	if (o.bg === '1') q.set('bg', '1');
	if (o.en) q.set('en', '1');
	if (o.interim === false) q.set('interim', '0');
	if (Number.isFinite(+o.hold) && +o.hold !== 12) q.set('hold', String(Math.max(0, Math.min(120, Math.round(+o.hold)))));
	if (demo) q.set('demo', '1');
	if (preview) q.set('preview', '1');
	return `${location.origin}/o/${settings.room}?${q}`;
}

/** What the operator is told about two-way in the room (the Sunday console's "Who speaks at the front"). */
function roomTwoWayNote(name) {
	return [
		`Each sentence is recognised as English or ${name}. Phones show every line in the reader's own language: ${name} readers see ${name} sentences as said and English ones translated; English readers the other way round.`,
		`The projector shows each line in the language it was not spoken in (${name} for English, English for ${name}). With "English underneath" on, what was said goes in small type below.`,
		`Use the pulpit mic or desk feed as the input, as on a Sunday. While two languages are being told apart, the church's tuned English speech model can't be used, so English is a little less accurate; the names list still helps. ${name} sentences go out as heard, without the AI correction.`,
	].join(' ');
}

function showTwoWay() {
	const ok = !!SPOKEN[settings.targets[0]];
	const name = LANG_NAMES[settings.targets[0]] || '';
	// In the room: the same setting as Advanced › Zoom › Two-way, without the Zoom window.
	const sel = $('two-way-room');
	sel.options[1].textContent = ok ? `English and ${name}` : 'English and the first language ticked above';
	sel.options[1].disabled = !ok;
	sel.value = twoWay() ? 'both' : 'en';
	$('two-way').checked = settings.twoWay;
	$('two-way-room-note').hidden = !twoWay();
	$('two-way-room-note').textContent = !twoWay()
		? ''
		: `${roomTwoWayNote(name)}${settings.twoWayMix ? ' Advanced › Zoom is set to also capture the Zoom window, so Start will ask for it: choose "English only" and then this option again to listen to the room only.' : ''}`;
	$('two-way-mix').parentElement.hidden = !settings.twoWay;
	$('two-way-pair').textContent = pairText();
	$('two-way-note').textContent = !settings.twoWay
		? ''
		: !ok
			? 'Two-way needs a first language other than English.'
			: settings.twoWayMix
				? 'Start asks for the Zoom window (tick "Share audio"), then listens to it and the microphone chosen above. Each sentence goes to Zoom in the other language; the camera page shows both sides. The presenter must wear headphones, or every line comes twice.'
				: $('mic').value === SHARE
					? 'Choose the presenter\'s microphone as the Audio input: with speakers it hears both sides ("Another app or tab" would miss the presenter).'
					: 'The microphone hears the presenter and, through the speakers, the people in the meeting. Each sentence goes to Zoom in the other language; the camera page shows both sides.';
}

function renderLinks() {
	if (!settings.room) return;
	const phone = `${location.origin}/${settings.room}`;
	$('phone-url').value = phone;
	// Break the link at the slash, not mid-word, when the side column is narrow (an iPad in landscape).
	const [host, ...rest] = phone.replace(/^https?:\/\//, '').split('/');
	$('shortlink').replaceChildren(host, document.createElement('wbr'), `/${rest.join('/')}`);
	$('overlay-url').value = overlayUrl();
	// The same options, as a FreeShow overlay file (Import → More options → Overlay).
	const q = new URL(overlayUrl()).search;
	$('fs-file').href = `/freeshow/${settings.room}.fsoverlay${q}`;
	const cq = new URLSearchParams(q);
	if (twoWay()) {
		cq.set('lang2', 'en');
		// Each box shows every line in its own language (2026-12-15: with only the other side's words, nothing said in
		// English ever reached the English box). "Other side only" on the camera page brings that back.
		cq.delete('en');
	}
	$('cam-link').href = `/cam/${settings.room}?${cq}`;
	$('cam-url').value = `${location.origin}/cam/${settings.room}?${cq}`;
	const qr = qrcode(0, 'M');
	qr.addData(phone);
	qr.make();
	$('qr').innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
	renderRemoteLink();
	$('now-tr').lang = targets()[0] || 'vi';
	$('now-tr').dir = RTL.has(targets()[0]) ? 'rtl' : 'ltr';
	// The preview shows sample captions while nothing is live, so the look can be set up any time.
	const src = overlayUrl({ demo: !running, preview: true });
	if ($('preview-frame').dataset.src !== src) {
		$('preview-frame').dataset.src = src;
		$('preview-frame').src = src;
	}
}

function fitPreview() {
	const w = $('preview').clientWidth;
	$('preview-frame').style.transform = `scale(${w / 1920})`;
}

function renderSettings() {
	$('source').value = settings.source;
	$('strategy').value = settings.strategy;
	$('silence').value = settings.silence / 1000; // shown in seconds, kept in ms
	$('maxms').value = settings.maxms / 1000;
	$('stable').checked = settings.stable;
	$('always').checked = settings.always;
	$('correct').checked = settings.correct;
	$('maxhours').value = settings.maxhours;
	$('idlemin').value = settings.idlemin;
	$('extra').value = settings.extra;
	$('passage').value = settings.passage;
	$('notes').value = settings.notes;
	$('zoom-url').value = settings.zoomUrl;
// The caption link carries Zoom's token: dotted out like a password unless it is being edited. (A real password
// field brings back password managers, which once filled in a saved link here.)
$('zoom-url').onfocus = (e) => (e.target.style.webkitTextSecurity = 'none');
$('zoom-url').onblur = (e) => (e.target.style.webkitTextSecurity = 'disc');
	showVolume();
	$('agc').checked = agcOn();
	$('agc').disabled = AGC_PARAM !== null;
	for (const cb of document.querySelectorAll('input[name=target]')) cb.checked = settings.targets.includes(cb.value);
	const o = settings.overlay;
	$('o-lines').value = o.lines;
	$('o-size').value = o.size;
	$('o-pos').value = o.pos;
	$('o-bg').value = o.bg;
	$('o-en').checked = o.en;
	$('o-interim').checked = o.interim !== false;
	$('o-hold').value = o.hold;
}

function clamp(v, lo, hi, def) {
	return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def;
}

function bindSettings() {
	const on = (id, fn) => ($(id).onchange = (e) => (fn(e.target), save()));
	on('source', (t) => (settings.source = t.value));
	on('strategy', (t) => (settings.strategy = t.value));
	on('silence', (t) => ((settings.silence = clamp(Math.round(+t.value * 1000), 100, 5000, 500)), (t.value = settings.silence / 1000)));
	on('maxms', (t) => ((settings.maxms = clamp(Math.round(+t.value * 1000), 20000, 70000, 20000)), (t.value = settings.maxms / 1000)));
	on('stable', (t) => (settings.stable = t.checked));
	on('always', (t) => {
		settings.always = t.checked;
		onViewers();
	});
	on('correct', (t) => (settings.correct = t.checked));
	on('maxhours', (t) => (settings.maxhours = clamp(+t.value, 0.5, 4, 3)));
	on('idlemin', (t) => ((settings.idlemin = clamp(+t.value, 5, 60, 20)), ui?.refresh()));
	$('extra').oninput = (e) => ((settings.extra = e.target.value.slice(0, 3000)), save());
	$('passage').oninput = (e) => ((settings.passage = e.target.value.slice(0, 120)), save());
	$('notes').oninput = (e) => ((settings.notes = e.target.value.slice(0, 500)), save());
	$('two-way').checked = settings.twoWay;
	$('two-way').onchange = (e) => {
		settings.twoWay = e.target.checked;
		if (settings.twoWay) settings.twoWayAt = Date.now();
		save();
		showTwoWay();
		renderLinks();
		ui?.refresh();
		if (!running) openInput(); // two-way opens its sound at Start; until then the meter shows the microphone
	};
	// Two-way in the room: the room's normal input (pulpit mic, desk feed) hears both languages; no Zoom window.
	$('two-way-room').onchange = (e) => {
		settings.twoWay = e.target.value === 'both';
		if (settings.twoWay) {
			settings.twoWayMix = false;
			$('two-way-mix').value = 'speakers';
			settings.twoWayAt = Date.now();
		}
		save();
		showTwoWay();
		renderLinks();
		ui?.refresh();
		if (!running) openInput();
	};
	$('two-way-mix').value = settings.twoWayMix ? 'headphones' : 'speakers';
	$('two-way-mix').onchange = (e) => {
		settings.twoWayMix = e.target.value === 'headphones';
		save();
		showTwoWay();
		if (!running) openInput();
	};
	showTwoWay();
	$('zoom-url').onchange = (e) => {
		settings.zoomUrl = e.target.value.trim();
		e.target.value = settings.zoomUrl;
		save();
		showTwoWay();
		zoomSent = 0;
		const looksRight = /^https:\/\/[^/]*zoom(gov)?\.(us|com)\/closedcaption/.test(settings.zoomUrl);
		$('zoom-note').textContent = !settings.zoomUrl
			? ''
			: looksRight
				? 'Captions will be sent to Zoom while captioning (and it will not pause for lack of phones).'
				: 'That is not a Zoom caption link. In Zoom: Captions → Set up manual captioner → Copy the API token, then paste it here. It starts with https://…zoom.us/closedcaption';
		onViewers();
	};
	$('zoom-clear').onclick = () => {
		settings.zoomUrl = '';
		$('zoom-url').value = '';
		save();
		$('zoom-note').textContent = '';
		showTwoWay();
		onViewers();
	};
	$('volume').oninput = (e) => {
		setVolume(+e.target.value / 100);
		volCtx?.resume();
	};
	$('volume').onchange = () => save();
	on('agc', (t) => {
		settings.agc = t.checked;
		if (!running) openInput(); // the level bar shows the difference straight away
	});
	for (const [id, key] of [['o-lines', 'lines'], ['o-size', 'size'], ['o-pos', 'pos'], ['o-bg', 'bg']]) {
		$(id).onchange = (e) => ((settings.overlay[key] = e.target.value), save(), renderLinks(), ui?.refresh());
	}
	$('o-en').onchange = (e) => ((settings.overlay.en = e.target.checked), save(), renderLinks(), ui?.refresh());
	$('o-interim').onchange = (e) => ((settings.overlay.interim = e.target.checked), save(), renderLinks());
	$('o-hold').onchange = (e) => ((settings.overlay.hold = clamp(Math.round(+e.target.value), 0, 120, 12)), (e.target.value = settings.overlay.hold), save(), renderLinks());
	$('room').onchange = (e) => !running && switchRoom(e.target.value);
	$('mic').onchange = async (e) => {
		if (running) return;
		settings.mic = e.target.value;
		settings.micLabel = e.target.selectedOptions[0]?.textContent || '';
		save();
		$('mic-note').textContent = '';
		showTwoWay();
		await openInput();
	};
	$('mic-refresh').onclick = () => !running && listMics();
	for (const cb of document.querySelectorAll('input[name=target]')) {
		cb.onchange = () => {
			let t = [...document.querySelectorAll('input[name=target]:checked')].map((c) => c.value);
			if (t.length > 3) {
				cb.checked = false;
				t = t.filter((x) => x !== cb.value);
			}
			if (!t.length) {
				cb.checked = true;
				t = [cb.value];
			}
			settings.targets = t;
			save();
			showTwoWay(); // the language spoken back is the first one ticked
			renderLinks();
			sendOffer();
			onLangs();
			ui?.refresh();
		};
	}
	for (const b of document.querySelectorAll('[data-copy]')) {
		b.onclick = async () => {
			await navigator.clipboard.writeText($(b.dataset.copy).value);
			const was = b.textContent;
			b.textContent = 'Copied';
			setTimeout(() => (b.textContent = was), 1500);
		};
	}
	$('start').onclick = () => {
		if (running) return stop('Stopped.', 'operator');
		// Lines from earlier are still on the phones and screens (and in the transcript): ask before mixing them in.
		const n = historyCount();
		if (!n) return start();
		$('start-ask-text').textContent = `${n === 1 ? 'One line' : `${n} lines`} from earlier ${n === 1 ? 'is' : 'are'} still in the transcript and on the phones and screens. Clear ${n === 1 ? 'it' : 'them'} before starting?`;
		$('start-ask').hidden = false;
		$('start-clear').focus();
	};
	$('force').onclick = forceOn;
	$('menu-remote').onclick = () => {
		$('sec-remote').scrollIntoView({ behavior: 'smooth', block: 'center' });
		$('sec-remote').classList.add('flash');
		setTimeout(() => $('sec-remote').classList.remove('flash'), 1500);
	};
	$('hide').onclick = () => {
		hidden = !hidden;
		if (!hidden && recognizer) privateBefore = (performance.now() - streamStartMs) * 10000;
		$('hide').textContent = hidden ? 'Show on screens' : 'Hide from screens';
		$('hide').classList.toggle('hiding', hidden);
		sendStatus();
	};
	$('download').onclick = () => {
		const text = transcript
			.map((c) => (c.dropped ? `[${c.time}] (left out, unclear) heard: ${c.asr}\n` : `[${c.time}] ${c.en}${c.asr && c.asr !== c.en ? `\n  (heard: ${c.asr})` : ''}\n${Object.values(c.tr).join('\n')}\n`))
			.join('\n');
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
		a.download = `live-transcript-${settings.room}-${new Date().toISOString().slice(0, 16).replace(':', '')}.txt`;
		a.click();
	};
	$('clear').onclick = clearTranscript;
	$('menu-clear').onclick = clearTranscript;
	$('start-clear').onclick = () => ($('start-ask').hidden = true, clearTranscript(), start());
	$('start-keep').onclick = () => ($('start-ask').hidden = true, start());
	$('start-cancel').onclick = () => ($('start-ask').hidden = true);
	$('usage-refresh').onclick = () => loadUsage();
}

// ---------------------------------------------------------------- audio input
async function listMics() {
	try {
		// Labels are only visible after permission has been granted once.
		const s = await navigator.mediaDevices.getUserMedia({ audio: true });
		s.getTracks().forEach((t) => t.stop());
	} catch (e) {
		$('mic-note').textContent = 'Allow microphone access in the browser to choose an input.';
		// Without the Permissions API (older Safari), the refusal itself is the only sign.
		showMicPermission(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'denied' : 'error');
		return;
	}
	showMicPermission('granted');
	const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
	$('mic').innerHTML = '';
	for (const d of devices) {
		const o = document.createElement('option');
		o.value = d.deviceId;
		o.textContent = d.label || `Input ${d.deviceId.slice(0, 6)}`;
		$('mic').append(o);
	}
	// Sharing another app's sound needs a desktop browser; an iPad's Safari cannot, so it is not offered there.
	if (navigator.mediaDevices.getDisplayMedia) {
		const share = document.createElement('option');
		share.value = SHARE;
		share.textContent = 'Another app or tab (Zoom, YouTube…): share its audio';
		$('mic').append(share);
	} else {
		$('mic-note').textContent = 'The bar should move when someone speaks into the pulpit mic.';
	}
	if (settings.mic === SHARE && navigator.mediaDevices.getDisplayMedia) {
		// Chrome only shows its share picker after a click: Start (or choosing it again) asks.
		$('mic').value = SHARE;
		$('mic-note').textContent = 'Start will ask which window or tab to listen to (tick its audio).';
		return;
	}
	// Remember the input by id, and by name too: macOS can hand out a new id after a replug or reboot.
	const match = devices.find((d) => d.deviceId === settings.mic) || (settings.micLabel && devices.find((d) => d.label === settings.micLabel));
	if (match) {
		$('mic').value = match.deviceId;
		$('mic-note').textContent = '';
	} else if (devices[0]) {
		$('mic').value = devices[0].deviceId;
		if (settings.micLabel) $('mic-note').textContent = `"${settings.micLabel}" is not connected. Using "${devices[0].label}" for now.`;
	}
	const chosen = devices.find((d) => d.deviceId === $('mic').value);
	if (chosen && (match || !settings.micLabel)) {
		settings.mic = chosen.deviceId;
		settings.micLabel = chosen.label;
		save();
	}
	if (!running) await openInput();
}

// ---------------------------------------------------------------- microphone permission
// The browser reports "granted", "prompt" (not asked yet, or the question was dismissed) or "denied". It
// asks again by itself only from "prompt": once blocked, the operator has to allow it in the site settings.
let micPerm = null; // PermissionStatus, when the browser offers one
let micAskedOnce = false;

async function watchMicPermission() {
	try {
		micPerm = await navigator.permissions.query({ name: 'microphone' });
	} catch {
		return; // Firefox before 2025 and older Safari: listMics' outcome is shown instead
	}
	micPerm.onchange = () => {
		showMicPermission(micPerm.state);
		if (micPerm.state === 'granted' && !running) listMics(); // allowed in the site settings: pick it up at once
	};
	showMicPermission(micPerm.state);
}

function showMicPermission(state) {
	// The browser's own answer wins, except that "granted" with no working input is still a problem.
	if (micPerm && micPerm.state !== 'granted') state = micPerm.state;
	const box = $('mic-perm');
	if (state === 'granted') {
		box.hidden = true;
		return;
	}
	const safari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
	const where = safari
		? 'In Safari, open Safari › Settings for This Website (on an iPad: the aA button › Website Settings), set Microphone to Allow, then press the button below. If nothing changes, reload the page.'
		: 'Click the icon at the left of the address bar, set Microphone to Allow, then press the button below. If nothing changes, reload the page.';
	$('mic-perm-text').textContent =
		state === 'prompt'
			? micAskedOnce
				? 'The microphone question was closed without an answer. Press the button and choose Allow.'
				: 'This browser has not been allowed to use the microphone yet. Press the button and choose Allow.'
			: state === 'denied'
				? `The browser is blocking the microphone, so nothing can be heard. ${where}`
				: 'The microphone could not be opened. Check one is connected, then press the button.';
	box.hidden = false;
}

async function askMic() {
	if (running) return;
	micAskedOnce = true;
	$('mic-ask').disabled = true;
	try {
		await listMics(); // getUserMedia shows the browser's question when it is allowed to
	} finally {
		$('mic-ask').disabled = false;
	}
}

/** Open the chosen input with the browser's voice processing off, and show its level. */
async function openInput() {
	cleanupAudio();
	const deviceId = $('mic').value;
	if (!deviceId) return;
	if (deviceId === SHARE) return openShare();
	try {
		mediaStream = withVolume(
			await navigator.mediaDevices.getUserMedia({
				audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: agcOn(), channelCount: 1 },
			}),
		);
		startMeter(mediaStream);
	} catch (e) {
		$('mic-note').textContent = `Could not open that input: ${e.message || e}`;
	}
}

/** Listen to another app or tab through Chrome's share picker (needs a click: the input choice or Start). */
async function openShare() {
	const audio = await pickShare();
	if (!audio) return;
	mediaStream = withVolume(new MediaStream(audio));
	startMeter(mediaStream);
}

/**
 * Two-way Zoom: the Zoom window's sound (the people in the meeting) and this computer's microphone (the person
 * here, whom Zoom's own output never contains), mixed into one stream. The share picker comes first, while the
 * Start click still counts as a user gesture.
 */
async function openTwoWay() {
	cleanupAudio();
	const share = await pickShare();
	if (!share) throw new Error('the Zoom window was not shared');
	const id = $('mic').value;
	try {
		micStream = await navigator.mediaDevices.getUserMedia({
			audio: { ...(id && id !== SHARE ? { deviceId: { exact: id } } : {}), echoCancellation: false, noiseSuppression: false, autoGainControl: agcOn(), channelCount: 1 },
		});
	} catch (e) {
		cleanupAudio();
		throw new Error(`could not open the microphone (${e.message || e})`);
	}
	mixCtx = new AudioContext();
	const dest = mixCtx.createMediaStreamDestination();
	mixCtx.createMediaStreamSource(micStream).connect(dest);
	mixCtx.createMediaStreamSource(new MediaStream(share)).connect(dest);
	mediaStream = withVolume(dest.stream);
	const micName = micStream.getAudioTracks()[0]?.label || 'the microphone';
	$('mic-note').textContent = `Two-way: listening to ${micName} and ${displayStream.getVideoTracks()[0]?.label || 'the shared window'}. Use headphones, or Zoom's sound reaches the microphone too and lines come out twice.`;
	startMeter(mediaStream);
}

/** Chrome's share picker; returns the shared audio tracks (and keeps the capture alive in displayStream), or null. */
async function pickShare() {
	let s;
	try {
		s = await navigator.mediaDevices.getDisplayMedia({
			video: true, // required by Chrome; never sent anywhere
			audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: agcOn(), suppressLocalAudioPlayback: false },
			systemAudio: 'include',
			windowAudio: 'system',
			selfBrowserSurface: 'exclude',
			surfaceSwitching: 'include',
		});
	} catch (e) {
		$('mic-note').textContent = e.name === 'NotAllowedError' ? 'Sharing was cancelled. Choose the input again, or press Start, to pick the Zoom window or tab.' : `Could not share: ${e.message || e}`;
		return;
	}
	const audio = s.getAudioTracks();
	if (!audio.length) {
		s.getTracks().forEach((t) => t.stop());
		$('mic-note').textContent = 'No sound was shared. Try again and turn on "Share audio" (or "Also share system audio") in Chrome\'s picker.';
		return;
	}
	displayStream = s;
	const label = s.getVideoTracks()[0]?.label || audio[0].label || 'shared audio';
	$('mic-note').textContent = `Listening to: ${label}. Chrome's "Stop sharing" bar ends it.`;
	audio[0].addEventListener('ended', () => {
		if (displayStream !== s) return; // an old share, already replaced
		displayStream = null;
		$('mic-note').textContent = 'Sharing stopped. Press Start (or choose the input again) to pick it again.';
		if (running) stop('Sharing stopped, so captions stopped.', 'share ended');
	});
	return audio;
}

/**
 * The volume control sits between the captured sound and everything that hears it (the level bar and Azure), so it
 * can be turned down with a loudspeaker next to the microphone, and moved while captioning. It cannot undo sound
 * that is already distorted on the way in: for that, move the device or turn the speaker down.
 */
function withVolume(stream) {
	rawStream = stream;
	volCtx = new AudioContext();
	volNode = volCtx.createGain();
	volNode.gain.value = settings.volume;
	const dest = volCtx.createMediaStreamDestination();
	volCtx.createMediaStreamSource(stream).connect(volNode).connect(dest);
	return dest.stream;
}

// Chrome may hold audio made before the first click on the page paused; any click lets it run.
document.addEventListener('pointerdown', () => (volCtx?.resume(), audioCtx?.resume()));

function setVolume(v) {
	settings.volume = clamp(v, 0.05, 3, 1);
	if (volNode) volNode.gain.value = settings.volume;
	showVolume();
}

/** Resume the audio graphs; false if Chrome still holds them (no click on this page yet). */
async function wakeAudio() {
	const ctxs = [volCtx, mixCtx].filter((c) => c && c.state !== 'closed');
	if (ctxs.every((c) => c.state === 'running')) return true;
	await Promise.race([Promise.all(ctxs.map((c) => c.resume().catch(() => {}))), new Promise((r) => setTimeout(r, 1000))]);
	return ctxs.every((c) => c.state === 'running');
}

function showVolume() {
	$('volume').value = Math.round(settings.volume * 100);
	$('volume-val').textContent = `${Math.round(settings.volume * 100)}%`;
}

function startMeter(stream) {
	audioCtx = new AudioContext();
	const src = audioCtx.createMediaStreamSource(stream);
	const an = audioCtx.createAnalyser();
	an.fftSize = 1024;
	src.connect(an);
	const buf = new Float32Array(an.fftSize);
	const tick = () => {
		if (!audioCtx) return;
		an.getFloatTimeDomainData(buf);
		let sum = 0;
		for (const v of buf) sum += v * v;
		const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
		const pct = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
		$('level').style.width = $('level2').style.width = pct;
		$('level').className = $('level2').className = db > -3 ? 'clip' : db < -50 ? 'quiet' : '';
		lastDb = db;
		ui?.onLevel(db);
		requestAnimationFrame(tick);
	};
	tick();
}

function cleanupAudio() {
	mediaStream?.getTracks().forEach((t) => t.stop());
	mediaStream = null;
	rawStream?.getTracks().forEach((t) => t.stop());
	rawStream = null;
	volCtx?.close();
	volCtx = null;
	volNode = null;
	displayStream?.getTracks().forEach((t) => t.stop());
	displayStream = null;
	micStream?.getTracks().forEach((t) => t.stop());
	micStream = null;
	mixCtx?.close();
	mixCtx = null;
	audioCtx?.close();
	audioCtx = null;
	$('level').style.width = $('level2').style.width = '0';
}

// ---------------------------------------------------------------- Azure Speech
class LimitError extends Error {}

async function fetchToken() {
	const res = await fetch('/api/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ session: sessionId, room: settings.room }),
	});
	const body = await res.json().catch(() => ({}));
	if (res.status === 429) throw new LimitError(body.error || 'Daily limit reached.');
	if (!res.ok) throw new Error(body.error || `token ${res.status}`);
	return body;
}

/**
 * A result as { en, tr, src }: src is the language spoken ('en', or in two-way mode possibly the first language).
 * For a sentence spoken in the first language, `en` is its English translation and tr[lang] what was said.
 */
function heard(result) {
	// The running recognizer's pair, not the settings: a language change only reaches the recognizer at its restart.
	const pair = livePair;
	return shapeHeard({
		text: result.text,
		said: pair ? detectedLocale(result, (r) => SDK.AutoDetectSourceLanguageResult.fromResult(r)) : '',
		get: (lang) => result.translations?.get(lang, '') || '',
		pair,
		targets: targets(),
	});
}

async function openRecognizer() {
	const run = runId;
	const stale = () => !running || paused || run !== runId;
	if (stale()) return;
	const { token, region } = await fetchToken();
	if (stale()) return; // stopped or paused while the token was on its way
	await closeRecognizer(); // never two at once (this also retires the old one's events)
	if (stale()) return;
	const cfg = SDK.SpeechTranslationConfig.fromAuthorizationToken(token, region);
	const both = twoWay();
	livePair = both ? settings.targets[0] : null;
	liveTargets = activeTargets();
	if (!both) cfg.speechRecognitionLanguage = settings.source;
	for (const lang of recognizerTargets(liveTargets, both)) cfg.addTargetLanguage(lang);
	// The custom model is English-only: it can't sit behind language detection.
	if (config.customSpeechEndpointId && !both) cfg.endpointId = config.customSpeechEndpointId;
	if (settings.strategy !== 'Default') cfg.setProperty(SDK.PropertyId.Speech_SegmentationStrategy, settings.strategy);
	if (settings.strategy === 'Time') {
		cfg.setProperty(SDK.PropertyId.Speech_SegmentationSilenceTimeoutMs, String(settings.silence));
		cfg.setProperty(SDK.PropertyId.Speech_SegmentationMaximumTimeMs, String(settings.maxms));
	}
	// Sermons say "hell" and "damn" in their theological sense: never mask words.
	cfg.setProfanity(SDK.ProfanityOption.Raw);
	if (settings.stable) cfg.setProperty(SDK.PropertyId.SpeechServiceResponse_TranslationRequestStablePartialResult, 'true');

	// Each recognizer gets its own clone: closing one may stop its tracks, and a restart must not lose the desk feed.
	const stream = mediaStream.clone();
	const audio = SDK.AudioConfig.fromStreamInput(stream);
	let rec;
	if (both) {
		const auto = SDK.AutoDetectSourceLanguageConfig.fromLanguages([settings.source, SPOKEN[livePair]]);
		auto.mode = SDK.LanguageIdMode.Continuous; // decide per sentence, not once at the start
		rec = SDK.TranslationRecognizer.FromConfig(cfg, auto, audio);
	} else rec = new SDK.TranslationRecognizer(cfg, audio);
	const phrases = [...config.phrases, ...settings.extra.split('\n').map((s) => s.trim()).filter(Boolean)].slice(0, 500);
	if (phrases.length) SDK.PhraseListGrammar.fromRecognizer(rec).addPhrases(phrases);

	recSession += 1;
	const mine = recSession;
	rec.sessionStarted = () => {
		streamStartMs = performance.now();
		privateBefore = 0; // offsets restart with each recognizer (while hidden, everything is private anyway)
		ui?.setLive(true, { places: ui.places() }); // the plain sentence; Advanced holds the details
		if (both) setState(`Listening both ways: ${pairText()}, detected sentence by sentence. You can leave this running.`);
	};
	rec.recognizing = (_s, e) => {
		if (!running || mine !== recSession) return;
		lastSpeechAt = performance.now();
		current = { ...heard(e.result), offset: e.result.offset };
		showNow();
		publishInterim(`${mine}.${e.result.offset}`);
	};
	rec.recognized = (_s, e) => {
		if (!running || mine !== recSession) return;
		if (e.result.reason !== SDK.ResultReason.TranslatedSpeech || !e.result.text) return;
		lastSpeechAt = performance.now();
		current = null;
		let seg = `${mine}.${e.result.offset}`;
		const h = heard(e.result);
		let en = h.en;
		let tr = h.tr;
		if (!en && !Object.keys(tr).length) return;
		let priv = hidden || e.result.offset < privateBefore;
		let held = 0;
		// A fragment held back from the last result ("Who", "Yes, vodka.") goes in front of this one, so the AI
		// sees the whole thought instead of guessing at a scrap.
		const last = queue.items.at(-1);
		if (last?.holdTimer && last.session === mine && (last.src || 'en') === (h.src || 'en')) {
			clearTimeout(last.holdTimer);
			queue.items.pop();
			seg = last.seg;
			en = `${last.en} ${en}`;
			tr = joinTr(last.tr, tr);
			priv = priv || last.private;
			held = last.held;
		} else if (last?.holdTimer && last.session === mine) {
			// Two-way: the other side spoke next ("Amen", then a sentence in the other language). The held fragment has
			// no sentence to join, and the queue keeps order: holding it would hold this line back too.
			releaseItem(last, true);
		}
		const item = queue.add(seg, en, tr);
		item.session = mine;
		item.src = h.src;
		item.held = held;
		item.private = priv;
		item.lagFrom = { offset: e.result.offset, duration: e.result.duration, streamStartMs };
		if (!item.private && isFragment(item.en) && item.held < MAX_HOLDS) {
			// Stays on screen as live text meanwhile; released alone if nothing follows soon.
			item.held += 1;
			item.holdTimer = setTimeout(() => releaseItem(item, true), FRAGMENT_HOLD_MS);
		} else releaseItem(item);
		showNow();
		if (queue.size) publishInterim(seg);
	};
	rec.canceled = (_s, e) => {
		if (mine !== recSession) return;
		if (e.reason === SDK.CancellationReason.Error) {
			setState(`Azure error: ${e.errorDetails || e.errorCode}. Retrying…`);
			scheduleRestart();
		}
	};
	rec.sessionStopped = () => {
		if (running && mine === recSession) scheduleRestart();
	};
	rec._ltStream = stream;
	recognizer = rec;
	await new Promise((ok, fail) => rec.startContinuousRecognitionAsync(ok, fail));
	if (stale()) return closeRecognizer();

	clearInterval(tokenTimer);
	tokenTimer = setInterval(async () => {
		try {
			const t = await fetchToken();
			if (recognizer) recognizer.authorizationToken = t.token;
		} catch (e) {
			if (e instanceof LimitError) stop(e.message, 'daily limit');
			else setState(`Could not refresh the Azure token (${e.message}). Will retry.`);
		}
	}, TOKEN_REFRESH_MS);
}

// ---------------------------------------------------------------- Zoom captions
// Zoom's third-party caption API: each caption is POSTed (through the Worker: Zoom sends no CORS headers) to the
// meeting's caption link with an increasing seq. Sent one at a time, in order.
const ZOOM_LANG = { vi: 'vi-VN', fa: 'fa-IR', 'zh-Hant': 'zh-TW', en: 'en-US' };
let zoomChain = Promise.resolve();
let zoomSent = 0;
function zoomSend(text, lang = settings.targets[0]) {
	const url = settings.zoomUrl;
	if (!url || !text) return;
	zoomChain = zoomChain.then(async () => {
		const key = `lt.zoomSeq.${url.slice(-24)}`; // seq must keep rising for this meeting, across reloads
		// Seconds since 2026 as a floor: always above earlier captions, even from another computer or a test.
		const seq = Math.max((+localStorage.getItem(key) || 0) + 1, Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000));
		localStorage.setItem(key, String(seq));
		try {
			const res = await fetch('/api/zoom', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url, seq, lang: ZOOM_LANG[lang] || 'en-US', text }),
			});
			const b = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(b.error || `HTTP ${res.status}`);
			zoomSent += 1;
			$('zoom-note').textContent = `Sent ${zoomSent} caption${zoomSent === 1 ? '' : 's'} to Zoom.`;
		} catch (e) {
			$('zoom-note').textContent = `The last caption did not reach Zoom: ${e.message}`;
			console.warn('Zoom caption refused:', e.message, '| link', (() => { try { const u = new URL(url); return u.origin + u.pathname; } catch { return `not a link (${url.length} characters)`; } })());
		}
	});
}

/** The operator's names and words, one per line. */
function extraNames() {
	return settings.extra.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 60);
}

/** Short or unfinished: under 4 words, or no closing punctuation. Held for the next result. */
function isFragment(en) {
	const t = en.trim();
	return t.split(/\s+/).length < 4 || !/[.!?]["”’)]?$/.test(t) || /(\.\.\.|…)$/.test(t);
}

function joinTr(a, b) {
	const out = { ...a };
	for (const [l, s] of Object.entries(b)) out[l] = out[l] ? `${out[l]} ${s}` : s;
	return out;
}

/** Send a settled item on: to the AI, or straight to the screens. `paused`: released because the speaker stopped. */
function releaseItem(item, paused = false) {
	clearTimeout(item.holdTimer);
	item.holdTimer = null;
	if (!queue.items.includes(item)) return; // stopped meanwhile
	// No LLM call for hidden captions or for "Mmm"-sized fragments: nothing worth correcting.
	// While the speaker keeps going, the AI may hand back an unfinished sentence end to join onto the next result.
	// The correction prompt is written for an English speaker: a sentence spoken in the other language goes out as heard.
	if (settings.correct && !item.private && (item.src || 'en') === 'en' && worthCorrecting(item.en)) correctItem(item, !paused && item.en.split(/\s+/).length <= MAX_CARRY_WORDS);
	else {
		queue.settle(item, null);
		if (!item.private) logShort(item);
	}
	showNow();
}

/** Lines not corrected (too short, or correction off) are still logged on the server (raw Azure), so a review sees everything shown. */
function logShort(item) {
	fetch('/api/correct', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ session: sessionId, room: settings.room, seg: item.seg, en: item.en, tr: item.tr, logOnly: true }),
	}).catch(() => {});
}

async function correctItem(item, carry = false) {
	const run = runId;
	try {
		const res = await fetch('/api/correct', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				session: sessionId,
				room: settings.room,
				seg: item.seg,
				en: item.en,
				tr: item.tr, // Azure's own translation, logged on the server for accuracy review
				prev: FinalQueue.context(published, queue.items, item),
				targets: targets(),
				passage: settings.passage,
				notes: settings.notes,
				names: extraNames(),
				carry,
			}),
			signal: AbortSignal.timeout(CORRECT_TIMEOUT_MS + 30 * item.en.split(/\s+/).length),
		});
		const body = await res.json();
		if (body.drop === true && run === runId) {
			corrected += 1;
			changed += 1;
			$('fixed').textContent = `${changed}/${corrected}`;
			return queue.settle(item, { drop: true, en: '', tr: {}, asr: item.en });
		}
		if (body.rest && run === runId) {
			corrected += 1;
			$('fixed').textContent = `${changed}/${corrected}`;
			return carryRest(item, body);
		}
		if (body.en) {
			corrected += 1;
			if (body.en !== item.en) changed += 1;
			$('fixed').textContent = `${changed}/${corrected}`;
			if (run !== runId) return; // stopped (maybe restarted elsewhere) while this was out
			return queue.settle(item, { en: body.en, tr: { ...item.tr, ...body.tr }, asr: item.en, parts: body.parts });
		}
	} catch {
		// Too slow or failed: Azure's version goes on screen.
	}
	if (run === runId) queue.settle(item, null);
}

/**
 * The AI captioned the finished sentences and handed back the unfinished end (`body.rest`, as heard). The end waits
 * for the next result from Azure and is joined in front of it; if the speaker pauses, it goes out on its own.
 */
// The heard text minus the carried end. The AI may reword the end, so when it is not the exact tail, keep it all.
function heardBefore(heard, rest) {
	return heard.endsWith(rest) ? heard.slice(0, heard.length - rest.length).trim() : heard;
}
function carryRest(item, body) {
	if (!queue.items.includes(item)) return; // stopped meanwhile
	const next = queue.items[queue.items.indexOf(item) + 1];
	const whole = !body.parts?.length;
	if (!whole) queue.settle(item, { en: body.en, tr: body.tr, asr: heardBefore(item.en, body.rest), parts: body.parts });
	if (next?.holdTimer && (next.src || 'en') === (item.src || 'en')) {
		// The next result is already here and waiting: the end goes in front of it.
		next.en = `${body.rest} ${next.en}`;
		if (whole) {
			next.tr = joinTr(item.tr, next.tr);
			next.lagFrom = item.lagFrom;
			queue.remove(item);
		}
	} else if (next) {
		// The next result is already with the AI (or, in two-way, was said by the other side): the end is captioned alone.
		if (whole) return correctItem(item, false);
		const r = queue.insertBefore({ seg: `${item.seg}r`, en: body.rest, tr: {}, out: null, done: false }, next);
		Object.assign(r, { session: item.session, src: item.src, held: MAX_HOLDS, private: false, lagFrom: item.lagFrom });
		correctItem(r, false);
	} else {
		// The usual case: nothing newer yet. Hold the end like a fragment.
		const r = whole ? item : queue.insertBefore({ seg: `${item.seg}r`, en: body.rest, tr: {}, out: null, done: false }, null);
		if (whole) r.en = body.rest;
		Object.assign(r, { session: item.session, src: item.src, held: Math.max(item.held || 0, MAX_HOLDS - 1), private: false, lagFrom: item.lagFrom });
		r.holdTimer = setTimeout(() => releaseItem(r, true), FRAGMENT_HOLD_MS);
	}
	showNow();
}

/** Called by the queue, in spoken order, when a sentence is ready. */
function publishFinal(item) {
	if (!running) return;
	const out = item.out;
	if (out.drop) {
		// The AI could not make sense of it (music, crowd, noise): kept in the transcript, never shown.
		addLog('', {}, out.asr, true);
		if (!hidden) publish({ t: 'interim', seg: `${item.seg}x`.replace(/[^\w.-]/g, '').slice(0, 64), ...queue.compose(current, targets()) });
		showNow();
		return;
	}
	const f = item.lagFrom;
	const lagMs = finalLagMs(performance.now(), f.streamStartMs, f.offset, f.duration);
	lags.push(lagMs);
	if (lags.length > 100) lags.shift();
	segCount += 1;
	$('lag50').textContent = `${(percentile(lags, 50) / 1000).toFixed(1)} s`;
	ui?.onLag(percentile(lags, 50) / 1000);
	$('segs').textContent = segCount;
	published.push(out.en);
	if (published.length > 5) published.shift();
	addLog(out.en, out.tr, out.asr);
	// Screens get caption-sized parts: the LLM's, or Azure's text split at sentence ends.
	const parts = out.parts?.length ? out.parts : splitLong(out.en, out.tr);
	if (!hidden && !item.private) {
		const src = item.src && item.src !== 'en' ? { src: item.src } : {};
		parts.forEach((p, i) => publish({ t: 'final', seg: parts.length > 1 ? `${item.seg}.${i}` : item.seg, en: p.en, tr: { ...out.tr, ...p.tr }, lagMs, ...src }));
		// Zoom gets the other side's words: English for a sentence spoken in the first language.
		for (const p of parts) {
			if (src.src) zoomSend(p.en, 'en');
			else zoomSend({ ...out.tr, ...p.tr }[settings.targets[0]] || p.en);
		}
	}
	if (queue.size || current) publishInterim(`${item.seg}i`);
	showNow();
}

function publishInterim(seg) {
	if (hidden) return;
	// A private sentence is still being spoken or corrected: say nothing until it has gone by.
	if ((current && current.offset < privateBefore) || queue.items.some((i) => i.private)) return;
	// Two-way: a live line is one side's words only (the boxes on the camera page are per side): the sentence being
	// spoken, with the other side's still-waiting sentences left out until they settle.
	const src = current?.src || queue.items.at(-1)?.src || 'en';
	const c = livePair ? FinalQueue.prototype.compose.call({ items: queue.items.filter((i) => (i.src || 'en') === src) }, current, targets()) : queue.compose(current, targets());
	if (c.en) publish({ t: 'interim', seg: seg.replace(/[^\w.-]/g, '').slice(0, 64), en: tail(c.en, 'en'), tr: Object.fromEntries(Object.entries(c.tr).map(([l, t]) => [l, tail(t, l)])), ...(src && src !== 'en' ? { src } : {}) });
}

// Screens show only the latest part of the live line: a speaker who never pauses can run it past 70 words, and
// the settled captions follow within seconds anyway. Words for spaced languages, characters for Chinese.
const LIVE_TAIL = { en: 28, vi: 38, fa: 30, 'zh-Hant': 45 };
function tail(text, lang) {
	const max = LIVE_TAIL[lang] || 30;
	if (lang === 'zh-Hant') return text.length > max ? `…${text.slice(-max)}` : text;
	const w = text.split(/\s+/);
	return w.length > max ? `…${w.slice(-max).join(' ')}` : text;
}

function showNow() {
	const c = queue.compose(current, targets());
	$('now-en').textContent = c.en;
	$('now-tr').textContent = Object.values(c.tr)[0] || '';
}

async function closeRecognizer() {
	clearInterval(tokenTimer);
	recSession += 1; // its sessionStopped/canceled events must not schedule a restart
	const rec = recognizer;
	recognizer = null;
	if (!rec) return;
	await new Promise((ok) => rec.stopContinuousRecognitionAsync(ok, ok));
	rec.close();
	rec._ltStream?.getTracks().forEach((t) => t.stop());
}

function scheduleRestart() {
	if (!running || paused || restartTimer) return;
	restartTimer = setTimeout(async () => {
		restartTimer = null;
		if (!running || paused) return;
		try {
			await closeRecognizer();
			await openRecognizer();
		} catch (e) {
			if (e instanceof LimitError) return stop(e.message, 'daily limit');
			setState(`Reconnect failed (${e.message}). Retrying…`);
			scheduleRestart();
		}
	}, 2000);
}

// ---------------------------------------------------------------- transcript
const historyCount = () => Math.max(transcript.length, roomLines);

/** Clears the transcript here and the room's lines (phones, overlays and the camera page clear too). */
function clearTranscript() {
	transcript.length = 0;
	roomLines = 0;
	pendingFinals.length = 0; // lines held back while offline would bring the cleared ones back
	$('log').innerHTML = '<li class="log-empty">Captions will appear here.</li>';
	if (ws && ws.readyState === 1) publish({ t: 'clear' });
	else clearPending = true;
	sendOpState();
}

function addLog(en, tr, asr, dropped = false) {
	const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
	transcript.push({ time, en, tr, asr, dropped });
	$('log').querySelector('.log-empty')?.remove();
	const li = document.createElement('li');
	const t = document.createElement('time');
	t.textContent = time;
	li.append(t);
	for (const [lang, s] of Object.entries(tr)) {
		const p = document.createElement('p');
		p.className = 'tr';
		p.lang = lang;
		p.dir = RTL.has(lang) ? 'rtl' : 'auto';
		p.textContent = s;
		li.append(p);
	}
	const p1 = document.createElement('p');
	p1.className = 'en';
	p1.textContent = dropped ? `Left out (unclear audio): ${asr}` : en;
	if (dropped) li.className = 'dropped';
	if (asr && asr !== en) p1.title = `Heard: ${asr}`;
	li.append(p1);
	$('log').prepend(li);
	while ($('log').children.length > 300) $('log').lastChild.remove();
}

// ---------------------------------------------------------------- remote control (a phone on /operator/remote)
// The phone presses this page's buttons through the room. The sound and Azure stay here, so every press runs the same
// code as a click, and the page shows what changed and who did it.
function onRemotes(n) {
	remotes = n;
	clearInterval(remoteTimer);
	remoteTimer = null;
	if (remotes > 0) {
		sendOpState();
		remoteTimer = setInterval(sendOpState, 1000); // the level bar and the state, while a phone is looking
	}
	showRemoteNote();
}

function showRemoteNote() {
	const parts = [];
	if (remotes > 0) parts.push(remotes === 1 ? 'A phone is controlling this page.' : `${remotes} phones are controlling this page.`);
	if (remoteSaid) parts.push(remoteSaid);
	$('remote-note').textContent = parts.join(' ');
	$('remote-note').hidden = !parts.length;
}

/** What a start from the phone cannot do alone (Chrome asks the person at the computer). */
function remoteNeeds() {
	if (running) return '';
	if (twoWay() && settings.twoWayMix && !(mixCtx && displayStream)) return 'Start needs the computer: Chrome asks there which Zoom window to share.';
	if ($('mic').value === SHARE && !mediaStream) return 'Start needs the computer: Chrome asks there which app or tab to listen to.';
	return '';
}

function opState() {
	return {
		t: 'opstate',
		running,
		paused,
		hidden,
		starting: !running && $('start').disabled,
		headline: $('headline').textContent,
		state: $('state').textContent,
		viewers,
		volume: settings.volume,
		level: lastDb === null ? null : Math.round(lastDb),
		input: $('mic').selectedOptions[0]?.textContent || '',
		pair: twoWay() ? pairText() : '',
		langs: $('langs-watched')?.textContent || '',
		audio: !mediaStream ? 'none' : [volCtx, mixCtx].some((c) => c && c.state === 'suspended') ? 'click' : 'ok',
		needs: remoteNeeds(),
		history: running ? 0 : historyCount(),
		note: remoteSaid,
		texts: remoteTexts(),
		controls: remoteControls(),
		mics: [...$('mic').options].map((o) => ({ v: o.value, l: o.textContent, off: o.disabled || o.value === SHARE })),
	};
}

// What the phone repeats from this page: the same words, by the same ids.
const TEXT_IDS = ['ready-note', 'sound-chip', 'where-chip', 'hw-sound', 'hw-delay', 'hw-delay-chip', 'hw-net', 'hw-net-chip', 'langs-watched', 'now-tr', 'now-en', 'att-title', 'att-text', 'two-way-room-note', 'mic-note', 'lag50', 'segs', 'fixed', 'viewers'];
function remoteTexts() {
	const out = {};
	for (const id of TEXT_IDS) {
		const el = $(id);
		// Words on a part of the page that is not showing (a dismissed alert, a note with nothing to say) are left out.
		if (!el) continue;
		const off = el.closest('[hidden]');
		out[id] = off && off.id !== 'view-console' ? '' : el.textContent.trim();
	}
	return out;
}

// The controls a phone may change, each found as on the page (the language chips and the "where" switches by value).
const REMOTE_KEYS = ['target:vi', 'target:fa', 'target:zh-Hant', 'dest:projector', 'dest:phones', 'dest:livestream', 'dest:zoom', 'zoom-en', 'two-way-room', 'mic', 'passage', 'notes', 'extra', 'fix'];
function controlEl(key) {
	const [kind, v] = key.split(':');
	if (kind === 'target') return document.querySelector(`input[name=target][value="${CSS.escape(v)}"]`);
	if (kind === 'dest') return document.querySelector(`input[data-dest="${CSS.escape(v)}"]`);
	return $(key);
}
/** Not on this page in this mode (Sunday or Zoom class), or on a part not showing. */
function controlHidden(el) {
	// The whole console is hidden while Advanced settings are open here: its controls still work from a phone.
	const off = el.closest('[hidden]');
	if (off && off.id !== 'view-console') return true;
	if (el.closest('.live-only') && !running) return true;
	return MODE === 'zoom' ? !!el.closest('.sunday-only, #card-where') : !!el.closest('.zoom-only');
}
function remoteControls() {
	const out = {};
	for (const key of REMOTE_KEYS) {
		const el = controlEl(key);
		if (!el) continue;
		out[key] = { v: el.type === 'checkbox' ? el.checked : el.value, off: el.disabled, hid: controlHidden(el) };
		if (key === 'two-way-room') out[key].opts = [...el.options].map((o) => ({ v: o.value, l: o.textContent, off: o.disabled }));
	}
	return out;
}

const DEST_NAMES = { projector: 'the projector', phones: 'phones in the room', livestream: 'the livestream', zoom: 'the Zoom meeting' };
const FIELD_NAMES = { passage: 'the Bible passage', notes: "what's happening", extra: 'the names and words' };
/** A phone changes one control: the same as clicking or typing in it here, so the page's own code runs. */
function applyControl(key, value) {
	const el = REMOTE_KEYS.includes(key) ? controlEl(key) : null;
	if (!el) throw new Error('That is not on this operator page.');
	if (controlHidden(el)) throw new Error('That is not on the operator page right now.');
	if (el.disabled) throw new Error('That cannot be changed while captions are running. Stop them first.');
	const [kind, v] = key.split(':');
	if (el.type === 'checkbox') {
		if (typeof value !== 'boolean') throw new Error('bad value');
		if (el.checked !== value) {
			el.checked = value;
			el.dispatchEvent(new Event('change'));
		}
		if (el.checked !== value) throw new Error(kind === 'target' ? 'At least one language stays offered, and at most three.' : 'The operator page kept it as it was.');
		if (kind === 'target') return `${value ? 'Offered' : 'Stopped offering'} ${el.dataset.name || v}`;
		if (kind === 'dest') return `Turned ${value ? 'on' : 'off'} ${DEST_NAMES[v] || v}`;
		return `Turned English too ${value ? 'on' : 'off'}`;
	}
	if (typeof value !== 'string') throw new Error('bad value');
	if (el.tagName === 'SELECT') {
		const opt = [...el.options].find((o) => o.value === value);
		if (!opt || opt.disabled) throw new Error('That choice is not available on the operator page.');
		if (key === 'mic' && value === SHARE) throw new Error('Listening to another app or tab needs the computer: Chrome asks there which one.');
		el.value = value;
		el.dispatchEvent(new Event('change'));
		return key === 'mic' ? `Now listening to ${opt.textContent}` : `Who speaks at the front: ${opt.textContent}`;
	}
	if (key === 'fix') {
		const name = value.trim();
		if (!name) throw new Error('Type the name first.');
		el.value = name;
		$('fix-form').requestSubmit();
		return `Added "${name}" for the next sentences`;
	}
	el.value = value;
	el.dispatchEvent(new Event('input'));
	return `Changed ${FIELD_NAMES[key] || key}`;
}

function sendOpState() {
	if (remotes > 0) publish(opState());
}

const REMOTE_LABEL = { clear: 'Cleared the transcript', start: 'Started captions', stop: 'Stopped captions', hide: 'Hid captions from screens', show: 'Showed captions on screens', force: 'Captioning anyway', volume: 'Set the volume' };

async function runRemote(m) {
	let error = '';
	let said = ''; // what a 'set' changed, in words
	try {
		switch (m.cmd) {
			case 'start': {
				if (running) throw new Error('Captions are already running.');
				if ($('start').disabled) throw new Error('Captions are already starting.');
				const needs = remoteNeeds();
				if (needs) throw new Error(needs);
				$('start-ask').hidden = true;
				if (m.clear === true) clearTranscript();
				await start();
				if (!running) error = $('state').textContent || 'Could not start.';
				break;
			}
			case 'stop':
				if (!running) throw new Error('Captions are not running.');
				// Mid-start the recognizer is still opening: stopping now would leave the page half started.
				if ($('start').disabled) throw new Error('Captions are still starting. Try Stop again in a moment.');
				await stop('Stopped from a phone.', 'remote');
				break;
			case 'hide':
			case 'show':
				if (!running) throw new Error('Captions are not running.');
				if (hidden !== (m.cmd === 'hide')) $('hide').click();
				break;
			case 'force':
				if (!(running && paused)) throw new Error('Captions are not paused.');
				forceOn();
				break;
			case 'clear':
				clearTranscript();
				break;
			case 'volume':
				if (!Number.isFinite(m.value)) throw new Error('bad volume');
				setVolume(m.value);
				save();
				break;
			case 'set':
				said = applyControl(m.key, m.value);
				break;
			default:
				throw new Error('unknown command');
		}
	} catch (e) {
		error = String(e.message || e);
	}
	const who = typeof m.by === 'string' && m.by ? m.by.split('@')[0] : 'a phone';
	const time = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	const extra = m.cmd === 'volume' ? ` to ${Math.round(settings.volume * 100)}%` : m.cmd === 'start' && m.clear === true ? ' (transcript cleared first)' : '';
	remoteSaid = error ? `${time}: ${who}'s phone could not do that: ${error}` : `${time}: ${said || REMOTE_LABEL[m.cmd]}${extra} from ${who}'s phone.`;
	showRemoteNote();
	publish({ t: 'ack', id: typeof m.id === 'string' ? m.id : '', ok: !error, error });
	sendOpState();
}

/** The link (and QR code) a phone opens to control this page, for this room. */
function renderRemoteLink() {
	const link = `${location.origin}/operator/remote${settings.room ? `?room=${encodeURIComponent(settings.room)}` : ''}`;
	$('remote-link').href = link;
	$('remote-link').textContent = link.replace(/^https?:\/\//, '');
	$('remote-url').value = link;
	const qr = qrcode(0, 'M');
	qr.addData(link);
	qr.make();
	$('remote-qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

// ---------------------------------------------------------------- run / stop / guardrails
function setState(s) {
	$('state').textContent = s;
}

function audioSec() {
	if (!running) return 0;
	const now = performance.now();
	return (now - runStartedAt - pausedMs - (paused ? now - pausedAt : 0)) / 1000;
}

function sessionReport(ended, stopReason, paused = false) {
	return JSON.stringify({ session: sessionId, room: settings.room, audioSec: audioSec(), segments: segCount, ended, stopReason, paused });
}

async function report(ended = false, stopReason = '', paused = false) {
	if (!sessionId) return null;
	try {
		const res = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: sessionReport(ended, stopReason, paused), keepalive: true });
		return res.ok ? res.json() : null;
	} catch {
		return null;
	}
}

/** Guardrails: stop by itself when a session runs too long or nobody has spoken for a while. */
function checkGuards() {
	if (!running) return;
	const now = performance.now();
	if (paused) return; // nothing is being spent; a viewer opening the captions wakes it
	if (now - runStartedAt - pausedMs > settings.maxhours * 3600e3) {
		stop(`Stopped by itself after ${settings.maxhours} hours (a microphone left on?). Press Start if the service is still going.`, 'time limit');
	} else if (now - lastSpeechAt > settings.idlemin * 60e3) {
		stop(`Stopped by itself: no speech for ${settings.idlemin} minutes. Press Start when someone is speaking.`, 'no speech');
	}
}

// An iPad (or laptop) running the console must not go to sleep mid-sermon: a sleeping screen suspends the page and
// with it the microphone. The browser drops the lock whenever the page is hidden, so it is asked for again on return.
let wakeLock = null;
async function keepAwake(on) {
	try {
		if (!on) {
			await wakeLock?.release();
			wakeLock = null;
		} else if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
			wakeLock = await navigator.wakeLock.request('screen');
			wakeLock.addEventListener('release', () => (wakeLock = null));
		}
	} catch {
		wakeLock = null; // not supported, or refused (low battery): the console still works
	}
}
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState !== 'visible' || !running) return;
	keepAwake(true);
	// iPadOS stops the microphone of a page left in the background (another app, the Home screen, a locked screen).
	if (rawStream && rawStream.getAudioTracks().some((t) => t.readyState === 'ended'))
		setState('The microphone stopped while this page was in the background. Press Stop captions, then Start captions again.');
});

async function start() {
	if (!SDK) return setState('The Azure Speech SDK did not load.');
	if (!settings.room) return setState('Choose a room first.');
	$('start').disabled = true;
	setState('Starting…');
	try {
		// The desk feed is already mixed: openInput() switches off the browser's voice-call processing.
		// Two-way with speakers needs the microphone: Zoom's own sound never contains the presenter.
		if (twoWay() && !settings.twoWayMix && $('mic').value === SHARE)
			throw new Error('two languages at once needs the pulpit mic, desk feed or a microphone as the input under Sound, not "Another app or tab"');
		if (twoWay() && settings.twoWayMix) {
			if (!mixCtx || !displayStream) await openTwoWay();
		} else if (!mediaStream || mixCtx || !rawStream || rawStream.getAudioTracks().every((t) => t.readyState !== 'live')) await openInput();
		if (!mediaStream) throw new Error('no audio input');
		// Chrome holds audio made before the page's first click; Start is a click, but a phone's Start is not.
		if (!(await wakeAudio())) throw new Error('Chrome is holding this page\'s sound until someone clicks it. Click anywhere on the operator page on the computer once, then start again');
		sessionId = crypto.randomUUID();
		runId += 1;
		running = true;
		force = false;
		paused = false;
		pausedMs = 0;
		runStartedAt = lastSpeechAt = performance.now();
		segCount = corrected = changed = 0;
		lags.length = 0;
		$('segs').textContent = '0';
		$('fixed').textContent = settings.correct ? '0/0' : 'off';
		$('lag50').textContent = '–';
		$('summary').innerHTML = '';
		$('mic').disabled = $('room').disabled = $('setup-open').disabled = $('two-way').disabled = $('two-way-mix').disabled = $('two-way-room').disabled = true;
		// Nobody watching yet: wait for the first phone or overlay instead of paying for an empty room.
		if (wantsAudio()) await openRecognizer();
		else {
			paused = true;
			pausedAt = performance.now();
		}
		$('start').textContent = 'Stop captions';
		$('start').classList.replace('primary', 'stop');
		$('hide').disabled = false;
		$('headline').textContent = 'Captions are live';
		guardTimer = setInterval(checkGuards, 30000);
		reportTimer = setInterval(() => report(), REPORT_EVERY_MS);
		sendStatus();
		renderLinks();
		showPaused();
		keepAwake(true);
	} catch (e) {
		running = false;
		paused = false;
		await closeRecognizer();
		$('mic').disabled = $('room').disabled = $('setup-open').disabled = $('two-way').disabled = $('two-way-mix').disabled = $('two-way-room').disabled = false;
		setState(e instanceof LimitError ? e.message : `Could not start: ${e.message || e}`);
	} finally {
		$('start').disabled = false;
	}
}

async function stop(message, reason) {
	if (!running) return;
	const summary = report(true, reason); // before `running` flips: audio time is measured from it
	running = false;
	runId += 1;
	queue.items.length = 0; // sentences still waiting for a correction belong to this run only
	paused = false;
	clearTimeout(pauseTimer);
	pauseTimer = null;
	clearTimeout(langTimer);
	langTimer = null;
	liveTargets = null;
	livePair = null;
	$('force').hidden = true;
	clearTimeout(restartTimer);
	clearInterval(guardTimer);
	clearInterval(reportTimer);
	restartTimer = null;
	current = null;
	await closeRecognizer();
	cleanupAudio();
	keepAwake(false);
	$('start').textContent = 'Start captions';
	$('start').classList.replace('stop', 'primary');
	$('hide').disabled = true;
	hidden = false;
	$('hide').textContent = 'Hide from screens';
	$('hide').classList.remove('hiding');
	$('mic').disabled = $('room').disabled = $('setup-open').disabled = $('two-way').disabled = $('two-way-mix').disabled = $('two-way-room').disabled = false;
	$('headline').textContent = READY[MODE].headline;
	ui?.setLive(false);
	setState(message);
	showNow();
	sendStatus();
	renderLinks();
	await openInput(); // keep the level meter alive while stopped
	renderSummary(await summary);
	loadUsage();
}

// ---------------------------------------------------------------- usage
function roomName(r) {
	return r.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function renderSummary(s) {
	if (!s) return;
	$('summary').innerHTML = '';
	const dl = document.createElement('dl');
	dl.className = 'stats';
	const rows = [
		['Captioned', duration(s.audioSec)],
		['Cost', usd(s.totalUsd)],
		['Sentences', String(s.segments)],
		['AI calls', String(s.llmCalls)],
		['AI tokens', `${((s.promptTokens + s.completionTokens) / 1000).toFixed(1)}k`],
		['Speech / AI', `${usd(s.speechUsd)} / ${usd(s.llmUsd)}`],
	];
	for (const [k, v] of rows) {
		const d = document.createElement('div');
		const dt = document.createElement('dt');
		const dd = document.createElement('dd');
		dt.textContent = k;
		dd.textContent = v;
		d.append(dt, dd);
		dl.append(d);
	}
	const h = document.createElement('p');
	h.className = 'hint';
	h.textContent = 'Last session';
	$('summary').append(h, dl);
}

async function loadUsage() {
	try {
		const res = await fetch('/api/usage');
		if (!res.ok) return;
		const { today, sessions } = await res.json();
		$('today').textContent = `Today: ${duration(today.speechMinutes * 60)} of the ${duration(today.speechCapMinutes * 60)} daily limit, and ${today.llmCalls} of ${today.llmCapCalls} AI corrections. Costs are Azure list prices in USD.`;
		const t = $('sessions');
		t.innerHTML = '<thead><tr><th scope="col">When</th><th scope="col">Room</th><th scope="col">Listening</th><th scope="col">AI fixes</th><th scope="col">Cost</th></tr></thead>';
		const tb = document.createElement('tbody');
		for (const s of sessions.slice(0, 12)) {
			const tr = document.createElement('tr');
			const when = new Date(s.started).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
			for (const v of [when, roomName(s.room || '–'), duration(s.audioSec), String(s.llmCalls), usd(s.totalUsd)]) {
				const td = document.createElement('td');
				td.textContent = v;
				tr.append(td);
			}
			if (s.stopReason && s.stopReason !== 'operator') tr.title = `Stopped: ${s.stopReason}`;
			tb.append(tr);
		}
		t.append(tb);
	} catch {}
}

// ---------------------------------------------------------------- boot
(async () => {
	renderSettings();
	bindSettings();
	try {
		const res = await fetch('/api/config');
		if (res.ok) {
			config = await res.json();
			$('who').textContent = config.user;
		}
	} catch {}
	const rooms = config.rooms?.length ? config.rooms : ['test'];
	for (const r of rooms) {
		const o = document.createElement('option');
		o.value = r;
		o.textContent = roomName(r);
		$('room').append(o);
	}
	if (!rooms.includes(settings.room)) settings.room = rooms[0];
	$('room').value = settings.room;
	save();
	ui = initConsoleUi({
		$,
		settings,
		save,
		storageKey: KEY,
		state: () => ({ running, paused }),
		elapsedMs: () => (running ? performance.now() - runStartedAt - pausedMs - (paused ? performance.now() - pausedAt : 0) : 0),
		getSetup: () => setupFlow,
		loadUsage: () => loadUsage(),
	});
	renderLinks();
	fitPreview();
	new ResizeObserver(fitPreview).observe($('preview'));
	connectPublisher();
	loadUsage();
	// Which console sections show follows "Where captions show" (setup-flow.js apply). The old guided walkthrough no
	// longer opens: the Ready checklist covers the same steps (Charles, 2026-12-12). Its menu item is hidden.
	setupFlow = initSetup({ $, settings, save, isRunning: () => running, forcedDest: () => (MODE === 'zoom' ? ['zoom'] : null), onApply: () => ui.refresh() });
	ui.refresh();
	if (twoWayExpired) setState('"Who speaks at the front" is back to English only: two languages was chosen more than a day ago. Choose it again under Languages to offer if today needs it.');
	// Zoom class: opening the camera window is the last step, so it also starts the captions.
	if (MODE === 'zoom') $('cam-link').addEventListener('click', () => !running && start());
	$('mic-ask').onclick = askMic;
	await watchMicPermission();
	await listMics();
	// Chrome may start an AudioContext suspended until the first click; the meter must not look dead.
	document.addEventListener('pointerdown', () => audioCtx?.state === 'suspended' && audioCtx.resume());
	navigator.mediaDevices.addEventListener?.('devicechange', () => !running && listMics());
	window.addEventListener('beforeunload', (e) => {
		if (running) e.preventDefault();
	});
	// Closing the tab mid-service still records the session's usage.
	window.addEventListener('pagehide', () => {
		if (running) navigator.sendBeacon('/api/session', new Blob([sessionReport(true, 'page closed')], { type: 'application/json' }));
	});
})();
