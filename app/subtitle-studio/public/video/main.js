// Recorded video: router, step bar and job polling. Each screen is a module with
// mount(root, ctx) -> { update?(ctx), destroy?() }. Hash routes:
//   #/                  home: which service, and recent videos
//   #/job/<id>          the screen that fits the job's state
//   #/job/<id>/<step>   any step up to the one the job is at. The step bar and Previous / Next move between
//                       steps; going back past a step the job has finished asks the Worker (POST /back).
//   #/setup             set up the church computer: runner keys and the installer
import { api, say } from './api.js';
import { h, toast, purgedWords, icon } from './ui.js';
import { mountHome } from './pick.js';
import { mountSetup } from './setup.js';
import { mountVideo, mountTrim } from './video.js';
import { mountEnglish } from './english.js';
import { mountLook } from './look.js';
import { mountSend } from './send.js';
import { currentUpload, onUpload, dismissUpload } from './upload.js';

const app = document.getElementById('app');
const stepsEl = document.getElementById('steps');
const navEl = document.getElementById('stepnav');
const STEPS = [
	['video', '1 Video', 'Video'],
	['trim', '2 Start and end', 'Start and end'],
	['english', '3 Check the English', 'Check the English'],
	['look', '4 Languages and style', 'Languages and style'],
	['send', '5 Check and send', 'Check and send'],
];
const STEP_IDS = STEPS.map((s) => s[0]);
// A job whose text was deleted (30 days after it finished, or by "Delete now"): nothing to edit, restyle or retry.
function mountPurged(root, ctx) {
	const job = ctx.job;
	root.append(
		h('section', { class: 'intro' }, h('h1', { text: purgedWords(job) }), h('p', { text: 'The sentences, translations and files for this video were removed from this website. It can no longer be edited, restyled or retried.' })),
		h('div', { class: 'cols' }, h('div', { class: 'main' }, h('section', { class: 'panel' }, h('p', { class: 'sub', text: 'The finished video is still on the church computer, in the folder it was saved to.' }), h('p', {}, h('a', { class: 'btn primary', href: '#/' }, 'Start another video'))))),
	);
	return {};
}
const MODS = { video: mountVideo, trim: mountTrim, english: mountEnglish, look: mountLook, send: mountSend, purged: mountPurged };
const MACHINE = ['queued', 'fetching', 'transcribing', 'resolving', 'translating', 'building', 'rendering', 'delivering', 'publishing'];
const FAILED_VIEW = { fetching: 'video', transcribing: 'video', resolving: 'video', translating: 'look', building: 'look' };

const ctx = {
	job: null,
	online: false,
	lowDisk: false, // the online church computer says it is nearly out of disk
	delivers: [], // where an online runner can send finished videos: "local", "r2", "drive"
	localDir: null, // the folder on the church computer where finished videos are saved
	video: null, // the stored video, once delivered: {name, size, key, current}
	activity: [], // what the church computer is doing: [{at, stage, text}], oldest first
	seenAt: null, // when the church computer holding the job was last heard from (server clock, ms)
	skew: 0, // the server's clock minus this browser's
	go: (hash) => (location.hash = hash),
	/** A screen's own Next button (or null), shown at the bottom right beside Previous. */
	setNext(el) {
		nextEl = el;
		drawNav();
	},
	/** Refetch the job now (after an action) and re-render if its state moved. */
	async refresh() {
		const r = await api('GET', `/jobs/${ctx.job.id}`);
		apply(r.job, r.runner_online, r);
		return r.job;
	},
	setJob(job) {
		apply(job, ctx.online, null);
	},
};

let view = null; // { key, mod }
let timer = null;

function stateView(job) {
	if (job.purged_at) return 'purged';
	if (job.state === 'failed') return FAILED_VIEW[job.failed_stage] || 'send';
	if (['queued', 'uploading', 'fetching', 'transcribing', 'resolving'].includes(job.state)) return 'video';
	// The start and end are confirmed once (in this browser, or on the website after going back to them).
	if (job.state === 'english') return !job.data?.span_open && localStorage.getItem(`hb-span-seen:${job.id}`) ? 'english' : 'trim';
	if (['style', 'translating', 'building'].includes(job.state)) return 'look';
	return 'send';
}

/** Steps a person can change without going back: the ones whose state the job is in. */
function editable(job, step) {
	if (step === 'video') return true; // progress, or what was fetched and "Download it again"
	if (job.state === 'english') return step === 'trim' || (step === 'english' && !job.data?.span_open && stateView(job) === 'english');
	return false;
}

/** The screen for #/job/<id>/<step>: the job's own step, an earlier one it can change, or "go back to it". */
function pickView(job, step) {
	if (job.purged_at) return 'purged';
	const home = stateView(job);
	if (!STEP_IDS.includes(step) || step === home) return home;
	if (STEP_IDS.indexOf(step) > STEP_IDS.indexOf(home)) return home; // not there yet
	return editable(job, step) ? step : home; // a finished step opens through goTo (it goes back first)
}

