// Phone view: choose a language once, then a scrolling transcript in it, newest at the bottom.
import { loader } from '/loader.mjs';
import { channelFromPath, LANG_LABEL, phoneLine, RTL, subscribe } from '/viewer.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const channel = channelFromPath(location.pathname);
const prefs = JSON.parse(localStorage.getItem('lt.view') || '{}');
let lang = params.get('lang') || prefs.lang || 'vi';
// The language is asked once: a saved choice (or ?lang=) goes straight to the captions.
let chosen = !!(params.get('lang') || prefs.lang);
// A tablet on a stand (an iPad in the room) is read from further away: larger text by default, and a higher ceiling.
const tablet = matchMedia('(min-width: 700px)');
const maxSize = () => (tablet.matches ? 80 : 44);
let size = prefs.size || (tablet.matches ? 40 : 26);
let showEn = prefs.showEn ?? false;
let theme = prefs.theme === 'light' ? 'light' : 'dark';
const cues = new Map(); // id → cue
let interim = null;
let status = { live: false, hidden: false, pub: false };
const savePrefs = () => localStorage.setItem('lt.view', JSON.stringify({ lang, size, showEn, theme }));
const roomName = (channel || '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const SUB = { vi: 'Vietnamese', fa: 'Farsi', 'zh-Hant': 'Traditional Chinese', en: 'As spoken' };

function langs() {
	// The operator's offer when it has sent one (English is always there); before that, every language.
	if (!Array.isArray(status?.offer)) return ['vi', 'fa', 'zh-Hant', 'en'];
	const set = new Set(status.offer);
	set.add('en');
	return [...set].filter((l) => LANG_LABEL[l]);
}

// Interface text in the reader's language (captions themselves come from the room).
const MSG = {
	en: {
		waitingH: 'Waiting for the sermon', waiting: 'Keep this page open. Captions appear here as soon as the pastor starts speaking, and your screen will stay on.',
		listening: 'Listening…', paused: 'Captions are paused for a moment.', live: 'Live', wait: 'Waiting', pausedPill: 'Paused',
		latest: 'Back to live', text: 'Text and display', size: 'Text size', en: 'English under each line', en2: 'Smaller, in grey', screen: 'Screen', dark: 'Dark', light: 'Light', language: 'Language', done: 'Done',
		a2t: 'Coming back next week?', a2s: 'Add this page to your home screen', how: 'How',
		a2ios: 'Tap the Share button, then “Add to Home Screen”.', a2other: 'Open the browser menu (⋮), then “Add to Home screen”.',
	},
	vi: {
		waitingH: 'Đang chờ bài giảng', waiting: 'Hãy giữ trang này mở. Phụ đề sẽ hiện ở đây ngay khi mục sư bắt đầu giảng, và màn hình sẽ không tắt.',
		listening: 'Đang nghe…', paused: 'Phụ đề tạm dừng trong giây lát.', live: 'Trực tiếp', wait: 'Đang chờ', pausedPill: 'Tạm dừng',
		latest: 'Về trực tiếp', text: 'Chữ và màn hình', size: 'Cỡ chữ', en: 'Tiếng Anh dưới mỗi dòng', en2: 'Nhỏ hơn, màu xám', screen: 'Màn hình', dark: 'Tối', light: 'Sáng', language: 'Ngôn ngữ', done: 'Xong',
		a2t: 'Tuần sau quay lại?', a2s: 'Thêm trang này vào màn hình chính', how: 'Cách làm',
		a2ios: 'Nhấn nút Chia sẻ, rồi chọn “Thêm vào Màn hình chính”.', a2other: 'Mở menu trình duyệt (⋮), rồi chọn “Thêm vào màn hình chính”.',
	},
	fa: {
		waitingH: 'در انتظار موعظه', waiting: 'این صفحه را باز نگه دارید. به محض شروع سخنرانی، زیرنویس‌ها اینجا نمایش داده می‌شوند و صفحه روشن می‌ماند.',
		listening: 'در حال گوش دادن…', paused: 'زیرنویس لحظه‌ای متوقف است.', live: 'زنده', wait: 'در انتظار', pausedPill: 'متوقف',
		latest: 'بازگشت به زنده', text: 'متن و نمایش', size: 'اندازه متن', en: 'انگلیسی زیر هر خط', en2: 'کوچک‌تر، به رنگ خاکستری', screen: 'صفحه', dark: 'تیره', light: 'روشن', language: 'زبان', done: 'تمام',
		a2t: 'هفته بعد برمی‌گردید؟', a2s: 'این صفحه را به صفحه اصلی اضافه کنید', how: 'چگونه',
		a2ios: 'دکمه اشتراک‌گذاری را بزنید و «Add to Home Screen» را انتخاب کنید.', a2other: 'منوی مرورگر (⋮) را باز کنید و «Add to Home screen» را بزنید.',
	},
	'zh-Hant': {
		waitingH: '等候講道開始', waiting: '請保持此頁開啟。牧師一開始講道，字幕就會出現在這裡，螢幕也會保持亮著。',
		listening: '聆聽中…', paused: '字幕暫停片刻。', live: '直播中', wait: '等候中', pausedPill: '暫停',
		latest: '回到直播', text: '文字與顯示', size: '文字大小', en: '每行下方顯示英文', en2: '較小，灰色', screen: '螢幕', dark: '深色', light: '淺色', language: '語言', done: '完成',
		a2t: '下週還會回來嗎？', a2s: '將此頁加入主畫面', how: '如何',
		a2ios: '點選分享按鈕，再選「加入主畫面」。', a2other: '開啟瀏覽器選單（⋮），再選「加到主畫面」。',
	},
};
function msg(k) {
	return (MSG[lang] || MSG.en)[k];
}

/** The page's own words follow the reader's language. */
function applyChrome() {
	document.documentElement.lang = lang;
	document.documentElement.dir = RTL.has(lang) ? 'rtl' : 'ltr';
	document.documentElement.dataset.theme = theme;
	$('latest').textContent = msg('latest');
	$('sheet-title').textContent = msg('text');
	$('k-size').textContent = msg('size');
	$('k-en').textContent = msg('en');
	$('k-en2').textContent = msg('en2');
	$('k-screen').textContent = msg('screen');
	$('th-dark').textContent = msg('dark');
	$('th-light').textContent = msg('light');
	$('k-lang').textContent = msg('language');
	$('sheet-done').textContent = msg('done');
	$('a2hs-t').textContent = msg('a2t');
	$('a2hs-s').textContent = msg('a2s');
	$('a2hs-how').textContent = msg('how');
	$('th-dark').setAttribute('aria-checked', String(theme === 'dark'));
	$('th-light').setAttribute('aria-checked', String(theme === 'light'));
	$('size').max = maxSize();
	$('size').value = size;
	$('show-en').checked = showEn;
	document.querySelector('meta[name=theme-color]').content = theme === 'light' ? '#ffffff' : '#000000';
	$('pk-room').textContent = `${roomName} · live captions`;
	renderLangs();
}

function renderLangs() {
	const box = $('pk-list');
	box.replaceChildren(
		...langs().map((l) => {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'pk-lang';
			if (chosen && l === lang) b.setAttribute('aria-current', 'true');
			const n = document.createElement('span');
			n.lang = l;
			n.textContent = LANG_LABEL[l];
			const t = document.createElement('span');
			t.textContent = SUB[l];
			b.append(n, t);
			b.onclick = () => pick(l);
			return b;
		}),
	);
	$('lang-name').textContent = $('sheet-lang-name').textContent = LANG_LABEL[lang];
	$('lang-name').lang = $('sheet-lang-name').lang = lang;
}

function pick(l) {
	lang = l;
	chosen = true;
	savePrefs();
	sub?.setLang(lang);
	showPicker(false);
	applyChrome();
	statusText();
	render();
	window.scrollTo(0, document.body.scrollHeight);
}

function showPicker(on) {
	$('picker').hidden = !on;
	$('reader').hidden = on;
	if (on) window.scrollTo(0, 0);
}

function line(cue, cls) {
	const div = document.createElement('div');
	div.className = `cue ${cls}`;
	const main = document.createElement('p');
	main.lang = lang;
	main.dir = RTL.has(lang) ? 'rtl' : 'auto';
	// '…' when missing: not translated yet, or (two-way) Azure gave no English for a sentence in the other language.
	const t = phoneLine(cue, lang, showEn);
	main.textContent = t.main;
	div.append(main);
	if (t.under) {
		const en = document.createElement('p');
		en.className = 'en';
		en.lang = 'en';
		en.textContent = t.under;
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
	const waiting = !cues.size && !interim && !status.hidden && !status.live;
	$('a2hs').hidden = !(waiting && !standalone());
	if (status.hidden) feed.append(emptyState(msg('paused'), false));
	for (const c of cues.values()) feed.append(line(c, 'final'));
	if (interim && !status.hidden) feed.append(line(interim, 'interim'));
	if (!cues.size && !interim && !status.hidden) feed.append(waiting ? waitingState() : emptyState(msg('listening'), true));
	if (stick) window.scrollTo(0, document.body.scrollHeight);
	$('latest').hidden = nearBottom();
	renderLangs();
}

// Cheap incremental updates for the frequent events; render() rebuilds everything.
function placeholderGone() {
	for (const el of $('feed').querySelectorAll('.empty')) el.remove();
	$('a2hs').hidden = true;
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

/** Before the sermon: the moving mark, a heading, and what to expect, in the reader's language. */
function waitingState() {
	const div = document.createElement('div');
	div.className = 'empty waiting';
	const mark = spinner;
	spinner.play();
	const h = document.createElement('h1');
	h.textContent = msg('waitingH');
	const p = document.createElement('p');
	p.textContent = msg('waiting');
	div.append(mark, h, p);
	return div;
}

const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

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
	sub?.setLang(lang);
	savePrefs();
	applyChrome();
}

// ---- header, picker, display sheet
$('lang-btn').onclick = () => showPicker(true);
function sheet(on) {
	$('sheet').hidden = $('sheet-bg').hidden = !on;
	if (on) $('sheet-done').focus();
	else $('aa').focus({ preventScroll: true });
}
$('aa').onclick = () => sheet(true);
$('sheet-bg').onclick = $('sheet-done').onclick = () => sheet(false);
$('sheet-lang').onclick = () => (sheet(false), showPicker(true));
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('sheet').hidden && sheet(false));
const setSize = (n) => ((size = Math.max(16, Math.min(maxSize(), n))), ($('size').value = size), savePrefs(), render());
$('size').oninput = (e) => setSize(+e.target.value);
$('smaller').onclick = () => setSize(size - 2);
$('bigger').onclick = () => setSize(size + 2);
$('show-en').onchange = (e) => ((showEn = e.target.checked), savePrefs(), render());
for (const [id, t] of [['th-dark', 'dark'], ['th-light', 'light']]) {
	$(id).onclick = () => ((theme = t), savePrefs(), applyChrome());
}
$('a2hs-how').onclick = () => {
	const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
	$('a2hs-help').textContent = msg(ios ? 'a2ios' : 'a2other');
	$('a2hs-help').hidden = !$('a2hs-help').hidden;
};

// "Back to live": scrolling up stops the auto-scroll, and this brings it back.
$('latest').onclick = () => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
window.addEventListener('scroll', () => ($('latest').hidden = nearBottom() || !$('picker').hidden), { passive: true });

// Keep the phone awake while someone is reading.
let wakeLock = null;
async function keepAwake() {
	try {
		if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen');
	} catch {}
}
document.addEventListener('visibilitychange', keepAwake);
keepAwake();

applyChrome();
showPicker(!chosen);
if (!channel) {
	setStatus('bad link', 'bad');
} else {
	render(); // the loader, until the room's first snapshot arrives
	sub = subscribe(channel, {
		onConn: (s) => (s === 'open' ? statusText() : setStatus(s === 'connecting' ? '…' : '↻', 'warn')),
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
