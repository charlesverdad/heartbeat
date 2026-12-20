// "Go back or do a step again" (0.5.2), under every job screen once there is something earlier to
// go back to. The Worker says what is possible (job.rewind: {back, redo}, src/steps.mjs); each choice
// opens a confirm line that says what is kept and what is done again. Nothing happens until "Yes".
import { api, say } from './api.js';
import { h } from './ui.js';

const STATE_WORDS = {
	fetching: 'getting the video',
	transcribing: 'writing out the English',
	resolving: 'checking unsure words',
	translating: 'translating',
	building: 'checking the subtitles',
	rendering: 'making the video',
	delivering: 'sending the video',
	publishing: 'publishing the tracks',
};
const MADE = (job) => (['rendering', 'delivering', 'publishing', 'done'].includes(job.state) || job.failed_stage === 'delivering' ? ' The finished video is made and sent again after you press Send; the one already sent stays where it is.' : '');

/** The person step "Download the video again" comes back to (src/steps.mjs returnTo). */
function returnTo(job) {
	const place = { english: 3, style: 4, translating: 5, building: 6, check: 7, rendering: 8, delivering: 9, publishing: 9, done: 10 };
	const at = place[job.state === 'failed' ? job.failed_stage : job.state];
	if (at >= 7) return 'the translation check';
	if (at >= 4) return 'languages and style';
	if (at === 3) return 'the English check';
	return null;
}

function stops(job) {
	const w = STATE_WORDS[job.state];
	return w ? ` The church computer stops ${w} straight away.` : '';
}

/** What each choice keeps and redoes, in words. */
export function choices(job) {
	const back = {
		trim: {
			label: 'Back to the sermon start and end',
			go: 'Go back',
			text: `Nothing is downloaded or written out again: the whole recording is already in English. Every edit and translation is kept; lines that come into the sermon are translated when you go on, and you check the English again on the way.${MADE(job)}${stops(job)}`,
		},
		english: {
			label: 'Back to the English check',
			go: 'Go back',
			text: `Every edit is kept: the English, the translations and the look. When you go on, only lines whose English you change are translated again; the others are kept.${MADE(job)}${stops(job)}`,
		},
		style: {
			label: 'Back to languages and style',
			go: 'Go back',
			text: `The English and every translation are kept. A language you add is translated; a new look needs nothing translated again.${MADE(job)}${stops(job)}`,
		},
		check: {
			label: 'Back to the translation check',
			go: 'Go back',
			text: `Every edit is kept. You can change any line, then press Send to make the video again.${stops(job)}`,
		},
	};
	const back2 = returnTo(job);
	const redo = {
		download: {
			label: 'Download the video again',
			go: 'Download it again',
			text: `Done again: getting the video, taking out its sound and the still pictures. Kept: the English, the translations and every edit.${back2 ? ` Then the job comes back to ${back2}.` : ''}${stops(job)}`,
		},
		english: {
			label: 'Write the English again',
			go: 'Write it again',
			text: `Done again: a new Whisper pass over the sound, then the AI check. This replaces the English. Kept: the video and its sound, and translations of lines that come out the same.${stops(job)}`,
			keep: true,
		},
		translate: {
			label: 'Translate again',
			go: 'Translate again',
			text: `Kept: the English and the look. Then the translation check again.${stops(job)}`,
			lines: true,
		},
		burn: {
			label: 'Burn the subtitles in again',
			go: 'Make it again',
			text: `Kept: the text and the look exactly as they are. Done again: making the video (the longest step), then sending it.${stops(job)}`,
		},
	};
	return { back, redo };
}

