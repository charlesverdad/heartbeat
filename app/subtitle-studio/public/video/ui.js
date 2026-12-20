// Tiny DOM helpers and shared pieces. No framework, no innerHTML with data.
import { api, say } from './api.js';
import { loader } from './loader.js';

/**
 * The Relay loader beside a stage heading: on while the church computer works on the job or the job
 * waits for one; off when it waits for a person, has failed, or is done. (Reduced motion: loader.js
 * crossfades in place.) Returns { el, update(job) }.
 */
const MACHINE_STATES = ['queued', 'fetching', 'transcribing', 'resolving', 'translating', 'building', 'rendering', 'delivering', 'publishing'];

export function machineLoader() {
	const el = loader();
	return {
		el,
		update(job) {
			const on = MACHINE_STATES.includes(job.state) && job.waiting_on !== 'person';
			el.hidden = !on;
			if (on) el.play();
		},
	};
}

export function h(tag, props, ...kids) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props || {})) {
		if (v == null || v === false) continue;
		if (k === 'class') el.className = v;
		else if (k === 'style') Object.assign(el.style, v);
		else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
		else if (k === 'text') el.textContent = v;
		else if (v === true) el.setAttribute(k, '');
		else el.setAttribute(k, v);
	}
	for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
	return el;
}

export function fmt(t) {
	t = Math.max(0, Math.round(t || 0));
	const hh = Math.floor(t / 3600);
	const mm = Math.floor((t % 3600) / 60);
	const ss = t % 60;
	return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

export function fmtLong(t) {
	t = Math.round(t || 0);
	const hh = Math.floor(t / 3600);
	const mm = Math.floor((t % 3600) / 60);
	const ss = t % 60;
	return hh ? `${hh} h ${mm} min` : `${mm} min ${ss} s`;
}

/** "41:52", "1:21:30" or plain seconds -> seconds, or null. */
export function parseTime(s) {
	s = String(s).trim();
	if (!s) return null;
	if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
	const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
	if (!m) return null;
	return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export function fmtSize(b) {
	if (!b) return '';
	return b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
}

export function fmtDate(iso) {
	if (!iso) return '';
	const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + 'T12:00:00' : iso);
	return isNaN(d) ? '' : d.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
}

export const clock = (ms) => new Date(ms).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });

const SVG = 'http://www.w3.org/2000/svg';
export function icon(kind, size = 14) {
	const s = document.createElementNS(SVG, 'svg');
	s.setAttribute('viewBox', '0 0 24 24');
	s.setAttribute('width', size);
	s.setAttribute('height', size);
	s.setAttribute('aria-hidden', 'true');
	const p = document.createElementNS(SVG, 'path');
	if (kind === 'play') (p.setAttribute('d', 'M7 4.5v15l12.5-7.5z'), p.setAttribute('fill', 'currentColor'));
	else if (kind === 'pause') (p.setAttribute('d', 'M6 4h4v16H6zM14 4h4v16h-4z'), p.setAttribute('fill', 'currentColor'));
	else {
		p.setAttribute('d', kind === 'back' ? 'M19 12H5M11 6l-6 6 6 6' : 'M5 12h14M13 6l6 6-6 6');
		p.setAttribute('fill', 'none');
		p.setAttribute('stroke', 'currentColor');
		p.setAttribute('stroke-width', '2');
		p.setAttribute('stroke-linecap', 'round');
		p.setAttribute('stroke-linejoin', 'round');
	}
	s.append(p);
	return s;
}

let toastTimer;
export function toast(text, problem = false) {
	document.querySelector('.toast')?.remove();
	const t = h('div', { class: 'toast' + (problem ? ' problem' : ''), role: problem ? 'alert' : 'status', text });
	document.body.append(t);
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => t.remove(), problem ? 8000 : 3500);
}

/** Plain words for each job state. */
export const STATE_WORDS = {
	queued: 'Waiting for the church computer',
	uploading: 'Uploading',
	fetching: 'Getting the video',
	transcribing: 'Writing out the English',
	resolving: 'Looking for words we may have heard wrongly',
	english: 'Waiting for you: check the English',
	style: 'Waiting for you: languages and style',
	translating: 'Translating',
	building: 'Checking the subtitles',
	check: 'Waiting for you: check and send',
	rendering: 'Making the video',
	delivering: 'Sending it',
	publishing: 'Publishing the tracks',
	done: 'Done',
	failed: 'Stopped',
};

/** The words for a job's state, with a paused one told apart from a stopped one. */
export const stateWords = (job) => (job.state === 'failed' && job.data?.paused ? 'Paused' : STATE_WORDS[job.state] || job.state);

