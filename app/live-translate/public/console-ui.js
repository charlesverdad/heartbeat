// The console's chrome: the ⋯ menu, the console / Advanced views, the Zoom-class lens, the checklist and the plain-words
// status. It owns no settings logic: every control it touches is a real element that operator.js already handles.
import { clock, lagText, liveSentence, netState, readiness, soundState } from '/status.mjs';
import { DESTS, normalizeDest } from '/setup.mjs';

const LANG_NAMES = { vi: 'Tiếng Việt', fa: 'فارسی', 'zh-Hant': '繁體中文' };
const SIZE_NAMES = { 40: 'small', 54: 'medium', 68: 'large', 84: 'huge' };
const PEAK_WINDOW_MS = 60000;
const SOUND_LOST_MS = 20000;

/** '#zoom…' opens the Zoom-class lens of the console; anything else is the Sunday service. */
export const getMode = () => (/^#zoom/.test(location.hash) ? 'zoom' : 'sunday');

export const READY = {
	sunday: { title: 'Sunday service', headline: 'Ready when you are', state: 'Check the three things below, then press Start when the sermon begins. Starting early is fine: nothing is translated until someone is reading.' },
	zoom: { title: 'Zoom class', headline: 'Captions for your Zoom class', state: "Three steps, about two minutes. Your students don't install or turn on anything: they see your camera with the translation written on it." },
};

/** ctx: { $, settings, save, state(): {running, paused}, elapsedMs(), getSetup(), loadUsage() }. */
export function initConsoleUi(ctx) {
	const { $, settings, save } = ctx;
	const mode = getMode();
	const peaks = []; // [time, dB] over the last minute
	let soundOk = null;
	let lastSoundAt = 0;
	let heardThisRun = false;
	let lastChipAt = 0;
	let pill = { text: 'Not live', cls: '' };
	let issue = null; // { kind, since, back }
	let lastLag = null;

	document.body.dataset.mode = mode;
	$('today-date').textContent = new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
	$('app-title').textContent = READY[mode].title;

	// ---- text that differs by mode
	for (const el of document.querySelectorAll('[data-t-sunday]')) el.textContent = el.dataset[mode === 'zoom' ? 'tZoom' : 'tSunday'] ?? el.dataset.tSunday;
	for (const el of document.querySelectorAll('.num')) el.textContent = el.dataset[mode === 'zoom' ? 'nZoom' : 'nSunday'] ?? '';
	if (mode === 'zoom') {
		$('col-main').append($('sec-zoom')); // step 3 sits with the steps
		$('room-pick').hidden = true;
		$('setup-open').hidden = true; // the guided setup belongs to the Sunday console
		$('headline').textContent = READY.zoom.headline;
		$('state').textContent = READY.zoom.state;
	}

	// ---- menu
	const menu = $('menu');
	const setMenu = (open) => {
		menu.hidden = !open;
		$('menu-btn').setAttribute('aria-expanded', String(open));
		if (open) menu.querySelector('button, a')?.focus();
	};
	$('menu-btn').onclick = (e) => (e.stopPropagation(), setMenu(menu.hidden));
	menu.addEventListener('click', (e) => e.target.closest('button, a') && setMenu(false));
	document.addEventListener('click', (e) => !menu.hidden && !menu.contains(e.target) && setMenu(false));
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && !menu.hidden) (setMenu(false), $('menu-btn').focus());
	});

	// ---- views: console / Advanced
	const base = () => (mode === 'zoom' ? '#zoom' : '');
	const advHash = (section) => (mode === 'zoom' ? '#zoom-advanced' : '#advanced') + (section ? `-${section}` : '');
	function go(hash) {
		history.pushState(null, '', `${location.pathname}${location.search}${hash}`);
		route();
	}
	function route() {
		const h = location.hash;
		if (getMode() !== mode) return location.reload(); // Sunday and Zoom keep separate settings
		const adv = /advanced/.test(h);
		$('view-console').hidden = adv;
		$('view-adv').hidden = !adv;
		document.body.dataset.view = adv ? 'advanced' : 'console';
		if (adv) {
			const sec = h.match(/advanced-(\w+)/)?.[1];
			for (const a of document.querySelectorAll('#adv-nav a')) a.toggleAttribute('aria-current', a.dataset.adv === (sec || 'look'));
			if (sec) $(`adv-${sec}`)?.scrollIntoView({ block: 'start' });
			else window.scrollTo(0, 0);
			if (sec === 'usage') ctx.loadUsage();
		} else window.scrollTo(0, 0);
	}
	$('menu-adv').onclick = () => go(advHash());
	$('menu-usage').onclick = () => go(advHash('usage'));
	$('adv-back').onclick = () => go(base() || location.pathname + location.search);
	document.addEventListener('click', (e) => {
		const a = e.target.closest('[data-adv]');
		if (a) (e.preventDefault(), go(advHash(a.dataset.adv)));
		const g = e.target.closest('[data-goto]');
		if (g) (e.preventDefault(), $(g.dataset.goto)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
	});
	addEventListener('popstate', route);
	addEventListener('hashchange', route);

	// ---- segmented controls over the real selects
	const segs = [...document.querySelectorAll('select[data-seg]')];
	for (const sel of segs) {
		const box = document.createElement('div');
		box.className = 'seg';
		box.setAttribute('role', 'radiogroup');
		box.setAttribute('aria-label', sel.closest('.row')?.querySelector('b')?.textContent || '');
		for (const o of sel.options) {
			const b = document.createElement('button');
			b.type = 'button';
			b.setAttribute('role', 'radio');
			b.dataset.value = o.value;
			b.textContent = o.textContent;
			b.onclick = () => {
				sel.value = o.value;
				sel.dispatchEvent(new Event('change'));
				syncSegs();
			};
			box.append(b);
		}
		sel.hidden = true;
		sel.after(box);
	}
	function syncSegs() {
		for (const sel of segs) for (const b of sel.nextElementSibling.children) b.setAttribute('aria-checked', String(b.dataset.value === sel.value));
	}

	// ---- where captions show: switches over the setup's destinations
	const dests = () => normalizeDest(settings.setup?.dest) || DESTS;
	function syncDests() {
		const d = dests();
		for (const sw of document.querySelectorAll('input[data-dest]')) sw.checked = d.includes(sw.dataset.dest);
	}
	for (const sw of document.querySelectorAll('input[data-dest]')) {
		sw.onchange = () => {
			const k = sw.dataset.dest;
			const next = normalizeDest(sw.checked ? [...dests(), k] : dests().filter((x) => x !== k));
			if (!next) {
				sw.checked = true; // somewhere has to get the captions
				return;
			}
			settings.setup = { ...settings.setup, v: 1, dest: next };
			save();
			ctx.getSetup()?.apply();
			refresh();
		};
	}

	// ---- English too (Zoom class): the same setting as "English underneath"
	$('zoom-en').onchange = (e) => {
		$('o-en').checked = e.target.checked;
		$('o-en').dispatchEvent(new Event('change'));
	};

	// ---- a name that keeps coming out wrong
	$('fix-form').onsubmit = (e) => {
		e.preventDefault();
		const name = $('fix').value.trim().slice(0, 60);
		if (!name) return;
		const have = settings.extra.split('\n').map((s) => s.trim());
		if (!have.includes(name)) {
			$('extra').value = settings.extra = `${settings.extra.trim()}${settings.extra.trim() ? '\n' : ''}${name}`.slice(0, 3000);
			save();
		}
		$('fix').value = '';
		$('fix').placeholder = `Added "${name}". The next sentences use it.`;
	};

	// ---- phones QR as a picture file
	$('qr-download').onclick = () => {
		const svg = $('qr').innerHTML;
		if (!svg) return;
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
		a.download = `heartbeat-captions-${settings.room}-qr.svg`;
		a.click();
	};

	// ---- reset
	$('reset-all').onclick = () => {
		if (ctx.state().running) return alert('Stop the captions first.');
		if (!confirm('Put every setting on this computer back to its default?')) return;
		localStorage.removeItem(ctx.storageKey);
		location.reload();
	};

	// ---- the pill: "Live · 24:18"
	function drawPill() {
		const el = $('livepill');
		el.textContent = pill.text === 'Live' && ctx.state().running ? `Live · ${clock(ctx.elapsedMs())}` : pill.text;
		el.className = `pill ${pill.cls}`;
	}
	setInterval(drawPill, 1000);

	// ---- the sound: chip, checklist tick, "how it's going", and the "sound dropped" alert
	function onLevel(db) {
		const now = performance.now();
		peaks.push([now, db]);
		while (peaks.length && now - peaks[0][0] > PEAK_WINDOW_MS) peaks.shift();
		if (db > -50) {
			lastSoundAt = now;
			heardThisRun = true;
			if (issue?.kind === 'sound' && !issue.back) resolve('sound');
		}
		if (now - lastChipAt < 400) return;
		lastChipAt = now;
		const peak = peaks.reduce((m, [, d]) => Math.max(m, d), -Infinity);
		const s = soundState(peaks.length ? peak : null);
		soundOk = s.ok;
		$('sound-chip').textContent = s.text;
		$('sound-chip').dataset.state = s.key;
		$('hw-sound').textContent = s.key === 'good' ? 'Good level from the input' : s.key === 'loud' ? 'Too loud: turn the desk send down a little' : s.key === 'quiet' ? 'Nothing coming in' : 'Checking…';
		$('chk-sound').classList.toggle('ok', s.ok);
		const st = ctx.state();
		if (st.running && !st.paused && heardThisRun && now - lastSoundAt > SOUND_LOST_MS && !issue) raise('sound', 'No sound coming in', `Nothing has reached the input for ${Math.round((now - lastSoundAt) / 1000)} seconds. Check the pulpit mic is on and the aux send on the desk is up.`);
		refreshReady();
	}
	function raise(kind, title, text) {
		issue = { kind, since: performance.now(), back: false };
		$('att-title').textContent = title;
		$('att-text').textContent = text;
		$('attention').hidden = false;
	}
	function resolve(kind) {
		if (!issue || issue.kind !== kind) return;
		const secs = Math.max(1, Math.round((performance.now() - issue.since) / 1000));
		issue.back = true;
		$('att-title').textContent = kind === 'sound' ? `The sound dropped for ${secs} seconds` : `The connection dropped for ${secs} seconds`;
		$('att-text').textContent = "It's back now. If it happens again, check the pulpit mic is on and the aux send on the desk is up.";
	}
	$('att-dismiss').onclick = () => ((issue = null), ($('attention').hidden = true));

	function onNet(connText) {
		const n = netState(connText);
		$('hw-net').textContent = n.text;
		$('hw-net-chip').textContent = n.chip;
		$('hw-net-chip').dataset.state = n.bad ? 'bad' : 'ok';
		if (ctx.state().running) {
			if (n.bad && !issue) raise('net', 'The connection dropped', 'Captions are not reaching the screens right now. This page keeps trying by itself.');
			else if (!n.bad) resolve('net');
		}
	}

	function onLag(sec) {
		lastLag = sec;
		const l = lagText(sec);
		$('hw-delay').textContent = l.text;
		$('hw-delay-chip').textContent = l.chip;
		$('hw-delay-chip').dataset.state = l.chip === 'Normal' ? 'ok' : l.chip ? 'warn' : '';
	}

	// ---- everything that depends on the settings
	function refreshReady() {
		const r = readiness({ sound: soundOk, dests: dests().length, langs: settings.targets.length });
		$('ready-note').textContent = ctx.state().running ? '' : r.text;
		$('ready-note').dataset.ok = String(r.ok);
	}
	function refresh() {
		syncSegs();
		syncDests();
		const d = dests();
		$('chk-where').classList.toggle('ok', d.length > 0);
		$('where-chip').textContent = `${d.length} place${d.length === 1 ? '' : 's'} ready`;
		$('chk-langs').classList.toggle('ok', settings.targets.length > 0);
		$('zoom-en').checked = settings.overlay.en;
		$('idle-min-note').textContent = String(settings.idlemin);
		const o = settings.overlay;
		$('look-summary').textContent = `${o.lines} line${o.lines === '1' ? '' : 's'} · ${SIZE_NAMES[o.size] || 'custom'} text · ${LANG_NAMES[settings.targets[0]] || ''}${o.en ? ' + English' : ' only'}`;
		// Two-way: a line spoken in the caption language shows in English instead (the overlay reads it from each line).
		if (settings.twoWay && settings.targets[0]) $('look-summary').textContent += ` · two languages spoken: ${LANG_NAMES[settings.targets[0]]} lines show in English${o.en ? ', what was said underneath' : ''}`;
		refreshReady();
	}

	/** The running state changes the whole page: the checklist gives way to the live view. */
	function setLive(on, { paused = false, places = [] } = {}) {
		document.body.classList.toggle('is-live', on);
		if (on) {
			const names = settings.targets.map((t) => LANG_NAMES[t]).filter(Boolean);
			$('state').textContent = paused ? 'Nobody is reading yet (no phone or projector open), so translation is paused and costs nothing. It starts again by itself when one opens.' : liveSentence(places, names);
		} else {
			heardThisRun = false;
			issue = null;
			$('attention').hidden = true;
			$('headline').textContent = READY[mode].headline;
		}
		refreshReady();
	}
	/** Where the captions are showing, in words, for the live sentence. */
	function places() {
		const d = dests();
		const out = [];
		if (d.includes('projector')) out.push('on the projector');
		if (d.includes('phones')) out.push('on phones');
		if (d.includes('livestream')) out.push('on the livestream');
		if (d.includes('zoom')) out.push('in Zoom');
		return out;
	}

	$('cam-link').addEventListener('click', () => $('chk-cam').classList.add('ok'));
	route();
	refresh();
	return {
		mode,
		refresh,
		setLive,
		places,
		onLevel,
		onNet,
		onLag,
		setPill(text, cls) {
			pill = { text, cls };
			drawPill();
		},
		get lag() {
			return lastLag;
		},
		go,
		route,
	};
}
