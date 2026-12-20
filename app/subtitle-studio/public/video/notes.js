// "Names the AI should know": the speakers and the people and places mentioned, typed once per video.
// The AI check reads them (job.data.notes) so it can fix a name the recording got wrong. Mount the
// element anywhere a job is shown; it does not place itself.
import { api, say } from './api.js';
import { h, toast } from './ui.js';

export const NOTES_MAX = 1000;

/**
 * ctx: { job, setJob? }. Returns an element: a labelled textarea and a Save button. Saving does
 * PUT /jobs/:id/notes {notes}, then hands the returned job to ctx.setJob when given.
 */
export function notesBox(ctx) {
	const job = ctx.job;
	const id = `notes-${job.id}`;
	const ta = h('textarea', { id, class: 'notes-text', rows: 3, maxlength: NOTES_MAX, placeholder: 'Who is speaking, and names they mention' });
	ta.value = job.data?.notes || '';
	const save = h('button', { type: 'button', class: 'btn small' }, 'Save');
	const status = h('span', { class: 'hint', role: 'status' });
	let saved = ta.value;
	const sync = () => {
		save.disabled = ta.value.trim() === saved.trim();
	};
	sync();
	ta.addEventListener('input', () => {
		status.textContent = '';
		sync();
	});
	save.addEventListener('click', async () => {
		save.disabled = true;
		try {
			const r = await api('PUT', `/jobs/${job.id}/notes`, { notes: ta.value });
			saved = r.job?.data?.notes || '';
			ta.value = saved;
			status.textContent = 'Saved.';
			if (ctx.setJob) ctx.setJob(r.job);
			else if (r.job?.data) ctx.job.data = r.job.data;
		} catch (e) {
			toast(say(e), true);
		}
		sync();
	});
	return h(
		'div',
		{ class: 'notes-box' },
		h('label', { for: id, class: 'notes-label', text: 'Names in this video' }),
		ta,
		h('div', { class: 'row' }, save, status),
	);
}
