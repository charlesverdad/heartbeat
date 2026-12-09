// Camera with captions: a webcam picture with the room's live captions (the FreeShow overlay) drawn on top, for
// sharing as a window in Zoom (or any video call) so viewers see captions burned into the picture. Optional slides
// (a Google Slides deck, or a captured window) take the top of the window, with the camera as a small picture.
// /cam/<room>?<overlay options>  Options pass to the overlay (lang, lines, size, bg, en…); defaults suit video.
const $ = (id) => document.getElementById(id);
const body = document.body;
const room = location.pathname.split('/').filter(Boolean)[1];
const q = new URLSearchParams(location.search);
for (const [k, v] of Object.entries({ lines: '2', size: '46', bg: '1', hold: '10' })) if (!q.has(k)) q.set(k, v);
$('captions').src = `/o/${encodeURIComponent(room)}?${q}`;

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
async function open(deviceId) {
	stream?.getTracks().forEach((t) => t.stop());
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			video: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
			audio: false,
		});
	} catch (e) {
		$('msg').textContent = `The camera did not start: ${e.message || e.name}. Allow it in the address bar, or choose another camera.`;
		return;
	}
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

// Slides: a Google Slides deck, or a captured window (PowerPoint, Keynote, a PDF…), above the captions.
// A deck plays in Google's embed player with its toolbar hidden. The player can only be steered from outside by loading
// it at a slide (#slide=N), so three frames hold the current, next and previous slides and swap instantly; this page
// takes the clicks (left half back, right half on) and the keys (arrows, Page Up/Down from a clicker, Space).
// Only a deck's own address is framed, rebuilt from its id.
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
const frames = [...document.querySelectorAll('#deck iframe')];
let embed = '';
let slideNo = 1;
function load(frame, n) {
	if (frame.dataset.n === String(n) && frame.dataset.src === embed) return;
	frame.dataset.n = String(n);
	frame.dataset.src = embed;
	frame.src = `${embed}#slide=${n}`;
}
function go(n) {
	if (!embed) return;
	slideNo = Math.max(1, n);
	saved.slide = slideNo;
	save();
	// Show the frame already holding this slide, if any; the other two load its neighbours.
	const cur = frames.find((f) => f.dataset.n === String(slideNo) && f.dataset.src === embed) || frames.find((f) => !f.classList.contains('on')) || frames[0];
	for (const f of frames) f.classList.toggle('on', f === cur);
	load(cur, slideNo);
	const rest = frames.filter((f) => f !== cur);
	const want = [slideNo + 1, slideNo - 1].filter((x) => x >= 1);
	// Keep a neighbour that is already loaded where it is; give the others what is still missing.
	const missing = want.filter((x) => !rest.some((f) => f.dataset.n === String(x) && f.dataset.src === embed));
	for (const f of rest) if (!want.includes(+f.dataset.n) || f.dataset.src !== embed) if (missing.length) load(f, missing.shift());
	$('slide-no').textContent = `Slide ${slideNo}`;
}
$('deck-hit').addEventListener('click', (e) => {
	const r = $('deck-hit').getBoundingClientRect();
	go(slideNo + (e.clientX < r.left + r.width / 2 ? -1 : 1));
});
let slides = null;
function showing(kind) {
	body.classList.remove('share', 'deck');
	body.classList.toggle('slides', !!kind);
	if (kind) body.classList.add(kind);
	$('stop').hidden = !kind;
	$('camwrap').hidden = !kind;
	$('deck-note').hidden = kind !== 'deck';
	place();
}
function stopSlides() {
	slides?.getTracks().forEach((t) => t.stop());
	slides = null;
	$('screen').srcObject = null;
	embed = '';
	for (const f of frames) {
		f.removeAttribute('src');
		delete f.dataset.n;
		f.classList.remove('on');
	}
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
	const same = url === saved.deck;
	saved.deck = url;
	stopSlides();
	embed = next;
	showing('deck');
	go(same ? saved.slide || 1 : 1); // the same deck again picks up where it was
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
	// While the camera sits in the caption band, the captions stop short of it instead of running over it.
	const r = cam.getBoundingClientRect();
	const inBand = body.classList.contains('slides') && !body.classList.contains('nocam') && r.bottom > innerHeight * 0.78;
	const onRight = r.left + r.width / 2 > innerWidth / 2;
	const left = inBand && !onRight ? r.right + 8 : 0;
	const right = inBand && onRight ? r.left - 8 : innerWidth;
	Object.assign($('captions').style, { left: `${left}px`, width: `${right - left}px` });
	if (inBand || body.classList.contains('slides')) Object.assign($('grip').style, { left: `${r.right - 24}px`, top: `${r.bottom - 24}px` });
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
	};
	addEventListener('pointermove', move);
	addEventListener('pointerup', up);
}
cam.addEventListener('pointerdown', (e) => drag(e, false));
$('grip').addEventListener('pointerdown', (e) => drag(e, true));
addEventListener('resize', place);

// Settings card: minimise with its button, H or Esc; the Settings button (shown while the mouse moves) brings it back.
function panel(open) {
	$('panel').classList.toggle('hide', !open);
	$('panel').inert = !open; // out of the tab order while minimised
	$('open').hidden = open;
	if (!open) document.activeElement?.blur(); // keys (a clicker's) go to the page, not a button
}
$('hide').onclick = () => panel(false);
$('open').onclick = () => panel(true);
const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
$('full').onclick = full;
addEventListener('keydown', (e) => {
	if (e.metaKey || e.ctrlKey || e.altKey) return;
	const k = e.key.toLowerCase();
	const t = e.target instanceof Element ? e.target : body;
	if (t.matches('input[type=text], select') && k !== 'escape') return;
	if (body.classList.contains('deck') && !t.closest('#panel:not(.hide)')) {
		const step = { arrowright: 1, arrowdown: 1, pagedown: 1, ' ': 1, enter: 1, arrowleft: -1, arrowup: -1, pageup: -1, backspace: -1 }[k];
		if (step && !(t.closest('button, a, input, select, textarea') && [' ', 'enter'].includes(k))) {
			e.preventDefault();
			return go(slideNo + step);
		}
		if (k === 'home') return go(1);
	}
	if (k === 'h') panel($('panel').classList.contains('hide'));
	else if (k === 'escape') panel(false);
	else if (k === 'f') full();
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
place();
open(saved.camera);