export function progressBar(p) {
	const bar = h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('span'));
	setProgress(bar, p);
	return bar;
}
export function setProgress(bar, p) {
	const known = typeof p === 'number';
	bar.classList.toggle('busy', !known);
	const inner = bar.firstChild;
	if (known) {
		bar.setAttribute('aria-valuenow', Math.round(p * 100));
		inner.style.width = `${Math.max(2, Math.round(p * 100))}%`;
		inner.style.marginLeft = '0';
	} else {
		bar.removeAttribute('aria-valuenow');
		inner.style.width = '';
	}
}

const timeOf = (ms) => new Date(ms).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', second: '2-digit' });

function ago(s) {
	s = Math.max(0, Math.round(s));
	if (s < 60) return `${s} s`;
	if (s < 3600) return `${Math.floor(s / 60)} min`;
	return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

const QUIET_S = 120; // a computer not heard from for this long may be asleep

const WAITING_WORDS = {
	computer: 'Waiting for the church computer',
	person: 'Waiting for you',
};

/** A clock time on the server's clock, shown in this browser's time zone ("3:42 pm"). */
const clockAt = (ms, skew = 0) => new Date(ms - skew).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** Why a machine stage is waiting, in plain words (wait: the Worker's waitReason). Exported for tests. */
export function waitWords(wait, skew = 0) {
	if (!wait) return WAITING_WORDS.computer;
	if (wait.reason === 'home') return `Waiting for ${wait.home}`;
	if (wait.reason === 'home_quiet') {
		const what = wait.revoked ? `The computer that downloaded the video (${wait.home}) has been removed` : `The computer that downloaded the video (${wait.home}) has gone quiet`;
		if (!wait.others) return `Waiting for the church computer. ${what}, and no other church computer is on right now.`;
		const soon = wait.takeover_at - (Date.now() + skew) < 30_000;
		return `Waiting for the church computer. ${what}; another one will take over ${soon ? 'now' : `by ${clockAt(wait.takeover_at, skew)}`}.`;
	}
	if (wait.reason === 'none') return '';
	return 'Waiting for the church computer';
}

/**
 * The whole job's progress, 0..1: the Worker's `overall` (stage shares in src/progress.mjs). An older Worker
 * sends none: then the stage's own progress, or null for the moving bar.
 */
export function wholeJob(job) {
	if (typeof job.overall === 'number') return job.overall;
	return typeof job.progress === 'number' ? job.progress : null;
}

/**
 * What the church computer is doing: the live line and percentage under the bar, when the computer
 * was last heard from, and an expandable list of its recent steps (newest first). The list sits
 * outside the panel's aria-live region so a screen reader isn't read every line.
 * ctx carries activity, seenAt (ms, server clock) and skew (server now minus this browser's now).
 */
export function workLog(ctx) {
	const live = h('p', { class: 'live' });
	const heard = h('p', { class: 'hint heard' });
	const list = h('ol', { class: 'worklog' });
	const empty = h('p', { class: 'hint', text: 'Nothing yet.' });
	const key = 'hb-worklog-open';
	const det = h('details', { class: 'worklogbox' }, h('summary', {}, 'Details'), empty, list);
	det.open = localStorage.getItem(key) !== '0';
	det.addEventListener('toggle', () => localStorage.setItem(key, det.open ? '1' : '0'));
	let drawn = '';

	function update() {
		const job = ctx.job;
		const working = !!job.runner && !job.waiting_on && job.state !== 'failed';
		const whole = wholeJob(job);
		const pct = job.state !== 'failed' && whole != null ? `${Math.round(whole * 100)}% done` : '';
		const now = working ? job.data?.now || '' : job.waiting_on === 'computer' ? waitWords(ctx.wait, ctx.skew) : WAITING_WORDS[job.waiting_on] || '';
		// The bar's gentle wave runs only while the computer is actually at it (style.css .bar.active).
		live.parentElement?.querySelector('.bar')?.classList.toggle('active', working);
		live.replaceChildren(...(pct ? [h('b', { text: pct })] : []), ...(pct && now ? [' · '] : []), now);
		live.hidden = !pct && !now;
		if (ctx.seenAt && (working || job.waiting_for_runner)) {
			const s = (Date.now() + (ctx.skew || 0) - ctx.seenAt) / 1000;
			heard.textContent = s > QUIET_S ? `No word from the church computer for ${ago(s)}. Is it on?` : '';
			heard.classList.toggle('quiet', s > QUIET_S);
			heard.hidden = !heard.textContent;
		} else heard.hidden = true;
		const items = ctx.activity || [];
		const sig = items.length ? `${items.length}:${items.at(-1).at}:${items.at(-1).text}` : '';
		if (sig !== drawn) {
			drawn = sig;
			empty.hidden = items.length > 0;
			list.replaceChildren(...items.slice().reverse().map((a) => h('li', {}, h('time', { datetime: new Date(a.at).toISOString(), text: timeOf(a.at) }), h('span', { text: a.text }))));
		}
	}
	return { live, heard, box: det, update };
}

/** Stages that need the church computer's disk (it takes none of them while it is nearly full). */
const HEAVY_STATES = ['fetching', 'transcribing', 'resolving', 'building', 'rendering'];

/** "The church computer is off" (or low on disk) banner for a job that's waiting on it. */
export function runnerNote(job, online, lowDisk = false) {
	if (!job.waiting_for_runner) return null;
	if (online && lowDisk && HEAVY_STATES.includes(job.state)) {
		return h('div', { class: 'note problem', role: 'status' }, h('div', { class: 'grow' }, h('b', { text: 'The church computer is almost full.' }), h('span', { text: 'Free up some space on it and this carries on.' })));
	}
	if (online) return null;
	return h('div', { class: 'note problem', role: 'status' }, h('div', { class: 'grow' }, h('b', { text: 'The church computer is off.' }), h('span', { text: 'Turn it on and this carries on by itself.' })));
}

/** What a finished job's text retention means, in plain words (DESIGN.md "Retention"). */
export const RETENTION_NOTE = 'The text here is deleted after 30 days. The video stays.';
export const TEXT_DELETED = 'Text deleted after 30 days';

/** The words for a job whose text is gone ("Deleted after 30 days" is the title the Worker gives an aged-out one). */
export const purgedWords = (job) => (job.title === 'Deleted after 30 days' ? TEXT_DELETED : 'Text deleted');

/**
 * "Delete the text now" for a done or failed job: asks first, then asks the Worker. The page learns of the
 * result through the 'job-purged' event (main.js re-renders the job as deleted).
 */
export function deleteNowControl(job) {
	const err = h('p', { class: 'warnline', role: 'alert' });
	const box = h('div', { class: 'row' });
	const btn = h('button', { type: 'button', class: 'btn ghost' }, 'Delete now');
	btn.addEventListener('click', async () => {
		if (!confirm('Delete the text of this video now? The sentences, translations and files on this website are removed for good, and the video can no longer be changed. The video on the church computer stays.')) return;
		btn.disabled = true;
		err.textContent = '';
		try {
			const r = await api('POST', `/jobs/${job.id}/purge`);
			document.dispatchEvent(new CustomEvent('job-purged', { detail: r.job }));
		} catch (e) {
			btn.disabled = false;
			err.textContent = say(e);
		}
	});
	box.append(btn);
	return h('div', {}, box, err);
}

const WORKING = ['fetching', 'transcribing', 'resolving', 'translating', 'building', 'rendering', 'delivering', 'publishing'];

/** "Pause" while the church computer works on the job (Resume is on the paused card). */
export function pauseControl(ctx) {
	const el = h('div', { class: 'row pausebox' });
	const btn = h('button', { type: 'button', class: 'btn ghost small' }, icon('pause'), 'Pause');
	btn.addEventListener('click', async () => {
		btn.disabled = true;
		try {
			ctx.setJob((await api('POST', `/jobs/${ctx.job.id}/pause`)).job);
		} catch (e) {
			toast(say(e), true);
		} finally {
			btn.disabled = false;
		}
	});
	const update = () => el.replaceChildren(...(WORKING.includes(ctx.job.state) ? [btn] : []));
	update();
	return { el, update };
}

/** A failed job: what stopped, and a button to try again. A paused one: Resume. */
export function failedCard(job, onRetry) {
	if (job.data?.paused) {
		const btn = h('button', { type: 'button', class: 'btn primary', onclick: () => onRetry(btn) }, icon('play'), 'Resume');
		return h('div', { class: 'note', role: 'status' }, h('div', { class: 'grow' }, h('b', { text: 'Paused.' }), h('span', { class: 'row' }, btn)));
	}
	if (job.error === 'expired') {
		// Left untouched for too long: cleared, and not something to retry.
		return h('div', { class: 'note problem', role: 'alert' }, h('div', { class: 'grow' }, h('b', { text: 'This video was left for too long and has been cleared.' }), h('span', { class: 'small', text: 'Unfinished videos are cleared after 14 days. Start it again from the front page.' }), h('span', { class: 'row' }, h('a', { class: 'btn', href: '#/' }, 'Back to the start')), deleteNowControl(job)));
	}
	const WHAT = { fetching: 'getting the video', transcribing: 'writing out the English', resolving: 'looking for misheard words', translating: 'translating', building: 'checking the subtitles', rendering: 'making the video', delivering: 'sending it', publishing: 'publishing the tracks' };
	const btn = h('button', { type: 'button', class: 'btn danger', onclick: () => onRetry(btn) }, 'Try again');
	return h(
		'div',
		{ class: 'note problem', role: 'alert' },
		h('div', { class: 'grow' }, h('b', { text: `It stopped while ${WHAT[job.failed_stage] || 'working'}.` }), job.error ? h('span', { class: 'small', text: job.error }) : null, h('span', { class: 'row' }, btn)),
	);
}
