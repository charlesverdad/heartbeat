// Camera with captions: a webcam picture with the room's live captions (the FreeShow overlay) drawn on top, for
// sharing as a window in Zoom (or any video call) so viewers see captions burned into the picture. Optional slides
// (a Google Slides deck, or a captured window) take the top of the window, with the camera as a small picture.
// /cam/<room>?<overlay options>  Options pass to the overlay (lang, lines, size, bg, en…); defaults suit video.
const $ = (id) => document.getElementById(id);
const body = document.body;
const room = location.pathname.split('/').filter(Boolean)[1];
// Caption settings live in the link, as on the Heartbeat screens: change them in the card, then Copy link.
const DEFAULTS = { lang: 'vi', lang2: '', lines: '2', size: '46', bg: '1', en: '0', hold: '10', freeze: '0', pace: '700', interim: '1', pop: '1', others: '0', split: '0' };
const q = new URLSearchParams(location.search);
for (const [k, v] of Object.entries(DEFAULTS)) if (!q.has(k)) q.set(k, v);
// A hand-edited link can't put values the controls can't show.
const LANGS = ['vi', 'fa', 'zh-Hant', 'en'];
if (!LANGS.includes(q.get('lang'))) q.set('lang', DEFAULTS.lang);
if (!LANGS.includes(q.get('lang2')) || q.get('lang2') === q.get('lang')) q.set('lang2', '');
for (const [k, lo, hi] of [['lines', 1, 6], ['size', 12, 200], ['hold', 0, 120]]) {
	const n = Math.round(+q.get(k));
	q.set(k, Number.isFinite(n) && n >= lo && n <= hi ? String(n) : DEFAULTS[k]);
}
let ready = false; // place() needs the saved settings, read further down
// Up to two languages, each in its own caption frame, the second underneath; the English line (if wanted) goes
// under the last one only.
function captions() {
	const src = (lang, en) => {
		const o = new URLSearchParams(q);
		o.delete('lang2');
		o.set('lang', lang);
		o.set('en', en);
		// Two boxes: each shows every line in its own language, as a phone does. The projector's swap (a line spoken
		// in its language shown in English) would put English in the Vietnamese box.
		if (q.get('lang2')) o.set('pair', '0');
		return `/o/${encodeURIComponent(room)}?${o}`;
	};
	const two = !!q.get('lang2');
	const split = two && q.get('split') === '1';
	$('splitwrap').hidden = !two;
	// Top / bottom: the second frame moves into a box of its own (moving a frame reloads it, only on a change).
	const home = split ? $('capbox2') : $('capbox');
	if ($('captions2').parentElement !== home) {
		// Back in the shared box it goes under the first language, as before.
		if (split) home.prepend($('captions2'));
		else $('captions').after($('captions2'));
	}
	$('capbox2').hidden = !split;
	$('captions').src = src(q.get('lang'), two ? '0' : q.get('en'));
	$('captions2').hidden = !two;
	if (two) $('captions2').src = src(q.get('lang2'), q.get('en'));
	else $('captions2').removeAttribute('src');
	if (ready) place();
	// The address bar keeps only what differs from the defaults, so a copied link stays short.
	const link = new URLSearchParams([...q].filter(([k, v]) => DEFAULTS[k] !== v));
	history.replaceState(null, '', `${location.pathname}${link.size ? `?${link}` : ''}`);
}
captions();
if (!['0', '400', '700', '1000', '1500'].includes(q.get('pace'))) q.set('pace', DEFAULTS.pace);
const fields = { 'c-lang': 'lang', 'c-lang2': 'lang2', 'c-lines': 'lines', 'c-size': 'size', 'c-hold': 'hold', 'c-pace': 'pace' };
for (const [id, k] of Object.entries(fields)) {
	$(id).value = q.get(k);
	$(id).onchange = (e) => {
		let v = e.target.value;
		if (e.target.type === 'number') {
			// Any whole number in range: a typed 25 is fine though the arrows step by 2; 300 becomes the maximum.
			const n = Math.round(+v);
			if (v === '' || !Number.isFinite(n)) return (e.target.value = q.get(k));
			v = String(Math.min(+e.target.max, Math.max(+e.target.min, n)));
			e.target.value = v;
		} else if (k !== 'lang2' && !v) return (e.target.value = q.get(k));
		q.set(k, v);
		if (q.get('lang2') === q.get('lang')) $('c-lang2').value = q.set('lang2', '') ?? '';
		captions();
	};
}
for (const [id, k] of Object.entries({ 'c-split': 'split', 'c-bg': 'bg', 'c-en': 'en', 'c-freeze': 'freeze', 'c-interim': 'interim', 'c-pop': 'pop', 'c-others': 'others' })) {
	$(id).checked = q.get(k) === '1';
	$(id).onchange = (e) => {
		q.set(k, e.target.checked ? '1' : '0');
		captions();
	};
}
// Advanced: the less used options, behind the Advanced button (remembered on this computer).
const adv = (on) => {
	body.classList.toggle('adv-on', on);
	$('adv').setAttribute('aria-pressed', String(on));
	localStorage.setItem('lt.cam.adv', on ? '1' : '0');
};
adv(localStorage.getItem('lt.cam.adv') === '1');
$('adv').onclick = () => adv(!body.classList.contains('adv-on'));
$('copy').onclick = async () => {
	await navigator.clipboard.writeText(location.href).catch(() => {});
	$('copy').textContent = 'Copied';
	setTimeout(() => ($('copy').textContent = 'Copy link'), 1500);
};

