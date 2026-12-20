// "Do it again" buttons that sit on the step they belong to: download, write out the English,
// translate, make the video. Each asks once (a short confirm), then the Worker moves the job
// (POST /jobs/:id/redo; job.rewind.redo says what is possible now).
import { api, say } from './api.js';
import { h, toast } from './ui.js';

const ASK = {
	download: 'Download the video again? Your edits are kept.',
	english: 'Write out the English again from the sound? This replaces the English (your edits are put back where the lines still match).',
	translate: 'Translate again? Lines you changed by hand are kept.',
	burn: 'Make the video again?',
};

/** A small button for one redo, or null when it can't be done now. */
export function redoButton(ctx, what, label) {
	if (!ctx.job.rewind?.redo?.includes(what)) return null;
	const b = h('button', { type: 'button', class: 'link' }, label);
	b.addEventListener('click', async () => {
		if (!confirm(ASK[what])) return;
		b.disabled = true;
		try {
			const body = { what, keep_edits: true, lines: 'untouched' };
			ctx.setJob((await api('POST', `/jobs/${ctx.job.id}/redo`, body)).job);
		} catch (e) {
			b.disabled = false;
			toast(say(e), true);
			if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
		}
	});
	return b;
}
