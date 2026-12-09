// Camera with captions: a webcam picture with the room's live captions (the FreeShow overlay) drawn on top, for
// sharing as a window in Zoom (or any video call) so viewers see captions burned into the picture.
// /cam/<room>?<overlay options>  Options pass to the overlay (lang, lines, size, bg, en…); defaults suit video.
const $ = (id) => document.getElementById(id);
const room = location.pathname.split('/').filter(Boolean)[1];
const q = new URLSearchParams(location.search);
for (const [k, v] of Object.entries({ lines: '2', size: '46', bg: '1', hold: '10' })) if (!q.has(k)) q.set(k, v);
$('captions').src = `/o/${encodeURIComponent(room)}?${q}`;

const saved = JSON.parse(localStorage.getItem('lt.cam') || '{}');
const save = () => localStorage.setItem('lt.cam', JSON.stringify(saved));
saved.mirror ??= true; // a selfie view looks natural to the speaker; text behind them reads backwards, so it can be unticked
saved.corner ??= true;
$('mirror').checked = saved.mirror;
$('video').classList.toggle('mirror', saved.mirror);
$('corner').checked = saved.corner;
document.body.classList.toggle('nocam', !saved.corner);
$('corner').onchange = (e) => {
	saved.corner = e.target.checked;
	document.body.classList.toggle('nocam', !saved.corner);
	save();
};
$('mirror').onchange = (e) => {
	saved.mirror = e.target.checked;
	$('video').classList.toggle('mirror', saved.mirror);
	save();
};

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
// Slides: a Google Slides deck in a frame, or a captured window (PowerPoint, Keynote, a PDF…), shown above the captions.
// Only a deck's own address is framed: anything else is treated as "share a window".
export function slidesEmbed(text) {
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
let slides = null;
function stopSlides() {
	slides?.getTracks().forEach((t) => t.stop());
	slides = null;
	$('screen').srcObject = null;
	$('deck').removeAttribute('src');
	document.body.classList.remove('slides', 'share', 'deck');
	$('slides').textContent = 'Show slides';
}
$('slides').onclick = async () => {
	if (document.body.classList.contains('slides')) return stopSlides();
	saved.deck = $('deckurl').value.trim();
	save();
	const embed = slidesEmbed(saved.deck);
	if (saved.deck && !embed) {
		$('deckurl').setCustomValidity('That is not a Google Slides link. Leave it empty to share a window instead.');
		$('deckurl').reportValidity();
		return;
	}
	$('deckurl').setCustomValidity('');
	if (embed) {
		$('deck').src = embed;
		document.body.classList.add('slides', 'deck');
	} else {
		try {
			slides = await navigator.mediaDevices.getDisplayMedia({
				video: { frameRate: { ideal: 15 } },
				audio: false,
				selfBrowserSurface: 'exclude', // sharing this page inside itself makes an endless mirror
				surfaceSwitching: 'include',
			});
		} catch {
			return; // cancelled
		}
		slides.getVideoTracks()[0].addEventListener('ended', stopSlides);
		$('screen').srcObject = slides;
		document.body.classList.add('slides', 'share');
	}
	$('slides').textContent = 'Stop slides';
	place();
};
$('deckurl').oninput = () => $('deckurl').setCustomValidity('');

// The small camera: drag to move, drag the corner grip to resize. Kept as fractions of the window.
const cam = $('video');
function place() {
	const p = saved.pip;
	if (p) {
		const w = Math.min(Math.max(p.w, 0.08), 0.6);
		const h = (w * innerWidth * 9) / 16 / innerHeight;
		const x = Math.min(Math.max(p.x, 0), 1 - w);
		const y = Math.min(Math.max(p.y, 0), Math.max(0, 1 - h));
		Object.assign(saved.pip, { w, x, y });
		document.body.style.setProperty('--x', `${x * 100}vw`);
		document.body.style.setProperty('--y', `${y * 100}vh`);
		document.body.style.setProperty('--w', `${w * 100}vw`);
	}
	if (!document.body.classList.contains('slides')) return;
	const r = cam.getBoundingClientRect();
	Object.assign($('grip').style, { left: `${r.right - 24}px`, top: `${r.bottom - 24}px` });
}
function drag(e, resize) {
	if (!document.body.classList.contains('slides')) return;
	e.preventDefault();
	const r = cam.getBoundingClientRect();
	const start = { x: e.clientX, y: e.clientY };
	document.body.classList.add('dragging');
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
		document.body.classList.remove('dragging');
		save();
	};
	addEventListener('pointermove', move);
	addEventListener('pointerup', up);
}
cam.addEventListener('pointerdown', (e) => drag(e, false));
$('grip').addEventListener('pointerdown', (e) => drag(e, true));
addEventListener('resize', place);
place();

$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());

// The controls hide after a few seconds so they are not in the shared picture.
let idle;
const wake = () => {
	$('bar').classList.remove('hidden');
	clearTimeout(idle);
	$('grip').classList.remove('hidden');
	idle = setTimeout(() => {
		$('bar').classList.add('hidden');
		$('grip').classList.add('hidden');
	}, 4000);
};
for (const ev of ['mousemove', 'keydown', 'touchstart']) addEventListener(ev, wake);
wake();
open(saved.camera);