const saved = JSON.parse(localStorage.getItem('lt.cam') || '{}');
const save = () => localStorage.setItem('lt.cam', JSON.stringify(saved));
// Settings from before the settings card could hide the camera (an unticked "Camera in corner", an odd position).
if (saved.v !== 2) {
	delete saved.corner;
	delete saved.pip;
	saved.v = 2;
}
saved.mirror ??= true; // a selfie view looks natural to the speaker; text behind them reads backwards, so it can be unticked
saved.corner ??= true;
$('mirror').checked = saved.mirror;
$('video').classList.toggle('mirror', saved.mirror);
$('mirror').onchange = (e) => {
	saved.mirror = e.target.checked;
	$('video').classList.toggle('mirror', saved.mirror);
	save();
};
$('corner').checked = saved.corner;
body.classList.toggle('nocam', !saved.corner);
$('corner').onchange = (e) => {
	saved.corner = e.target.checked;
	body.classList.toggle('nocam', !saved.corner);
	save();
	place();
};

// Camera
let stream = null;
let opening = 0; // a newer open, or a pause, makes an open still waiting for the camera give up
async function open(deviceId) {
	const my = ++opening;
	stream?.getTracks().forEach((t) => t.stop());
	stream = null;
	let s;
	try {
		s = await navigator.mediaDevices.getUserMedia({
			video: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
			audio: false,
		});
	} catch (e) {
		if (my === opening) $('msg').textContent = `The camera did not start: ${e.message || e.name}. Allow it in the address bar, or choose another camera.`;
		return;
	}
	if (my !== opening) return s.getTracks().forEach((t) => t.stop());
	stream = s;
	camPaused(false); // only once the camera is really back
	$('video').srcObject = stream;
	$('msg').textContent = '';
	const id = stream.getVideoTracks()[0]?.getSettings().deviceId;
	if (id) {
		saved.camera = id;
		save();
	}
	await list();
}
async function list() {
	const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
	$('camera').innerHTML = '';
	for (const c of cams) {
		const o = document.createElement('option');
		o.value = c.deviceId;
		o.textContent = c.label || `Camera ${c.deviceId.slice(0, 6)}`;
		$('camera').append(o);
	}
	if (saved.camera) $('camera').value = saved.camera;
}
$('camera').onchange = (e) => open(e.target.value);
// Pause camera: the camera is let go (its light goes off) and viewers see the Heartbeat lockup, or with slides just
// the slides; Resume opens it again. The camera keeps its place and size.
const pressed = (cls, on, label) =>
	document.querySelectorAll(cls).forEach((b) => {
		b.setAttribute('aria-pressed', String(on));
		b.textContent = label;
	});
