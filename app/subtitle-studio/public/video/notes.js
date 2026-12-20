// "Names the AI should know": the speakers and the people and places mentioned, typed once per video.
// The AI check reads them (job.data.notes) so it can fix a name the recording got wrong. Mount the
// element anywhere a job is shown; it does not place itself.
import { api, say } from './api.js';
import { h } from './ui.js';

export const NOTES_MAX = 1000;

/**
 * ctx: { job, setJob? }. Returns an element: a labelled textarea that saves itself. Saving does
 * PUT /jobs/:id/notes {notes}, then hands the returned job to ctx.setJob when given.
 */
export function notesBox(ctx) {
	const job = ctx.job;
	const id = `notes-${job.id}`;
	const ta = h('textarea', { id, class: 'notes-text', rows: 3, maxlength: NOTES_MAX, placeholder: 'Who is speaking, and names they mention' });
	ta.value = job.data?.notes || '';
	const status = h('span', { class: 'hint', role: 'status' });
	let saved = ta.value;
	let timer = null;
	let seq = 0;
	// Saved as you type (a moment after you stop) and when you leave the box: the screen around it
	// can be drawn again at any time while the computer works.
	const save = async () => {
		clearTimeout(timer);
		const text = ta.value;
		if (text.trim() === saved.trim()) return;
		const my = ++seq;
		try {
			const r = await api('PUT', `/jobs/${job.id}/notes`, { notes: text });
			saved = r.job?.data?.notes ?? text;
			if (my === seq) status.textContent = 'Saved.';
			if (ctx.setJob) ctx.setJob(r.job);
			else if (r.job?.data) ctx.job.data = r.job.data;
		} catch (e) {
			if (my === seq) status.textContent = say(e);
		}
	};
	ta.addEventListener('input', () => {
		status.textContent = '';
		clearTimeout(timer);
		timer = setTimeout(save, 800);
	});
	ta.addEventListener('blur', save);
	return h(
		'div',
		{ class: 'notes-box' },
		h('label', { for: id, class: 'notes-label', text: 'Names in this video' }),
		ta,
		status,
	);
}
