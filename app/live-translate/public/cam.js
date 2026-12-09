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
$('mirror').checked = !!saved.mirror;
$('video').classList.toggle('mirror', !!saved.mirror);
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
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());

// The controls hide after a few seconds so they are not in the shared picture.
let idle;
const wake = () => {
	$('bar').classList.remove('hidden');
	clearTimeout(idle);
	idle = setTimeout(() => $('bar').classList.add('hidden'), 4000);
};
for (const ev of ['mousemove', 'keydown', 'touchstart']) addEventListener(ev, wake);
wake();
open(saved.camera);
