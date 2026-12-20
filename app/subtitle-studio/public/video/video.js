// Step 1 for a job that exists: progress while the church computer fetches and transcribes, then
// what was fetched (with "Download it again"). Step 2 (mountTrim): the sermon's start and end, with
// Play at each end. The whole recording is written out, so a new start or end costs nothing again.
import { api, say, artifact } from './api.js';
import { h, icon, fmt, fmtLong, parseTime, progressBar, setProgress, runnerNote, failedCard, STATE_WORDS, workLog, wholeJob, machineLoader, pauseControl } from './ui.js';
import { redoButton } from './rewind.js';
import { createPlayer } from './player.js';
import { createStyleEditor } from './look.js';

const PRE = [
	['fetching', 'Getting the video', ''],
	['transcribing', 'Writing out the English', 'About 5 minutes.'],
	['resolving', 'Checking names and Bible words', ''],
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

/** Step 1 once the video is in: where it came from, and "Download again" if it was wrong. */
function fetched(root, ctx) {
	const job = ctx.job;
	const src = job.source_kind === 'youtube' ? h('a', { href: `https://www.youtube.com/watch?v=${encodeURIComponent(job.source_id)}`, target: '_blank', rel: 'noopener' }, 'YouTube') : SOURCE_WORDS[job.source_kind] || job.source_kind;
	const again = h('p');
	const draw = () => again.replaceChildren(redoButton(ctx, 'download', 'Download again') || '');
	root.append(
		h('section', { class: 'intro' }, h('h1', { text: job.title })),
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				h(
					'section',
					{ class: 'panel' },
					h(
						'dl',
						{ class: 'facts' },
						h('div', {}, h('dt', { text: 'From' }), h('dd', {}, src)),
						h('div', {}, h('dt', { text: 'Length' }), h('dd', { text: job.duration ? fmtLong(job.duration) : '–' })),
					),
					again,
				),
			),
		),
	);
	draw();
	return { update: draw };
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
	const next = h('button', { type: 'button', class: 'btn primary' }, 'Next', icon('arrow', 18));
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
		h('section', { class: 'intro' }, h('h1', { text: ctx.job.title }), h('p', { text: 'Where does the sermon start and end?' })),
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				h(
					'section',
					{ class: 'panel', 'aria-labelledby': 'ser' },
					h('div', { class: 'row base' }, h('h2', { id: 'ser', class: 'grow', text: 'The sermon' }), h('span', { class: 'hint', text: isGuess(job) ? 'A guess. Play each end to check.' : '' })),
					h('p', { class: 'sub', text: 'Usually from when the pastor comes up after the Bible reading, to the closing prayer’s amen.' }),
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

					h('dl', { class: 'facts' }, h('div', {}, h('dt', { text: 'Sermon length' }), len)),
				),
			),
		),
	);
	refresh('start');
	ctx.setNext(next);
	return { destroy: () => (off(), player.destroy()) };
}