function camPaused(on) {
	body.classList.toggle('campaused', on);
	pressed('.campause', on, on ? 'Resume camera' : 'Pause camera');
	if (ready) place(); // an unmoved caption box takes the room the small camera leaves
}
function toggleCam() {
	if (body.classList.contains('campaused')) return open(saved.camera);
	opening++; // a camera still starting is let go as soon as it arrives
	stream?.getTracks().forEach((t) => t.stop());
	stream = null;
	$('video').srcObject = null;
	$('msg').textContent = '';
	camPaused(true);
}
document.querySelectorAll('.campause').forEach((b) => (b.onclick = toggleCam));

// Slides: a Google Slides deck, or a captured window (PowerPoint, Keynote, a PDF…), above the captions.
// A deck plays in Google's own embed player with its toolbar hidden (rm=minimal); with keyboard focus in it, Google
// handles the arrows, a clicker and clicks itself, animations included. Only a deck's own address is framed, rebuilt
// from its id.
function slidesEmbed(text) {
	let u;
	try {
		u = new URL(String(text).trim());
	} catch {
		return '';
	}
	if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return '';
	const m = u.pathname.match(/^\/presentation\/d\/(e\/)?([\w-]{10,})/);
	return m ? `https://docs.google.com/presentation/d/${m[1] || ''}${m[2]}/embed?start=false&loop=false&delayms=600000&rm=minimal` : '';
}
$('deckurl').value = saved.deck || '';
function focusDeck() {
	if (!body.classList.contains('deck')) return false;
	if (document.activeElement?.closest('#panel:not(.hide)')) return true; // typing in the open settings card
	$('deck').focus();
	return true;
}
$('deck').addEventListener('load', focusDeck);
let slides = null;
function showing(kind) {
	body.classList.remove('share', 'deck');
	body.classList.toggle('slides', !!kind);
	if (kind) body.classList.add(kind);
	$('stop').hidden = !kind;
	document.querySelectorAll('.sharepause').forEach((b) => (b.hidden = kind !== 'share'));
	$('camwrap').hidden = !kind;
	$('deck-note').hidden = kind !== 'deck';
	place();
}
// Pause slides (a shared window only): the picture holds its last frame, as Zoom's Pause Share does, so the speaker
// can find the next file or slide without viewers watching.
function sharePaused(on) {
	if (on) $('screen').pause();
	else if ($('screen').srcObject) $('screen').play().catch(() => {});
	pressed('.sharepause', on, on ? 'Resume slides' : 'Pause slides');
}
document.querySelectorAll('.sharepause').forEach((b) => (b.onclick = () => sharePaused(!$('screen').paused)));
function stopSlides() {
	sharePaused(false);
	slides?.getTracks().forEach((t) => t.stop());
	slides = null;
	$('screen').srcObject = null;
	$('deck').removeAttribute('src');
	showing('');
}
$('gslides').onclick = () => {
	const url = $('deckurl').value.trim();
	const next = slidesEmbed(url);
	if (!next) {
		$('deckurl').setCustomValidity('Paste the link of a Google Slides deck (shared as “anyone with the link”).');
		$('deckurl').reportValidity();
		return;
	}
	saved.deck = url;
	save();
	stopSlides();
	$('deck').src = next;
	showing('deck');
};
$('deckurl').oninput = () => $('deckurl').setCustomValidity('');
$('deckurl').onkeydown = (e) => e.key === 'Enter' && $('gslides').click();
$('window').onclick = async () => {
	let s;
	try {
		s = await navigator.mediaDevices.getDisplayMedia({
			video: { frameRate: { ideal: 15 } },
			audio: false,
			selfBrowserSurface: 'exclude', // sharing this page inside itself makes an endless mirror
			surfaceSwitching: 'include',
		});
	} catch {
		return; // cancelled
	}
	stopSlides();
	slides = s;
	slides.getVideoTracks()[0].addEventListener('ended', stopSlides);
	$('screen').srcObject = slides;
	showing('share');
	// Sharing a window puts Chrome's "Sharing … to this tab" bar above the page; full screen hides it, and the toolbar.
	// Chrome may refuse once the picker has taken the click's moment (then F, or the button, does it).
	if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
};
$('stop').onclick = stopSlides;