// Step bar id -> the Worker's going-back target (src/steps.mjs BACK_TO).
const BACK = { trim: 'trim', english: 'english', look: 'style', send: 'check' };
const RUNNING = { fetching: 'getting the video', transcribing: 'writing out the English', resolving: 'checking the English', translating: 'translating', building: 'checking the subtitles', rendering: 'making the video', delivering: 'saving the video', publishing: 'adding the YouTube tracks' };

/** Open a step: straight there if it can be changed as it is, else go back to it first. */
async function goTo(step) {
	const job = ctx.job;
	if (!job) return;
	if (step === stateView(job) || editable(job, step)) return void (location.hash = `#/job/${job.id}/${step}`);
	const to = BACK[step];
	if (!to || !job.rewind?.back?.includes(to)) return toast('That step can’t be opened right now.', true);
	if (RUNNING[job.state] && !confirm(`Stop ${RUNNING[job.state]} and go back?`)) return;
	try {
		const r = await api('POST', `/jobs/${job.id}/back`, { to });
		if (to === 'english' || to === 'trim') localStorage.setItem(`hb-span-seen:${job.id}`, '1');
		history.replaceState(null, '', `#/job/${job.id}/${step}`);
		ctx.setJob(r.job);
	} catch (e) {
		toast(say(e), true);
		if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
	}
}

// Previous / Next under every step. Next is the screen's own button (ctx.setNext); a screen with
// nothing to finish gets a plain "Next" to the following step when the job has been there.
let nextEl = null;
function drawNav() {
	const job = ctx.job;
	if (!job || job.purged_at || !STEP_IDS.includes(ctx.step)) return (navEl.hidden = true), navEl.replaceChildren();
	const i = STEP_IDS.indexOf(ctx.step);
	const home = STEP_IDS.indexOf(stateView(job));
	const prev = i > 0 ? h('button', { type: 'button', class: 'btn ghost' }, icon('back', 18), 'Previous') : h('span');
	if (i > 0) prev.addEventListener('click', () => goTo(STEP_IDS[i - 1]));
	let next = nextEl;
	if (!next && i < home) {
		next = h('button', { type: 'button', class: 'btn' }, 'Next', icon('arrow', 18));
		next.addEventListener('click', () => goTo(editable(job, STEP_IDS[i + 1]) ? STEP_IDS[i + 1] : STEP_IDS[home]));
	}
	navEl.hidden = i === 0 && !next;
	navEl.replaceChildren(prev, next || h('span'));
}

// The step bar is the way around a job: every step up to the one it is at is a link. One it has
// moved past opens a page that says what going back keeps; nothing changes until "Go back".
function renderSteps(current, job) {
	const at = job && !job.purged_at ? STEP_IDS.indexOf(stateView(job)) : 0;
	const idx = STEP_IDS.indexOf(current);
	stepsEl.replaceChildren(
		...STEPS.map(([id, label, short], i) => {
			const text = i < at ? `✓ ${short}` : label;
			if (i === idx) return h('span', { 'aria-current': 'step' }, text);
			if (job && !job.purged_at && i <= at) return h('a', { href: `#/job/${job.id}/${id}`, onclick: (e) => (e.preventDefault(), goTo(id)) }, text);
			return h('span', {}, text);
		}),
	);
}

/** The job answer's activity list and last-heard time (older Workers send neither). */
function takeActivity(r) {
	ctx.activity = Array.isArray(r.activity) ? r.activity : [];
	ctx.seenAt = typeof r.runner_seen_at === 'number' ? r.runner_seen_at : null;
	ctx.skew = typeof r.now === 'number' ? r.now - Date.now() : 0;
	ctx.wait = r.wait && typeof r.wait === 'object' ? r.wait : null; // why a machine stage waits (src/progress.mjs waitReason)
}

function apply(job, online, more) {
	const prev = ctx.job;
	// A late answer for a job that is no longer open must not become the open job.
	if (!prev || prev.id !== job.id) return;
	ctx.job = job;
	ctx.online = online;
	if (more) (ctx.delivers = more.delivers || []), (ctx.localDir = more.local_dir || null), (ctx.video = more.video || null), (ctx.lowDisk = !!more.runner_low_disk), takeActivity(more);
	if (prev.state !== job.state || prev.failed_stage !== job.failed_stage || !!prev.purged_at !== !!job.purged_at || !!prev.data?.span_open !== !!job.data?.span_open) handle();
	else view?.mod?.update?.(ctx);
	drawNav();
}

let gen = 0; // each route change takes a number; an older one that is still awaiting must give up
let onHome = true;