export function rewindPanel(el) {
	let job = null;
	let open = null; // which choice's confirm line is open: 'back:english', 'redo:burn', ...
	let busy = false;
	let problem = '';
	let ctxRef = null;
	let keepEdits = true;
	let lines = 'untouched';
	let expanded = false; // the person opened the panel (kept across the page's polls)
	let drawn = ''; // what the panel was last drawn for: polls that change nothing leave it alone

	async function act(kind, what) {
		busy = true;
		problem = '';
		draw();
		try {
			const body = kind === 'back' ? { to: what } : { what, keep_edits: keepEdits, lines };
			const r = await api('POST', `/jobs/${job.id}/${kind}`, body);
			open = null;
			busy = false;
			if ((what === 'english' || what === 'trim') && kind === 'back') localStorage.setItem(`hb-span-seen:${job.id}`, '1');
			ctxRef.setJob(r.job);
		} catch (e) {
			busy = false;
			problem = say(e);
			draw();
			if (e.code === 'wrong_state') ctxRef.refresh().catch(() => {});
		}
	}

	function option(kind, what, c) {
		const id = `${kind}:${what}`;
		if (open !== id) return h('li', {}, h('button', { type: 'button', class: 'link', onclick: () => ((open = id), (problem = ''), draw()) }, c.label));
		const extra = [];
		if (c.keep) {
			const box = h('input', { type: 'checkbox', checked: keepEdits || undefined, onchange: (e) => (keepEdits = e.target.checked) });
			extra.push(
				h('label', { class: 'row' }, box, h('span', { text: 'Keep my edits where the lines still match' })),
				h('p', { class: 'hint', text: 'A line still matches when it has the same number and starts within 3 seconds of where it did. Edits on lines that moved are not put back (they stay in the edit history), and the page says how many.' }),
			);
		}
		if (c.lines) {
			const radio = (v, text) => h('label', { class: 'row' }, h('input', { type: 'radio', name: `lines-${job.id}`, value: v, checked: lines === v || undefined, onchange: () => (lines = v) }), h('span', { text }));
			extra.push(radio('untouched', 'Only lines nobody changed (your translation edits are kept)'), radio('all', 'Every line (your translation edits are replaced too)'));
		}
		const go = h('button', { type: 'button', class: 'btn small solid', disabled: busy || undefined, onclick: () => act(kind, what) }, busy ? 'Working…' : c.go);
		return h(
			'li',
			{ class: 'open' },
			h('b', { text: c.label }),
			h('p', { class: 'sub', text: c.text }),
			...extra,
			h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'btn small ghost', onclick: () => ((open = null), (problem = ''), draw()) }, 'Cancel')),
			problem ? h('p', { class: 'warnline', role: 'alert', text: problem }) : '',
		);
	}

	function draw() {
		const rw = job?.rewind || { back: [], redo: [] };
		// On the English check itself there is nothing to go back to, and "Run the AI check again" is
		// on the page: only the two machine redos show.
		if (!job || job.purged_at || (!rw.back.length && !rw.redo.length)) return (el.hidden = true), el.replaceChildren();
		el.hidden = false;
		const c = choices(job);
		el.replaceChildren(
			h(
				'details',
				{ class: 'panel rewind', open: open || expanded ? true : undefined, ontoggle: (e) => (expanded = e.target.open) },
				h('summary', {}, h('b', { text: 'Go back, or do a step again' }), h('span', { class: 'hint', text: ' Everything is kept on the church computer, so nothing is downloaded or written out again unless you ask.' })),
				rw.back.length ? h('div', {}, h('p', { class: 'sub', text: 'Go back to' }), h('ul', { class: 'rewind-list' }, rw.back.map((s) => option('back', s, c.back[s])))) : '',
				rw.redo.length ? h('div', {}, h('p', { class: 'sub', text: 'Do again' }), h('ul', { class: 'rewind-list' }, rw.redo.map((s) => option('redo', s, c.redo[s])))) : '',
			),
		);
	}

	return {
		update(ctx) {
			ctxRef = ctx;
			const j = ctx.job;
			const moved = !job || !j || job.id !== j?.id || job.state !== j.state;
			job = j;
			if (moved) (open = null), (problem = '');
			const sig = JSON.stringify([j?.id, j?.state, j?.failed_stage, j?.purged_at, j?.rewind]);
			if (!busy && sig !== drawn) (drawn = sig), draw();
		},
	};
}