// The small camera: drag to move, drag the corner grip to resize. Kept as fractions of the window; it starts in the
// bottom-right corner, beside the captions.
const cam = $('video');
function place() {
	const p = (saved.pip ??= { w: 0.22, x: 0.77, y: 1 });
	const w = Math.min(Math.max(p.w, 0.08), 0.6);
	const h = (w * innerWidth * 9) / 16 / innerHeight;
	const gap = 12 / innerWidth;
	const x = Math.min(Math.max(p.x, 0), 1 - w - gap);
	const y = Math.min(Math.max(p.y, 0), Math.max(0, 1 - h - 12 / innerHeight));
	Object.assign(p, { w, x, y });
	body.style.setProperty('--x', `${x * 100}vw`);
	body.style.setProperty('--y', `${y * 100}vh`);
	body.style.setProperty('--w', `${w * 100}vw`);
	const r = cam.getBoundingClientRect();
	if (body.classList.contains('slides')) Object.assign($('grip').style, { left: `${r.right - 24}px`, top: `${r.bottom - 24}px` });
	// The caption box: each frame is as tall as its lines (the overlay keeps its text at the bottom of its frame).
	const size = +q.get('size');
	const two = !!q.get('lang2');
	const frameH = (en) => Math.ceil(size * (+q.get('lines') * 1.25 + (en ? 0.86 : 0) + 1.5));
	$('captions').style.height = `${frameH(!two && q.get('en') === '1')}px`;
	$('captions2').style.height = `${frameH(q.get('en') === '1')}px`;
	const boxH = $('capbox').offsetHeight;
	let c = saved.cap;
	if (!c) {
		// Not moved yet: along the bottom; beside the small camera when it sits down there with slides.
		const inBand = body.classList.contains('slides') && !body.classList.contains('nocam') && r.bottom > innerHeight * 0.78;
		const onRight = r.left + r.width / 2 > innerWidth / 2;
		const left = inBand && !onRight ? r.right + 8 : 0;
		const right = inBand && onRight ? r.left - 8 : innerWidth;
		c = { x: left / innerWidth, w: (right - left) / innerWidth, y: 1 };
	}
	fit($('capbox'), 'cap', c, boxH);
	// The top box (Top / bottom): along the top until moved.
	if (!$('capbox2').hidden) fit($('capbox2'), 'cap2', saved.cap2 || { x: 0, y: 0, w: 1 }, $('capbox2').offsetHeight);
}
// Keeps a caption box on screen and puts it there; a moved box's place (fractions of the window) is remembered.
function fit(box, key, c, boxH) {
	const cw = Math.min(Math.max(c.w, 0.2), 1);
	const cx = Math.min(Math.max(c.x, 0), 1 - cw);
	const cy = Math.min(Math.max(c.y, 0), Math.max(0, (innerHeight - boxH) / innerHeight));
	if (saved[key]) Object.assign(saved[key], { x: cx, y: cy, w: cw });
	box.style.left = `${cx * innerWidth}px`;
	box.style.top = `${cy * innerHeight}px`;
	box.style.width = `${cw * innerWidth}px`;
}
function drag(e, resize) {
	if (!body.classList.contains('slides')) return;
	e.preventDefault();
	const r = cam.getBoundingClientRect();
	const start = { x: e.clientX, y: e.clientY };
	body.classList.add('dragging');
	const move = (ev) => {
		const dx = ev.clientX - start.x;
		const dy = ev.clientY - start.y;
		saved.pip = resize
			? { x: r.left / innerWidth, y: r.top / innerHeight, w: (r.width + Math.max(dx, (dy * 16) / 9)) / innerWidth }
			: { x: (r.left + dx) / innerWidth, y: (r.top + dy) / innerHeight, w: r.width / innerWidth };
		place();
	};
	const up = () => {
		removeEventListener('pointermove', move);
		removeEventListener('pointerup', up);
		body.classList.remove('dragging');
		save();
		focusDeck();
	};
	addEventListener('pointermove', move);
	addEventListener('pointerup', up);
}
cam.addEventListener('pointerdown', (e) => drag(e, false));
// The caption box: drag to move, drag its corner to change the width. Remembered on this computer.
function capDrag(e, resize, box = 'capbox', key = 'cap') {
	e.preventDefault();
	e.stopPropagation();
	const r = $(box).getBoundingClientRect();
	const start = { x: e.clientX, y: e.clientY };
	body.classList.add('dragging');
	const move = (ev) => {
		const dx = ev.clientX - start.x;
		const dy = ev.clientY - start.y;
		saved[key] = resize
			? { x: r.left / innerWidth, y: r.top / innerHeight, w: (r.width + dx) / innerWidth }
			: { x: (r.left + dx) / innerWidth, y: (r.top + dy) / innerHeight, w: r.width / innerWidth };
		place();
	};
	const up = () => {
		removeEventListener('pointermove', move);
		removeEventListener('pointerup', up);
		body.classList.remove('dragging');
		save();
		focusDeck();
	};
	addEventListener('pointermove', move);
	addEventListener('pointerup', up);
}
$('caphit').addEventListener('pointerdown', (e) => capDrag(e, false));
$('capgrip').addEventListener('pointerdown', (e) => capDrag(e, true));
$('caphit2').addEventListener('pointerdown', (e) => capDrag(e, false, 'capbox2', 'cap2'));
$('capgrip2').addEventListener('pointerdown', (e) => capDrag(e, true, 'capbox2', 'cap2'));
$('cap-reset').onclick = () => {
	delete saved.cap;
	delete saved.cap2;
	save();
	place();
};
$('grip').addEventListener('pointerdown', (e) => drag(e, true));
addEventListener('resize', place);

