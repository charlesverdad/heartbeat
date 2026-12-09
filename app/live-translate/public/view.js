// Phone view: a scrolling transcript in the chosen language, newest at the bottom.
import { loader } from '/loader.mjs';
import { channelFromPath, LANG_LABEL, RTL, subscribe, textFor } from '/viewer.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const channel = channelFromPath(location.pathname);
const prefs = JSON.parse(localStorage.getItem('lt.view') || '{}');
let lang = params.get('lang') || prefs.lang || 'vi';
let size = prefs.size || 22;
let showEn = prefs.showEn ?? false;
const cues = new Map(); // id → cue
let interim = null;
let status = { live: false, hidden: false, pub: false };
const savePrefs = () => localStorage.setItem('lt.view', JSON.stringify({ lang, size, showEn }));

function langs() {
	// The operator's offer when it has sent one; before that, whatever the captions so far contain.
	const set = new Set(['en', lang]);
	if (Array.isArray(status?.offer)) status.offer.forEach((l) => set.add(l));
	else ['vi', ...[...cues.values()].flatMap((c) => Object.keys(c.tr || {}))].forEach((l) => set.add(l));
	return [...set].filter((l) => LANG_LABEL[l]);
}

function renderLangs() {
	const sel = $('lang');
	const want = langs();
	if ([...sel.options].map((o) => o.value).join() === want.join()) return;
	sel.innerHTML = '';
	for (const l of want) {
		const o = document.createElement('option');
		o.value = l;
		o.textContent = LANG_LABEL[l];
		sel.append(o);
	}
	sel.value = lang;
}

function line(cue, cls) {
	const div = document.createElement('div');
	div.className = `cue ${cls}`;
	const main = document.createElement('p');
	main.lang = lang;
	main.dir = RTL.has(lang) ? 'rtl' : 'auto';
	main.textContent = textFor(cue, lang) || (lang !== 'en' ? '…' : '');
	div.append(main);
	if (showEn && lang !== 'en' && cue.en) {
		const en = document.createElement('p');
		en.className = 'en';
		en.lang = 'en';
		en.textContent = cue.en;
		div.append(en);
	}
	return div;
}

function nearBottom() {
	return window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
}

function render() {
	const stick = nearBottom();
	const feed = $('feed');
	feed.style.fontSize = `${size}px`;
	feed.innerHTML = '';
	if (status.hidden) feed.append(emptyState(msg('paused'), false));
	for (const c of cues.values()) feed.append(line(c, 'final'));
	if (interim && !status.hidden) feed.append(line(interim, 'interim'));
	if (!cues.size && !interim && !status.hidden) feed.append(emptyState(msg(status.live ? 'listening' : 'waiting'), true));
	if (stick) window.scrollTo(0, document.body.scrollHeight);
	$('latest').hidden = nearBottom();
	renderLangs();
}

// Cheap incremental updates for the frequent events; render() rebuilds everything.
function placeholderGone() {
	for (const el of $('feed').querySelectorAll('.empty')) el.remove();
}

function updateInterim() {
	if (status.hidden) return;
	const stick = nearBottom();
	placeholderGone();
	$('feed').querySelector('.cue.interim')?.remove();
	if (interim) $('feed').append(line(interim, 'interim'));
	if (stick) window.scrollTo(0, document.body.scrollHeight);
}

function appendFinal(cue) {
	if (status.hidden) return;
	const stick = nearBottom();
	placeholderGone();
	const feed = $('feed');
	feed.querySelector('.cue.interim')?.remove();
	feed.append(line(cue, 'final'));
	if (interim) feed.append(line(interim, 'interim'));
	if (stick) window.scrollTo(0, document.body.scrollHeight);
	$('latest').hidden = nearBottom();
	renderLangs();
}

