// A step the job has moved past, opened from the step bar. It says what going back to it keeps and
// redoes (the same words as the "Go back, or do a step again" panel, rewind.js) and offers one button.
// Nothing changes until it is pressed. The Worker decides what is possible (job.rewind.back).
import { api, say } from './api.js';
import { h, icon } from './ui.js';
import { choices } from './rewind.js';

// Step bar id -> the Worker's going-back target (src/steps.mjs BACK_TO).
const TARGET = { trim: 'trim', english: 'english', look: 'style', send: 'check' };
const TITLE = { trim: 'The sermon start and end', english: 'Check the English', look: 'Languages and style', send: 'Check and send' };

export async function mountPast(root, ctx) {
	const step = ctx.step;
	const to = TARGET[step];
	const err = h('p', { class: 'warnline', role: 'alert' });
	const body = h('div');

	function draw() {
		const job = ctx.job;
		const ok = job.rewind?.back?.includes(to);
		const c = choices(job).back[to];
		if (!ok || !c) {
			body.replaceChildren(h('p', { class: 'sub', text: 'This step can’t be opened again right now. Wait for the church computer to finish what it is doing, or use the step bar to go on.' }));
			return;
		}
		const go = h('button', { type: 'button', class: 'btn primary' }, c.label, icon('arrow', 18));
		go.addEventListener('click', async () => {
			go.disabled = true;
			err.textContent = '';
			try {
				const r = await api('POST', `/jobs/${job.id}/back`, { to });
				if (to === 'english' || to === 'trim') localStorage.setItem(`hb-span-seen:${job.id}`, '1');
				ctx.setJob(r.job); // the state moves: the router opens this step
			} catch (e) {
				go.disabled = false;
				err.textContent = say(e);
				if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
			}
		});
		body.replaceChildren(h('p', { class: 'sub', text: c.text }), h('div', { class: 'row' }, go, h('a', { class: 'btn ghost', href: `#/job/${job.id}` }, 'Stay where I am')), err);
	}

	root.append(
		h('section', { class: 'intro' }, h('h1', { text: TITLE[step] || 'An earlier step' }), h('p', { text: 'This video has moved past this step. You can go back to it and change it.' })),
		h('div', { class: 'cols' }, h('div', { class: 'main' }, h('section', { class: 'panel' }, body))),
	);
	draw();
	return { update: draw };
}
