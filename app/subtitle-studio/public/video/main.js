// Recorded video: router, step bar and job polling. Each screen is a module with
// mount(root, ctx) -> { update?(ctx), destroy?() }. Hash routes:
//   #/                  home: which service, and recent videos
//   #/job/<id>          the screen that fits the job's state
//   #/job/<id>/<step>   video | english (only while the English is open)
import { api, say } from './api.js';
import { h, toast } from './ui.js';
import { mountHome } from './pick.js';
import { mountVideo } from './video.js';
import { mountEnglish } from './english.js';
import { mountLook } from './look.js';
import { mountSend } from './send.js';

const app = document.getElementById('app');
const stepsEl = document.getElementById('steps');
const STEPS = [
	['video', '1 Video', 'Video'],
	['english', '2 Check the English', 'Check the English'],
	['look', '3 Languages and style', 'Languages and style'],
	['send', '4 Check and send', 'Check and send'],
];
const MODS = { video: mountVideo, english: mountEnglish, look: mountLook, send: mountSend };
const MACHINE = ['queued', 'fetching', 'transcribing', 'resolving', 'translating', 'building', 'rendering', 'delivering', 'publishing'];
const FAILED_VIEW = { fetching: 'video', transcribing: 'video', resolving: 'video', translating: 'look', building: 'look' };

const ctx = {
	job: null,
	online: false,
	go: (hash) => (location.hash = hash),
	/** Refetch the job now (after an action) and re-render if its state moved. */
	async refresh() {
		const r = await api('GET', `/jobs/${ctx.job.id}`);
		apply(r.job, r.runner_online);
		return r.job;
	},
	setJob(job) {
		apply(job, ctx.online);
	},
};

let view = null; // { key, mod }
let timer = null;

function stateView(job) {
	if (job.state === 'failed') return FAILED_VIEW[job.failed_stage] || 'send';
	if (['queued', 'uploading', 'fetching', 'transcribing', 'resolving'].includes(job.state)) return 'video';
	if (job.state === 'english') return localStorage.getItem(`hb-span-seen:${job.id}`) ? 'english' : 'video';
	if (['style', 'translating', 'building'].includes(job.state)) return 'look';
	return 'send';
}

function pickView(job, step) {
	if (job.state === 'english' && (step === 'video' || step === 'english')) return step;
	return stateView(job);
}

function renderSteps(current, job) {
	const idx = STEPS.findIndex((s) => s[0] === current);
	stepsEl.replaceChildren(
		...STEPS.map(([id, label, short], i) => {
			if (i === idx) return h('span', { 'aria-current': 'step' }, label);
			// Steps 1 and 2 stay reachable while the English is still open; after that they are locked in.
			const open = job && job.state === 'english' && (id === 'video' || id === 'english');
			if (open) return h('a', { href: `#/job/${job.id}/${id}` }, i < idx || id === 'video' ? `✓ ${short}` : label);
			return h('span', {}, i < idx ? `✓ ${short}` : label);
		}),
	);
}

function apply(job, online) {
	const prev = ctx.job;
	ctx.job = job;
	ctx.online = online;
	if (!prev || prev.id !== job.id) return;
	if (prev.state !== job.state || prev.failed_stage !== job.failed_stage) handle();
	else view?.mod?.update?.(ctx);
}

async function handle() {
	clearTimeout(timer);
	const parts = location.hash.replace(/^#\/?/, '').split('/');
	document.querySelector('.toast')?.remove();
	if (parts[0] !== 'job' || !parts[1]) {
		view?.mod?.destroy?.();
		ctx.job = null;
		renderSteps('video', null);
		view = { key: 'home', mod: await mountHome(app, ctx) };
		return;
	}
	const id = parts[1];
	if (!ctx.job || ctx.job.id !== id) {
		try {
			const r = await api('GET', `/jobs/${id}`);
			ctx.job = r.job;
			ctx.online = r.runner_online;
		} catch (e) {
			view?.mod?.destroy?.();
			view = null;
			renderSteps('video', null);
			app.replaceChildren(h('div', { class: 'intro' }, h('h1', { text: "Can't open that video" }), h('p', { text: say(e) }), h('a', { href: '#/' }, 'Back to the start')));
			return;
		}
	}
	const name = pickView(ctx.job, parts[2]);
	const key = `${id}:${name}:${ctx.job.state}:${ctx.job.failed_stage || ''}`;
	if (view?.key !== key) {
		view?.mod?.destroy?.();
		view = null;
		renderSteps(name, ctx.job);
		const root = h('div', { class: 'view' });
		app.replaceChildren(root);
		window.scrollTo(0, 0);
		view = { key, mod: await MODS[name](root, ctx) };
	}
	schedulePoll();
}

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
handle();