async function handle() {
	const my = ++gen;
	const superseded = () => my !== gen;
	clearTimeout(timer);
	const parts = location.hash.replace(/^#\/?/, '').split('/');
	document.querySelector('.toast')?.remove();
		onHome = (parts[0] !== 'job' || !parts[1]) && parts[0] !== 'setup';
	drawUpload();
	if (parts[0] === 'setup') {
		view?.mod?.destroy?.();
		view = null;
		ctx.job = null;
		drawNav();
		stepsEl.replaceChildren(h('span', { 'aria-current': 'page' }, 'Set up the church computer'));
		const root = h('div');
		app.replaceChildren(root);
		const mod = await mountSetup(root, ctx);
		if (superseded()) return mod?.destroy?.();
		view = { key: 'setup', mod };
		return;
	}
	if (onHome) {
		view?.mod?.destroy?.();
		view = null;
		ctx.job = null;
		drawNav();
		renderSteps('video', null);
		const root = h('div');
		app.replaceChildren(root);
		const mod = await mountHome(root, ctx);
		if (superseded()) return mod?.destroy?.();
		view = { key: 'home', mod };
		return;
	}
	const id = parts[1];
	if (!ctx.job || ctx.job.id !== id) {
		let r;
		try {
			r = await api('GET', `/jobs/${id}`);
		} catch (e) {
			if (superseded()) return;
			view?.mod?.destroy?.();
			view = null;
			ctx.job = null;
		drawNav();
			renderSteps('video', null);
			app.replaceChildren(h('div', { class: 'intro' }, h('h1', { text: "Can't open that video" }), h('p', { text: say(e) }), h('a', { href: '#/' }, 'Back to the start')));
			return;
		}
		if (superseded()) return;
		// Whatever was mounted belonged to another job: take it down before ctx points elsewhere.
		view?.mod?.destroy?.();
		view = null;
		ctx.job = r.job;
		ctx.online = r.runner_online;
		ctx.lowDisk = !!r.runner_low_disk;
		ctx.delivers = r.delivers || [];
		ctx.localDir = r.local_dir || null;
		ctx.video = r.video || null;
		takeActivity(r);
	}
	const name = pickView(ctx.job, parts[2]);
	ctx.step = name;
	const key = `${id}:${name}:${ctx.step}:${ctx.job.state}:${ctx.job.failed_stage || ''}:${!!ctx.job.data?.span_open}`;
	if (view?.key !== key) {
		view?.mod?.destroy?.();
		view = null;
		nextEl = null;
		renderSteps(ctx.step, ctx.job);
		const root = h('div', { class: 'view' });
		app.replaceChildren(root);
		window.scrollTo(0, 0);
		const mod = await MODS[name](root, ctx);
		if (superseded()) return mod?.destroy?.();
		view = { key, mod };
	}
	drawNav();
	schedulePoll();
}

// The upload outlives screens, so its progress shows in the header wherever you are.
// (On the home screen its own box shows progress, so only a finished one appears here.)
const upstat = document.getElementById('upstat');
function drawUpload() {
	const u = currentUpload();
	if (!u || (u.status === 'running' && onHome) || u.status === 'cancelled') return upstat.replaceChildren(), void (upstat.hidden = true);
	upstat.hidden = false;
	if (u.status === 'running') {
		upstat.replaceChildren(
			h('span', { class: 'upstat-t', role: 'status', text: `Uploading… ${Math.round(u.p * 100)}%` }),
			h('button', { type: 'button', class: 'link', onclick: () => confirm('Stop this upload? What has been sent so far is thrown away.') && u.cancel() }, 'Cancel'),
		);
	} else if (u.status === 'done') {
		upstat.replaceChildren(h('span', { class: 'upstat-t', role: 'status', text: 'Upload finished.' }), h('a', { class: 'btn small', href: `#/job/${u.job.id}`, onclick: () => dismissUpload(u) }, 'Open it'), h('button', { type: 'button', class: 'link', onclick: () => dismissUpload(u) }, 'Dismiss'));
	} else {
		upstat.replaceChildren(h('span', { class: 'upstat-t problem', role: 'alert', text: 'Upload failed.' }), h('button', { type: 'button', class: 'link', onclick: () => dismissUpload(u) }, 'Dismiss'));
	}
}
onUpload((u) => {
	// Home reports a cancel itself while it is open.
	if (u?.status === 'cancelled' && !onHome) {
		dismissUpload(u);
		toast('Upload cancelled.');
	}
	drawUpload();
});

function schedulePoll() {
	clearTimeout(timer);
	const job = ctx.job;
	if (!job) return;
	// Only a machine stage changes by itself. Human steps wait for the person.
	const busy = MACHINE.includes(job.state) || job.state === 'uploading';
	if (!busy) return;
	timer = setTimeout(async () => {
		if (document.hidden || !ctx.job) return schedulePoll();
		try {
			await ctx.refresh();
		} catch (e) {
			if (e.status === 401) toast(say(e), true);
		}
		schedulePoll();
	}, 3000);
}

document.addEventListener('visibilitychange', () => {
	if (!document.hidden && ctx.job) ctx.refresh().then(schedulePoll, () => {});
});
window.addEventListener('hashchange', handle);
// "Delete now" (ui.js) says the text is gone: show the job as deleted.
document.addEventListener('job-purged', (e) => e.detail && ctx.job?.id === e.detail.id && ctx.setJob(e.detail));
handle();