// Interface text in the reader's language (captions themselves come from the room).
const MSG = {
	en: { waiting: 'Captions will appear here when the sermon starts.', listening: 'Listening…', paused: 'Captions are paused for a moment.', live: 'live', wait: 'waiting', pausedPill: 'paused' },
	vi: { waiting: 'Phụ đề sẽ hiện ở đây khi bài giảng bắt đầu.', listening: 'Đang nghe…', paused: 'Phụ đề tạm dừng trong giây lát.', live: 'trực tiếp', wait: 'đang chờ', pausedPill: 'tạm dừng' },
};
function msg(k) {
	return (MSG[lang] || MSG.en)[k];
}

// One loader for the page, so a re-render moves it rather than restarting it.
const spinner = loader();

function emptyState(text, moving) {
	const div = document.createElement('div');
	div.className = 'empty';
	let mark = spinner;
	if (moving) spinner.play();
	else {
		mark = document.createElement('img');
		mark.src = '/brand/heartbeat-mark-white.svg';
		mark.alt = '';
	}
	const p = document.createElement('p');
	p.textContent = text;
	div.append(mark, p);
	return div;
}

function setStatus(text, cls) {
	$('status').textContent = text;
	$('status').className = `pill ${cls || ''}`;
}

function statusText() {
	if (status.hidden) return setStatus(msg('pausedPill'), 'warn');
	if (status.live && status.pub) return setStatus(msg('live'), 'ok');
	return setStatus(msg('wait'));
}

let sub = null;
// A language the operator doesn't offer (an old saved choice, a link) would never be translated: switch to one it does.
function fitOffer() {
	const offer = Array.isArray(status?.offer) ? status.offer : null;
	if (!offer?.length || lang === 'en' || offer.includes(lang)) return;
	lang = offer[0];
	document.documentElement.lang = lang;
	sub?.setLang(lang);
	savePrefs();
}
$('lang').onchange = (e) => {
	lang = e.target.value;
	document.documentElement.lang = lang;
	sub?.setLang(lang);
	savePrefs();
	statusText();
	render();
};
$('smaller').onclick = () => ((size = Math.max(14, size - 2)), savePrefs(), render());
$('bigger').onclick = () => ((size = Math.min(44, size + 2)), savePrefs(), render());
$('show-en').checked = showEn;
$('show-en').onchange = (e) => ((showEn = e.target.checked), savePrefs(), render());
$('latest').onclick = () => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
window.addEventListener('scroll', () => ($('latest').hidden = nearBottom()), { passive: true });

// Keep the phone awake while someone is reading.
let wakeLock = null;
async function keepAwake() {
	try {
		if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen');
	} catch {}
}
document.addEventListener('visibilitychange', keepAwake);
keepAwake();

if (!channel) {
	setStatus('bad link', 'bad');
} else {
	render(); // the loader, until the room's first snapshot arrives
	sub = subscribe(channel, {
		onConn: (s) => (s === 'open' ? statusText() : setStatus(s === 'connecting' ? 'connecting…' : 'reconnecting…', 'warn')),
		onSnapshot: (m) => {
			cues.clear();
			for (const c of m.cues) cues.set(c.id, c);
			interim = m.interim?.en ? m.interim : null;
			status = m.status;
			fitOffer();
			statusText();
			render();
		},
		onInterim: (m) => {
			interim = m.en ? m : null; // an empty one clears the live line (e.g. a line the AI left out)
			updateInterim();
		},
		onFinal: (m) => {
			cues.set(m.id, m);
			interim = null; // a final replaces whatever was live; the next interim follows at once
			if (cues.size > 300) {
				cues.delete(cues.keys().next().value);
				render();
				return;
			}
			appendFinal(m);
		},
		onStatus: (m) => {
			status = m;
			fitOffer();
			if (m.hidden || !m.live) interim = null;
			statusText();
			render();
		},
		onClear: () => (cues.clear(), (interim = null), render()),
	}, { lang });
}
document.documentElement.lang = lang;
