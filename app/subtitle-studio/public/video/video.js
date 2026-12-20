// Step 1 for a job that exists: progress while the church computer fetches and transcribes, then
// what was fetched (with "Download it again"). Step 2 (mountTrim): the sermon's start and end, with
// Play at each end. The whole recording is written out, so a new start or end costs nothing again.
import { api, say, artifact } from './api.js';
import { h, icon, fmt, fmtLong, parseTime, progressBar, setProgress, runnerNote, failedCard, STATE_WORDS, workLog, wholeJob, machineLoader } from './ui.js';
import { createPlayer } from './player.js';
import { createStyleEditor } from './look.js';

const PRE = [
	['fetching', 'Getting the video', 'The church computer is copying it and listening to the sound.'],
	['transcribing', 'Writing out the English', 'This is the slow part: about 5 minutes for a long service.'],
	['resolving', 'Looking for words we may have heard wrongly', 'Names and Bible words get a second listen.'],
];
const PEEK = 15; // seconds played at each end

const EARLY = ['queued', 'uploading', 'fetching', 'transcribing', 'resolving'];

export async function mountVideo(root, ctx) {
	const job = ctx.job;
	if (EARLY.includes(job.state) || (job.state === 'failed' && EARLY.includes(job.failed_stage))) return progress(root, ctx);
	return fetched(root, ctx);
}

export async function mountTrim(root, ctx) {
	return span(root, ctx);
}

const SOURCE_WORDS = { youtube: 'YouTube', drive: 'Google Drive', upload: 'Uploaded from this website', local: 'The church computer' };

/** Step 1 once the video is in: what was fetched, and the one thing to do here (get it again). */
function fetched(root, ctx) {
	const job = ctx.job;
	const src = job.source_kind === 'youtube' ? h('a', { href: `https://www.youtube.com/watch?v=${encodeURIComponent(job.source_id)}`, target: '_blank', rel: 'noopener' }, 'YouTube') : SOURCE_WORDS[job.source_kind] || job.source_kind;
	const box = h('div');
	const draw = () => box.replaceChildren(redoDownload(ctx) || h('p', { class: 'hint', text: 'It can be downloaded again once the church computer has finished with it.' }));
	root.append(
		h('section', { class: 'intro' }, h('h1', { text: job.title }), h('p', { text: 'The video is on the church computer. To change where the sermon starts and ends, use step 2: nothing has to be downloaded again for that.' })),
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				h(
					'section',
					{ class: 'panel' },
					h('h2', { text: 'The video' }),
					h(
						'dl',
						{ class: 'facts' },
						h('div', {}, h('dt', { text: 'From' }), h('dd', {}, src)),
						h('div', {}, h('dt', { text: 'Recording length' }), h('dd', { text: job.duration ? fmtLong(job.duration) : '–' })),
						h('div', {}, h('dt', { text: 'Sermon' }), h('dd', { text: job.span_start != null && job.span_end != null ? `${fmt(job.span_start)} to ${fmt(job.span_end)}` : 'not set yet' })),
					),
					h('p', {}, h('a', { class: 'btn', href: `#/job/${job.id}/trim` }, 'Change the start and end', icon('arrow', 18))),
				),
				h('section', { class: 'panel' }, h('h2', { text: 'Download it again' }), box),
			),
		),
	);
	draw();
	return { update: draw };
}

/** "Download it again", with what it keeps, behind one confirm. Null when it can't be done now. */
function redoDownload(ctx) {
	const job = ctx.job;
	if (!job.rewind?.redo?.includes('download')) return null;
	const err = h('p', { class: 'warnline', role: 'alert' });
	const go = h('button', { type: 'button', class: 'btn' }, 'Download it again');
	go.addEventListener('click', async () => {
		if (!confirm('Download the video again? The English, the translations and every edit are kept. Only do this if the video itself was wrong or incomplete.')) return;
		go.disabled = true;
		try {
			ctx.setJob((await api('POST', `/jobs/${job.id}/redo`, { what: 'download', keep_edits: true, lines: 'untouched' })).job);
		} catch (e) {
			go.disabled = false;
			err.textContent = say(e);
		}
	});
	return h('div', {}, h('p', { class: 'sub', text: 'Only if the video itself was wrong or cut short. The English, the translations and every edit are kept.' }), go, err);
}

