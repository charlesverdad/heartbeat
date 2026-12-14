// Home: "Which service?" (Drive recording, upload, or YouTube link) and the recent videos.
import { api, say } from './api.js';
import { h, icon, fmtSize, fmtDate, fmtLong, toast, progressBar, setProgress, STATE_WORDS, purgedWords, wholeJob } from './ui.js';
import { beginUpload, currentUpload, onUpload, dismissUpload } from './upload.js';

const YT = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|live\/|embed\/|shorts\/))([A-Za-z0-9_-]{11})/;
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv)$/i;
const stripExt = (n) => n.replace(/\.[A-Za-z0-9]{2,4}$/, '');
const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}/.test(v || '') ? v.slice(0, 10) : '');

export async function mountHome(root, ctx) {
	root.replaceChildren(h('div', { class: 'intro' }, h('p', { class: 'muted', text: 'Loading…' })));
	let recs = { items: [] };
	let runners = [];
	let jobs = [];
	let loadError = null;
	try {
		[recs, { runners }, { jobs }] = await Promise.all([api('GET', '/recordings'), api('GET', '/runners'), api('GET', '/jobs')]);
	} catch (e) {
		loadError = say(e);
	}
	const online = runners.some((r) => r.online);
	const lowDisk = online && runners.filter((r) => r.online).every((r) => r.low_disk);
	// Newest first: the runner lists Drive, but don't trust its order.
	const items = [...recs.items].sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
	// The recordings come from a folder on the church computer, or from Drive when it is set up that way.
	const local = items.length ? items[0].kind === 'local' : false;
	const place = local ? 'the church computer' : 'Drive';

	let option = items.length ? 'newest' : 'upload';
	let busy = false;

	const title = h('input', { type: 'text', id: 'title', maxlength: 200, autocomplete: 'off' });
	const date = h('input', { type: 'date', id: 'date' });
	const ytUrl = h('input', { type: 'url', id: 'yt', placeholder: 'https://www.youtube.com/watch?v=…', autocomplete: 'off' });
	const file = h('input', { type: 'file', id: 'file', accept: '.mp4,.mov,.m4v,.mkv,video/mp4,video/quicktime' });
	const pickSel = h('select', { id: 'other', 'aria-label': local ? 'Recording on the church computer' : 'Recording on Drive' }, items.map((it, i) => h('option', { value: it.id, text: `${it.name}${it.size ? ' · ' + fmtSize(it.size) : ''}` + (i === 0 ? ' (newest)' : '') })));
	const err = h('p', { class: 'warnline', role: 'alert' });
	const go = h('button', { type: 'button', class: 'btn primary' }, 'Next: get the English ready', icon('arrow', 18));
	const upBar = progressBar(0);
	const upText = h('p', { class: 'hint', 'aria-live': 'polite' });
	const upCancel = h('button', { type: 'button', class: 'btn small ghost' }, 'Cancel upload');
	const upBox = h('div', { class: 'opt', hidden: true }, upBar, h('div', { class: 'row' }, upText, upCancel));

	const driveItem = () => (option === 'newest' ? items[0] : items.find((i) => i.id === pickSel.value));
	function suggest() {
		const it = driveItem();
		if (option === 'newest' || option === 'drive') {
			if (it) {
				title.value = stripExt(it.name);
				date.value = isoDay(it.modified);
			}
		} else if (option === 'upload') {
			const f = file.files[0];
			title.value = f ? stripExt(f.name) : '';
			date.value = f?.lastModified ? new Date(f.lastModified).toLocaleDateString('en-CA') : '';
		} else {
			title.value = title.value || `Sunday service`;
			date.value = date.value || '';
		}
	}

	const opts = {
		drive: h('div', { class: 'opt', hidden: true }, h('label', { class: 'field', for: 'other' }, 'Recording', pickSel)),
		upload: h('div', { class: 'opt', hidden: true }, h('label', { class: 'field', for: 'file' }, 'Video file', file), upBox),
		youtube: h('div', { class: 'opt', hidden: true }, h('label', { class: 'field', for: 'yt' }, 'YouTube link', ytUrl), h('p', { class: 'hint', text: 'It can fail if YouTube refuses the church computer. An upload or a recording on the church computer is more reliable.' })),
	};

	const newest = items[0];
	const cardsDef = [
		['newest', newest ? newest.name : 'Newest recording on the church computer', newest ? `${local ? 'Saved on the church computer' + (recs.folder ? ' in ' + recs.folder : '') : 'Stream recording on the HBC Media drive'}${newest.size ? ' · ' + fmtSize(newest.size) : ''}${newest.duration ? ' · ' + fmtLong(newest.duration) : ''}${newest.modified ? ' · ' + fmtDate(isoDay(newest.modified)) : ''}` : `Nothing found yet. The church computer looks in ${recs.folder || 'its recordings folder'} while it is on.`, newest ? 'Newest' : null, !newest],
		['drive', `Another recording on ${place}`, items.length > 1 ? (local ? 'Pick any video in the recordings folder' : 'Pick any video in the shared drive') : 'No other recordings found', null, items.length < 2],
		['upload', 'Upload a video file', 'MP4 or MOV, for example one downloaded from YouTube Studio', null, false],
		['youtube', 'A YouTube link from our channel', 'Fetched by the church computer, so it needs to be switched on', null, false],
	];
	const cards = cardsDef.map(([id, name, meta, badge, off]) => {
		const input = h('input', { type: 'radio', name: 'src', value: id, disabled: off || undefined, checked: id === option || undefined });
		input.addEventListener('change', () => select(id));
		return h('label', { class: 'card' + (off ? ' off' : '') }, input, h('span', { class: 'dot' }), h('span', { class: 'txt' }, h('b', { text: name }), h('span', { text: meta })), badge ? h('span', { class: 'badge', text: badge }) : null);
	});
	function select(id) {
		option = id;
		for (const [k, el] of Object.entries(opts)) el.hidden = k !== (id === 'newest' ? 'none' : id);
		suggest();
		err.textContent = '';
	}
	pickSel.addEventListener('change', suggest);
	file.addEventListener('change', suggest);

	upCancel.addEventListener('click', () => {
		if (confirm('Stop this upload? What has been sent so far is thrown away.')) currentUpload()?.cancel();
	});

	go.addEventListener('click', async () => {
		if (busy) return;
		err.textContent = '';
		const t = title.value.trim();
		const d = date.value || undefined;
		if (!t) return void (err.textContent = 'Give it a name first, so you can find it again.');
		let source;
		if (option === 'newest' || option === 'drive') {
			const it = driveItem();
			if (!it) return void (err.textContent = 'Choose a recording.');
			source = { kind: it.kind === 'local' ? 'local' : 'drive', id: it.id };
		} else if (option === 'youtube') {
			const m = YT.exec(ytUrl.value.trim()) || (/^[A-Za-z0-9_-]{11}$/.test(ytUrl.value.trim()) ? [0, ytUrl.value.trim()] : null);
			if (!m) return void (err.textContent = "That doesn't look like a YouTube video link.");
			source = { kind: 'youtube', id: m[1] };
		} else {
			const f = file.files[0];
			if (!f) return void (err.textContent = 'Choose a video file.');
			if (!VIDEO_EXT.test(f.name)) return void (err.textContent = 'MP4 or MOV files only.');
			if (f.size > 8 * 1024 ** 3) return void (err.textContent = 'Files can be up to 8 GB.');
			return doUpload(f, t, d);
		}
		busy = true;
		go.disabled = true;
		try {
			const { job } = await api('POST', '/jobs', { source, title: t, date: d });
			ctx.go(`#/job/${job.id}`);
		} catch (e) {
			err.textContent = say(e);
			busy = false;
			go.disabled = false;
		}
	});

	function showUpload(u) {
		setProgress(upBar, u.p);
		upText.textContent = `${Math.round(u.p * 100)}% · ${fmtSize(u.size * u.p)} of ${fmtSize(u.size)}${u.parts > 1 ? ` · piece ${Math.min(u.done + 1, u.parts)} of ${u.parts}` : ''}. You can look around; keep this tab open.`;
	}
	function lockForUpload(u) {
		busy = true;
		go.disabled = true;
		file.disabled = true;
		upBox.hidden = false;
		showUpload(u);
	}
	// Follow the upload held at app level. It carries on when this screen is gone.
	function follow(u) {
		if (!u || !busy) return;
		if (u.status === 'running') return showUpload(u);
		busy = false;
		go.disabled = false;
		file.disabled = false;
		upBox.hidden = true;
		dismissUpload(u);
		if (u.status === 'done') ctx.go(`#/job/${u.job.id}`);
		else if (u.status === 'cancelled') toast('Upload cancelled.');
		else err.textContent = say(u.error) + ' The upload was cancelled; you can start it again.';
	}
	const unsub = onUpload(follow);

	function doUpload(f, t, d) {
		let u;
		try {
			u = beginUpload(f, { title: t, date: d });
		} catch {
			err.textContent = 'An upload is already running. Wait for it to finish, or cancel it first.';
			return;
		}
		lockForUpload(u);
		upText.textContent = 'Starting…';
	}

	const runnerPill = h(
		'p',
		{ class: 'status', role: 'status' },
		h('span', { class: 'dotlive' + (online ? '' : ' off') }),
		!online ? 'The church computer is off' : lowDisk ? 'The church computer is on, but low on disk' : 'The church computer is on',
	);
	const runnerNote = lowDisk
		? h('p', { class: 'hint', text: 'It is nearly out of disk space, so new videos wait until space is cleared. Nothing is lost.' })
		: online
			? null
			: h('p', { class: 'hint', text: 'Recordings, uploads and YouTube links all wait for it. Pick one anyway: it starts by itself once the computer is switched on.' });

	const recent = jobs.length
		? h(
				'section',
				{ class: 'panel', 'aria-labelledby': 'recent' },
				h('h2', { id: 'recent', text: 'Your recent videos' }),
				h(
					'ul',
					{ class: 'recent' },
					jobs.map((j) => {
						const href = j.state === 'uploading' ? null : `#/job/${j.id}`;
						const sub = [j.date ? fmtDate(j.date) : null, j.purged_at ? purgedWords(j) : STATE_WORDS[j.state] || j.state, !j.purged_at && !['done', 'failed', 'uploading'].includes(j.state) && wholeJob(j) != null ? `${Math.round(wholeJob(j) * 100)}% done` : null].filter(Boolean).join(' · ');
						return h(
							'li',
							{},
							h('div', { class: 't' }, h('b', { text: j.title }), h('span', { text: sub })),
							j.purged_at ? h('span', { class: 'badge', text: 'Text deleted' }) : null,
							j.state === 'failed' && !j.purged_at ? h('span', { class: 'badge red', text: 'Stopped' }) : null,
							j.state === 'done' && !j.purged_at ? h('span', { class: 'badge ok', text: 'Done' }) : null,
							href ? h('a', { class: 'btn small', href, 'aria-label': `Open ${j.title}` }, j.state === 'done' || j.purged_at ? 'Open' : 'Continue') : null,
						);
					}),
				),
			)
		: null;

	root.replaceChildren(
		h(
			'div',
			{ class: 'view' },
			h('section', { class: 'intro' }, h('h1', { text: 'Which service?' }), h('p', { text: "Start from the recording the streaming computer saved: it's sharper than YouTube's copy and there's nothing to download. Subtitles are usually ready within an hour or two, including your checks." })),
			loadError ? h('div', { class: 'note problem', role: 'alert', text: loadError }) : null,
			h(
				'div',
				{ class: 'cols' },
				h(
					'div',
					{ class: 'main' },
					h('section', { 'aria-labelledby': 'src' }, h('h2', { id: 'src', text: 'Video', style: { marginBottom: '12px' } }), h('div', { class: 'cards', role: 'radiogroup', 'aria-labelledby': 'src' }, cards[0], cards[1], opts.drive, cards[2], opts.upload, cards[3], opts.youtube)),
					h(
						'section',
						{ class: 'panel', 'aria-labelledby': 'about' },
						h('h2', { id: 'about', text: 'Name it' }),
						h('div', { class: 'ends' }, h('label', { class: 'field', for: 'title' }, 'Name', title), h('label', { class: 'field', for: 'date' }, 'Service date (used in the file name)', date)),
					),
				),
				h(
					'aside',
					{},
					h('section', { class: 'well', 'aria-label': 'The church computer' }, runnerPill, runnerNote, h('p', { class: 'hint', text: 'The English transcript is ready in about 5 minutes once it starts. Then you pick where the sermon starts and ends.' }), h('p', { class: 'hint' }, h('a', { href: '#/setup' }, 'Set up the church computer'))),
					err,
					go,
				),
			),
			recent,
		),
	);
	// Back on this screen while an upload runs: pick its progress up again.
	const running = currentUpload();
	if (running?.status === 'running') {
		option = 'upload';
		for (const c of root.querySelectorAll('input[name=src]')) c.checked = c.value === 'upload';
		lockForUpload(running);
	}
	select(option);
	if (running?.status === 'running') {
		title.value = running.title;
		date.value = running.date || '';
	}

	return {
		destroy() {
			unsub();
		},
	};
}