// Settings card: minimise with its button, H or Esc; the Settings button (shown while the mouse moves) brings it back.
function panel(open) {
	$('panel').classList.toggle('hide', !open);
	$('panel').inert = !open; // out of the tab order while minimised
	$('quick').hidden = open;
	if (!open && !focusDeck()) document.activeElement?.blur(); // keys (a clicker's) go to the deck, not a button
}
$('hide').onclick = () => panel(false);
$('open').onclick = () => panel(true);
const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
$('full').onclick = full;
$('full2').onclick = full;
addEventListener('keydown', (e) => {
	if (e.metaKey || e.ctrlKey || e.altKey) return;
	const k = e.key.toLowerCase();
	const t = e.target instanceof Element ? e.target : body;
	if (t.matches('input:not([type=checkbox]), select') && k !== 'escape') return;
	if (k === 'h') panel($('panel').classList.contains('hide'));
	else if (k === 'escape') panel(false);
	else if (k === 'f') full();
	else if (k === 'p') toggleCam();
});

// The cursor, the Settings button and the resize grip fade when the mouse rests, so they are not in the shared picture.
let idle;
const wake = () => {
	body.classList.remove('idle');
	clearTimeout(idle);
	idle = setTimeout(() => body.classList.add('idle'), 2500);
};
for (const ev of ['mousemove', 'pointerdown', 'keydown', 'touchstart']) addEventListener(ev, wake);
wake();
ready = true;
place();
open(saved.camera);