function progress(root, ctx) {
	const bar = progressBar(null);
	const log = workLog(ctx);
	const stages = h('ol', { class: 'stages', 'aria-label': 'Progress' });
	const note = h('div');
	const head = h('h2');
	const sub = h('p', { class: 'sub' });
	const fail = h('div');
	const spin = machineLoader();
	const meanwhile = whileYouWait(ctx);

	function draw() {
		const job = ctx.job;
		spin.update(job);
		meanwhile.el.hidden = job.state === 'failed' || job.state === 'uploading';
		const failed = job.state === 'failed';
		const state = failed ? job.failed_stage : job.state;
		const at = Math.max(0, PRE.findIndex((s) => s[0] === state));
		stages.replaceChildren(
			...PRE.map(([id, label], i) =>
				h('li', { class: i < at ? 'done' : i === at && !failed ? 'now' : '' }, h('span', { class: 'mk', text: i < at ? '✓' : '' }), label),
			),
		);
		if (job.state === 'uploading') {
			head.textContent = 'Uploading…';
			sub.textContent = 'This upload was started from another page or was interrupted. Start the upload again from the first page.';
		} else {
			head.textContent = failed ? 'Stopped' : STATE_WORDS[job.state] || 'Working';
			sub.textContent = PRE[at]?.[2] || '';
		}
		setProgress(bar, failed ? 0 : wholeJob(job));
		bar.hidden = failed;
		note.replaceChildren(runnerNote(job, ctx.online, ctx.lowDisk) || '');
		log.update();
		fail.replaceChildren(
			failed
				? failedCard(job, async (btn) => {
						btn.disabled = true;
						try {
							ctx.setJob((await api('POST', `/jobs/${job.id}/retry`)).job);
						} catch (e) {
							btn.disabled = false;
							fail.append(h('p', { class: 'warnline', role: 'alert', text: say(e) }));
						}
					})
				: '',
		);
	}
	root.append(
		h(
			'section',
			{ class: 'intro' },
			h('h1', { text: ctx.job.title }),
			h('p', { text: "We're getting the video ready. You can leave this page: it keeps going, and you'll find it under “Your recent videos” on the first page." }),
		),
		h('div', { class: 'cols' }, h('div', { class: 'main' }, h('section', { class: 'panel', 'aria-live': 'polite' }, h('div', { class: 'workhead' }, spin.el, head), sub, bar, log.live, stages, log.heard, note, fail), log.box, meanwhile.el)),
	);
	draw();
	return { update: draw, destroy: meanwhile.destroy };
}

/**
 * "While you wait": the languages and the subtitle look can be chosen while the computer works.
 * Each change is kept on the website (PUT /choices); the style step opens with it, and translating
 * and the video use whatever was chosen last.
 */
function whileYouWait(ctx) {
	const job = ctx.job;
	const saved = h('p', { class: 'hint saved', 'aria-live': 'polite' });
	let timer = null;
	let seq = 0;
	const save = () => {
		clearTimeout(timer);
		saved.textContent = '';
		timer = setTimeout(async () => {
			const my = ++seq;
			try {
				const r = await api('PUT', `/jobs/${job.id}/choices`, { style: ed.getStyle() });
				if (my !== seq) return;
				ctx.job.style = r.job.style;
				ctx.job.langs = r.job.langs;
				saved.textContent = 'Saved. You can still change it later.';
			} catch (e) {
				if (my === seq) saved.textContent = say(e);
			}
		}, 700);
	};
	const ed = createStyleEditor({ job, style: job.style, onChange: save });
	const el = h(
		'section',
		{ class: 'panel meanwhile', 'aria-labelledby': 'meanwhile' },
		h('h2', { id: 'meanwhile', text: 'While you wait: choose the languages and how the subtitles look' }),
		h('p', { class: 'sub', text: 'Nothing here holds the computer up. What you choose is used when it gets to translating, and you can change it again at the “Languages and style” step.' }),
		ed.preview,
		h('section', { 'aria-labelledby': 'lg' }, h('h2', { id: 'lg', text: 'Languages', style: { marginBottom: '12px' } }), ed.langs),
		ed.cards,
		ed.presets,
		saved,
	);
	return { el, destroy: () => clearTimeout(timer) };
}

/** The start and end are still the runner's guess (nobody has set them). */
function isGuess(job) {
	const g = job.data?.span_guess;
	return job.span_start != null && Array.isArray(g) && Math.abs(g[0] - job.span_start) < 0.5 && Math.abs(g[1] - job.span_end) < 0.5;
}

function span(root, ctx) {
	const job = ctx.job;
	const dur = job.duration || 0;
	const player = createPlayer(job.id);
	let start = job.span_start ?? 0;
	let end = job.span_end ?? dur;

	const startIn = h('input', { type: 'text', id: 'start', autocomplete: 'off' });
	const endIn = h('input', { type: 'text', id: 'end', autocomplete: 'off' });
	const startPlay = h('button', { type: 'button', class: 'btn' }, icon('play'), 'Play');
	const endPlay = h('button', { type: 'button', class: 'btn' }, icon('play'), 'Play');
	const bar = h('div', { class: 'span-bar', 'aria-hidden': 'true' });
	const err = h('p', { class: 'warnline', role: 'alert' });
	const chip = h('span', { class: 'chip' });
	const img = h('img', { alt: '', width: 1280, height: 720 });
	const len = h('dd');
	const next = h('button', { type: 'button', class: 'btn primary' }, 'Next: check the English', icon('arrow', 18));
	const audioNote = h('p', { class: 'hint', 'aria-live': 'polite' });

	const pct = (t) => (dur ? Math.max(0, Math.min(100, (t / dur) * 100)) : 0);
	function drawBar() {
		const a = pct(start);
		const b = pct(end);
		const seg = (w, label, on) => {
			const s = h('span', { class: on ? 'on' : '', text: on || w > 8 ? label : '' });
			s.style.width = `${w}%`;
			return s;
		};
		bar.replaceChildren(seg(a, 'Before', false), seg(Math.max(b - a, 0), 'Sermon and prayer', true), seg(100 - b, 'After', false));
	}
	function frameFor(t) {
		// Twelve frames are saved, evenly through the recording.
		const n = dur ? Math.min(12, Math.max(1, Math.round((t / dur) * 13))) : 1;
		img.src = artifact(job.id, `frames/${String(n).padStart(2, '0')}.jpg`);
		chip.textContent = fmt(t);
	}
	function refresh(which) {
		drawBar();
		len.textContent = end > start ? fmtLong(end - start) : '–';
		if (which) frameFor(which === 'start' ? start : end);
	}
	function read(input, label) {
		const t = parseTime(input.value);
		if (t == null) {
			err.textContent = `${label}: write the time like 41:52 or 1:21:30.`;
			return null;
		}
		if (dur && t > dur + 1) {
			err.textContent = `${label}: the recording is only ${fmt(dur)} long.`;
			return null;
		}
		err.textContent = '';
		return t;
	}
	startIn.value = fmt(start);
	endIn.value = fmt(end);
	startIn.addEventListener('change', () => {
		const t = read(startIn, 'Starts at');
		if (t != null) (start = t), (startIn.value = fmt(t)), refresh('start');
	});
	endIn.addEventListener('change', () => {
		const t = read(endIn, 'Ends at');
		if (t != null) (end = t), (endIn.value = fmt(t)), refresh('end');
	});
	const playAt = (btn, from, to, tag) => {
		audioNote.textContent = '';
		player.play(Math.max(0, from), to, tag);
	};
	startPlay.addEventListener('click', () => {
		const t = read(startIn, 'Starts at');
		if (t == null) return;
		start = t;
		refresh('start');
		playAt(startPlay, start, start + PEEK, 'start');
	});
	endPlay.addEventListener('click', () => {
		const t = read(endIn, 'Ends at');
		if (t == null) return;
		end = t;
		refresh('end');
		playAt(endPlay, end - PEEK, end, 'end');
	});
	const off = player.on((tag, problem) => {
		for (const [btn, name] of [[startPlay, 'start'], [endPlay, 'end']]) {
			btn.replaceChildren(icon(tag === name ? 'pause' : 'play'), tag === name ? 'Pause' : 'Play');
		}
		if (problem) audioNote.textContent = problem;
	});

	next.addEventListener('click', async () => {
		const a = read(startIn, 'Starts at');
		const b = read(endIn, 'Ends at');
		if (a == null || b == null) return;
		if (b <= a) return void (err.textContent = 'The sermon has to end after it starts.');
		next.disabled = true;
		try {
			const r = await api('POST', `/jobs/${job.id}/span`, { start: a, end: b });
			localStorage.setItem(`hb-span-seen:${job.id}`, '1');
			ctx.job = r.job; // span_open is cleared: the English step is open now
			ctx.go(`#/job/${job.id}/english`);
		} catch (e) {
			next.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state') ctx.refresh();
		}
	});

	root.append(
		h('section', { class: 'intro' }, h('h1', { text: ctx.job.title }), h('p', { text: job.data?.span_open ? 'Set where the sermon starts and ends again. The whole recording is already written out, so nothing is downloaded or heard again; lines that come into the sermon are translated when you go on.' : 'The English is ready. Check where the sermon starts and ends, then move on.' })),
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				h(
					'section',
					{ class: 'panel', 'aria-labelledby': 'ser' },
					h('div', { class: 'row base' }, h('h2', { id: 'ser', class: 'grow', text: 'The sermon' }), h('span', { class: 'hint', text: isGuess(job) ? 'Our best guess, from the sound' : job.span_start != null ? 'As set before' : '' })),
					h('p', { class: 'sub', text: "From when the pastor takes the stage after the reading, to the amen of the closing prayer. No worship or notices. Play each end to check: it plays a few seconds there." }),
					h('div', {}, bar, h('div', { class: 'row num hint', style: { justifyContent: 'space-between', marginTop: '8px' } }, h('span', { text: '0:00' }), h('span', { text: fmt(dur) }))),
					h(
						'div',
						{ class: 'ends' },
						h('div', { class: 'row' }, h('label', { class: 'field grow', for: 'start' }, 'Starts at', startIn), startPlay),
						h('div', { class: 'row' }, h('label', { class: 'field grow', for: 'end' }, 'Ends at', endIn), endPlay),
					),
					audioNote,
					err,
				),
			),
			h(
				'aside',
				{},
				h(
					'section',
					{ class: 'well', 'aria-label': 'Video preview' },
					h('div', { class: 'preview-frame' }, img, chip),
					h('p', { class: 'hint', text: 'A saved picture from near that time. The sound is what plays.' }),
					h('dl', { class: 'facts' }, h('div', {}, h('dt', { text: 'Recording length' }), h('dd', { text: dur ? fmtLong(dur) : '–' })), h('div', {}, h('dt', { text: 'Sermon length' }), len)),
				),
				next,
			),
		),
	);
	refresh('start');
	return { destroy: () => (off(), player.destroy()) };
}
