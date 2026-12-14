// Step 4: check and send, then progress, then the finished video (links, restyle, publish tracks).
import { api, say, artifact, loadSentences, textHash, normText } from './api.js';
import { h, fmt, fmtSize, clock, toast, progressBar, setProgress, runnerNote, failedCard, deleteNowControl, RETENTION_NOTE, workLog, wholeJob } from './ui.js';
import { createStyleEditor, LANGS } from './look.js';
import { choicePanel } from './english.js';

const LANG_NAME = { fa: 'Farsi', zh: 'Traditional Chinese' };
const load = (k, d) => {
	try {
		return JSON.parse(localStorage.getItem(k)) ?? d;
	} catch {
		return d;
	}
};

export async function mountSend(root, ctx) {
	const st = ctx.job.state;
	if (st === 'check') return check(root, ctx);
	if (st === 'done') return done(root, ctx);
	return progress(root, ctx);
}

// ------------------------------------------------------------------ helpers

/** The QA lines look like "#12 345.6s fa 40 chars wide: …". Turn them into plain reasons. */
function plainReason(msg) {
	if (/empty line/.test(msg)) return 'Empty line';
	if (/overlaps/.test(msg)) return 'Overlaps the line before';
	if (/only [\d.]+s on screen/.test(msg)) return 'On screen only briefly';
	if (/chars wide/.test(msg)) return 'Too long for one line';
	if (/chars\/s/.test(msg)) return 'Reads too fast';
	if (/Simplified/.test(msg)) return 'May have Simplified characters';
	if (/^fa /.test(msg)) return 'Farsi text problem';
	return msg.length > 50 ? msg.slice(0, 48) + '…' : msg;
}

function qaFlags(qa, speech) {
	const byTime = (t) => {
		let best = null;
		let d = Infinity;
		for (const s of speech) {
			const gap = t >= s.start - 0.5 && t <= s.end + 0.5 ? 0 : Math.min(Math.abs(t - s.start), Math.abs(t - s.end));
			if (gap < d) (d = gap), (best = s);
		}
		return d < 10 ? best : null;
	};
	const flags = new Map(); // sid -> [{reason, problem}]
	const general = [];
	const add = (list, problem) => {
		for (const str of list || []) {
			const m = /^#\d+ ([\d.]+)s (.*)$/.exec(str);
			const s = m ? byTime(Number(m[1])) : null;
			if (!s) {
				general.push(/^sync:/.test(str) ? `The subtitles may be a little out of step with the speech: ${str.replace(/^sync: /, '')}` : str);
				continue;
			}
			const reason = plainReason(m[2]);
			const cur = flags.get(s.sid) || [];
			if (!cur.some((f) => f.reason === reason)) cur.push({ reason, problem });
			flags.set(s.sid, cur);
		}
	};
	add(qa?.issues, true);
	add(qa?.warnings, false);
	return { flags, general };
}

function srtFor(job, sentences, lang) {
	const t0 = job.span_start ?? 0;
	const t1 = job.span_end ?? Infinity;
	const ts = (t) => {
		const ms = Math.round(Math.max(0, t - t0) * 1000);
		const p = (n, w = 2) => String(n).padStart(w, '0');
		return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
	};
	const rows = sentences.filter((s) => s.kind === 'speech' && s.end > t0 && s.start < t1 && s.tr?.[lang]?.text && !s.tr[lang].stale);
	return rows.map((s, i) => `${i + 1}\n${ts(s.start)} --> ${ts(s.end)}\n${s.tr[lang].text}\n`).join('\n');
}

/** Per-language .srt downloads, built here from the current text. Times match the cut video. */
function srtLinks(job) {
	const box = h('div', { class: 'row' });
	for (const lang of job.langs || []) {
		const b = h('button', { type: 'button', class: 'link' }, `${LANG_NAME[lang]} (.srt)`);
		b.addEventListener('click', async () => {
			b.disabled = true;
			try {
				const { sentences } = await loadSentences(job.id);
				const text = srtFor(job, sentences, lang);
				if (!text) return toast('Nothing to save yet for that language.', true);
				const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
				const a = h('a', { href: url, download: `${job.title.replace(/[^\w.-]+/g, '-')}-${lang === 'zh' ? 'zh-Hant' : 'fa'}.srt` });
				document.body.append(a);
				a.click();
				a.remove();
				setTimeout(() => URL.revokeObjectURL(url), 5000);
			} catch (e) {
				toast(say(e), true);
			} finally {
				b.disabled = false;
			}
		});
		box.append(b);
	}
	return box;
}

const driveWhere = (ref) => String(ref || '').replace(/^[A-Za-z0-9_.-]+:/, '').split('/').filter(Boolean).join(' › ');

// ------------------------------------------------------------------ check

async function check(root, ctx) {
	const job = ctx.job;
	const id = job.id;
	const t0 = job.span_start ?? 0;
	const t1 = job.span_end ?? job.duration ?? 0;
	const langs = job.langs || [];
	root.replaceChildren(h('div', { class: 'intro' }, h('p', { class: 'muted', text: 'Loading the translation…' })));
	let sentences;
	try {
		sentences = (await loadSentences(id)).sentences;
	} catch (e) {
		root.replaceChildren(h('div', { class: 'note problem', role: 'alert', text: say(e) }));
		return {};
	}
	const speech = () => sentences.filter((s) => s.kind === 'speech' && s.end > t0 && s.start < t1);
	const dismissed = new Set(load(`hb-dismissed:${id}`, []));
	const { flags, general } = qaFlags(job.data?.qa, speech());
	const notes = new Map();
	let showAll = false;
	let editing = null; // `${sid}:${lang}`
	let choosing = null; // { sid, lang, status: 'loading' | 'ready' | 'error', data, problem, message } — the open "choices" row
	const kept = new Set(load(`hb-kept-tr:${id}`, [])); // lines whose check flags were answered with "Keep as it is"
	const dirOf = (lang) => (lang === 'fa' ? 'rtl' : 'ltr');
	const langTag = (lang) => (lang === 'zh' ? 'zh-Hant' : 'fa');

	const reasonsOf = (s) => {
		const out = kept.has(s.sid) ? [] : [...(flags.get(s.sid) || [])];
		for (const lang of langs) {
			const tr = s.tr?.[lang];
			if (!tr) out.push({ reason: `No ${LANG_NAME[lang]} translation yet — please type one`, problem: true, lang });
			else if (tr.stale) out.push({ reason: `${LANG_NAME[lang]} is for older English`, problem: true, lang });
		}
		// Only what still needs a person (0.5.1: the AI's own fixes and "fine as heard" lines do not).
		const d = s.suggest?.decision;
		if (s.suggest && s.text === s.base && !dismissed.has(s.sid) && (!d || d === 'ask' || d === 'unchecked') && !out.length) out.push({ reason: 'Unsure', problem: false });
		return out;
	};
	const worth = () => speech().filter((s) => reasonsOf(s).length);
	/** Where ready-made choices can be asked for: language -> the reason to send. A line's own-language reason wins; a general one (too long, reads too fast) applies to every language. "Unsure" is about the English only. */
	const choiceTargets = (s) => {
		const rs = reasonsOf(s).filter((r) => r.reason !== 'Unsure');
		const out = new Map();
		for (const lang of langs) {
			const r = rs.find((x) => x.lang === lang) || rs.find((x) => !x.lang);
			if (r) out.set(lang, r.reason);
		}
		return out;
	};

	// ---- table
	const tbody = h('tbody');
	const heading = h('h2');
	const toggle = h('button', { type: 'button', class: 'link' });
	toggle.addEventListener('click', () => {
		showAll = !showAll;
		drawTable();
	});

	function cell(s, lang) {
		const tr = s.tr?.[lang];
		const td = h('td', { lang: lang === 'zh' ? 'zh-Hant' : 'fa', dir: lang === 'fa' ? 'rtl' : 'ltr' });
		const key = `${s.sid}:${lang}`;
		if (editing === key) {
			const ta = h('textarea', { rows: 2, lang: td.lang, dir: td.dir, 'aria-label': `${LANG_NAME[lang]} for the line at ${fmt(s.start - t0)}` });
			ta.value = tr?.text ?? '';
			const stop = () => ((editing = null), drawTable());
			ta.addEventListener('keydown', (e) => {
				if (e.key === 'Escape') stop();
				else if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), save(s, lang, ta.value));
			});
			td.append(ta, h('div', { class: 'row', style: { marginTop: '8px', direction: 'ltr' } }, h('button', { type: 'button', class: 'btn small solid', onclick: () => save(s, lang, ta.value) }, 'Save'), h('button', { type: 'button', class: 'btn small ghost', onclick: stop }, 'Cancel')));
			queueMicrotask(() => ta.focus());
			return td;
		}
		// A line the model never translated (0.5.2): a person types the first one; Send waits for it.
		if (!tr) td.append(h('button', { type: 'button', class: 'cell empty', 'aria-label': `Type the ${LANG_NAME[lang]} for the line at ${fmt(s.start - t0)}`, onclick: () => ((editing = key), drawTable()) }, `Type the ${LANG_NAME[lang]}`));
		else td.append(h('button', { type: 'button', class: 'cell', lang: td.lang, 'aria-label': `Edit the ${LANG_NAME[lang]} for the line at ${fmt(s.start - t0)}`, onclick: () => ((editing = key), drawTable()) }, tr.text));
		return td;
	}

	async function save(s, lang, text) {
		const t = normText(text);
		const tr = s.tr?.[lang] || null;
		if (!t) {
			notes.set(s.sid, "A line can't be empty.");
			drawTable();
			return false;
		}
		if (t !== tr?.text) {
			try {
				const r = await api('POST', `/jobs/${id}/edits`, { edits: [{ sid: s.sid, field: lang, text: t, base_hash: tr ? tr.hash : '', en_hash: s.hash }] });
				if (r.conflicts.length) {
					const cur = r.conflicts[0].current;
					if (cur && tr) Object.assign(tr, { text: cur.text, hash: cur.hash, stale: false });
					try {
						// Refresh the whole line (base, English, stale flag) so the flags match what is shown.
						const fresh = (await loadSentences(id)).sentences.find((x) => x.sid === s.sid);
						if (fresh) Object.assign(s, fresh);
					} catch {
						// keep what the conflict gave us
					}
					notes.set(s.sid, 'This line was changed just now by someone else. Their version is shown; yours was not saved.');
					drawTable();
					return false;
				} else {
					s.tr = s.tr || {};
					s.tr[lang] = Object.assign(tr || {}, { text: t, hash: await textHash(t), stale: false });
					notes.delete(s.sid);
				}
			} catch (e) {
				notes.set(s.sid, say(e));
				if (e.code === 'locked' || e.code === 'wrong_state') ctx.refresh().catch(() => {});
				drawTable();
				return false;
			}
		}
		editing = null;
		drawTable();
		return true;
	}

	// ---- ready-made choices (0.6): the Worker's AI writes 2-3 whole candidate lines for one line and language
	const choiceKey = (sid, lang) => `${sid}:${lang}`;
	const isChoosing = (s, lang) => choosing?.sid === s.sid && choosing.lang === lang;
	/** The next line after this one that has something to choose, as { sid, lang }. */
	function nextChoice(s) {
		for (const x of worth()) {
			if (x.start <= s.start || x.sid === s.sid) continue;
			const lang = [...choiceTargets(x).keys()][0];
			if (lang) return { sid: x.sid, lang };
		}
		return null;
	}
	/** Put focus on a line's "Show choices" button (or its open panel), scrolled into view. */
	function focusChoice(at) {
		if (!at) return;
		const el = tbody.querySelector(`[data-choose="${at.sid}:${at.lang}"]`);
		el?.focus({ preventScroll: true });
		el?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
	}
	async function showChoices(s, lang, problem) {
		if (isChoosing(s, lang)) return closeChoices(s, lang);
		choosing = { sid: s.sid, lang, status: 'loading', problem };
		const mine = choosing;
		drawTable();
		try {
			const data = await api('POST', `/jobs/${id}/options`, { sid: s.sid, lang, problem });
			if (choosing !== mine) return; // closed or moved elsewhere meanwhile
			Object.assign(mine, { status: 'ready', data });
		} catch (e) {
			if (choosing !== mine) return;
			Object.assign(mine, { status: 'error', message: say(e) });
			if (e.code === 'wrong_state' || e.code === 'locked') ctx.refresh().catch(() => {});
		}
		drawTable();
		tbody.querySelector('.choices')?.focus({ preventScroll: true });
	}
	function closeChoices(s, lang) {
		choosing = null;
		drawTable();
		focusChoice({ sid: s.sid, lang });
	}
	async function pickChoice(s, lang, text) {
		const after = nextChoice(s);
		if (!(await save(s, lang, text))) return; // save() shows why; the panel is still open
		choosing = null;
		drawTable();
		focusChoice(after);
	}
	function keepChoice(s, lang) {
		const after = nextChoice(s);
		// Only the AI's own flags are answered by "keep": a missing or out-of-date translation still needs a person.
		if (!reasonsOf(s).some((r) => r.lang)) {
			kept.add(s.sid);
			localStorage.setItem(`hb-kept-tr:${id}`, JSON.stringify([...kept]));
		}
		choosing = null;
		drawTable();
		focusChoice(after || { sid: s.sid, lang });
	}
	/** The row under a line that has its choices open. */
	function choicesRow(s) {
		const { lang, status, problem } = choosing;
		// "Keep as it is" is for the AI's own flags; a missing or out-of-date translation can only be answered, so it says Close.
		const canKeep = !!s.tr?.[lang] && !reasonsOf(s).some((r) => r.lang === lang);
		const td = h('td', { colspan: 3 + langs.length, class: 'choices-cell' });
		if (status === 'loading') td.append(h('p', { class: 'hint', role: 'status', text: 'Asking the AI for choices…' }));
		else if (status === 'error') td.append(h('p', { class: 'warnline', role: 'alert', text: choosing.message }), h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', onclick: () => ((choosing = null), showChoices(s, lang, problem)) }, 'Try again'), h('button', { type: 'button', class: 'btn small ghost', onclick: () => closeChoices(s, lang) }, 'Close')));
		else {
			const d = choosing.data;
			const name = LANG_NAME[lang];
			const side = (x, pos, label) => x && [{ pos, label: `${label} · English`, text: x.en, lang: 'en', dir: 'ltr' }, x.tr ? { pos, label: `${label} · ${name}`, text: x.tr, lang: langTag(lang), dir: dirOf(lang) } : null].filter(Boolean);
			const options = (d.options || []).filter((o) => typeof o === 'string' && o.trim() && o.trim() !== (d.current || '').trim());
			td.append(
				choicePanel({
					label: `Choices for the ${name} of the line at ${fmt(s.start - t0)}`,
					lines: [...(side(d.prev, 'before', 'Before') || []), { pos: 'before', label: 'English', text: d.line?.en ?? s.text, lang: 'en', dir: 'ltr', cls: 'strong' }, ...(side(d.next, 'after', 'After') || [])],
					current: { text: d.current ?? '', label: name, lang: langTag(lang), dir: dirOf(lang) },
					options,
					lang: langTag(lang),
					dir: dirOf(lang),
					reason: d.reason || problem,
					keepLabel: canKeep ? 'Keep as it is' : 'Close',
					onPick: (text) => pickChoice(s, lang, text),
					onKeep: () => (canKeep ? keepChoice(s, lang) : closeChoices(s, lang)),
					onType: () => ((choosing = null), (editing = choiceKey(s.sid, lang)), drawTable()),
					onClose: () => closeChoices(s, lang),
				}),
			);
		}
		return h('tr', { class: 'choices-row' }, td);
	}

	function drawTable() {
		const rows = showAll ? speech() : worth();
		const n = worth().length;
		heading.replaceChildren('Worth a second look', h('span', { text: `${n} of ${speech().length} lines` }));
		toggle.textContent = showAll ? `Only the ${n} lines worth a look` : 'See every line';
		tbody.replaceChildren(
			...rows.flatMap((s) => {
				const rs = reasonsOf(s);
				const targets = choiceTargets(s);
				const tr = h(
					'tr',
					{ class: rs.length && showAll ? 'hl' : '' },
					h('td', { class: 'time', text: fmt(s.start - t0) }),
					h('td', { lang: 'en' }, s.text, notes.has(s.sid) ? h('p', { class: 'warnline', role: 'alert', text: notes.get(s.sid) }) : null),
					...langs.map((l) => cell(s, l)),
					h(
						'td',
						{},
						h('div', { class: 'reasons' }, rs.map((r) => h('span', { class: 'tag' + (r.problem ? '' : ' check'), text: r.reason }))),
						[...targets].map(([lang, problem]) => {
							const open = isChoosing(s, lang);
							const busy = open && choosing.status === 'loading';
							const b = h('button', { type: 'button', class: 'link choose', 'data-choose': choiceKey(s.sid, lang), 'aria-expanded': String(open), 'aria-label': `${open ? 'Hide' : 'Show'} choices for the ${LANG_NAME[lang]} of the line at ${fmt(s.start - t0)}`, disabled: busy || undefined }, busy ? 'Asking the AI for choices…' : open ? 'Hide choices' : langs.length > 1 ? `Show choices (${LANG_NAME[lang]})` : 'Show choices');
							b.addEventListener('click', () => showChoices(s, lang, problem));
							return b;
						}),
					),
				);
				return choosing?.sid === s.sid ? [tr, choicesRow(s)] : [tr];
			}),
		);
		if (!rows.length) tbody.append(h('tr', {}, h('td', { colspan: 3 + langs.length, class: 'hint', text: 'Nothing was flagged. Open “See every line” to read it all.' })));
	}

	const table = h(
		'div',
		{ class: 'tablewrap' },
		h(
			'table',
			{ class: 't' },
			h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: 'Time' }), h('th', { scope: 'col', text: 'English' }), ...langs.map((l) => h('th', { scope: 'col', lang: l === 'zh' ? 'zh-Hant' : 'fa', text: LANGS[l].native })), h('th', { scope: 'col', text: 'Why' }))),
			tbody,
		),
	);

	// ---- timeline
	const fixesN = speech().filter((s) => s.text !== s.base).length;
	const tl = [
		['Recording found', clock(job.created_at), ''],
		['English checked', `${fixesN} ${fixesN === 1 ? 'fix' : 'fixes'}`, ''],
		['Translated', langs.map((l) => LANG_NAME[l]).join(' and '), ''],
		['Your check', 'Now', 'now'],
		['Video made', 'About 20 min after you send', 'next'],
	];
	const timeline = h('ol', { class: 'timeline', 'aria-label': 'Progress' }, tl.map(([a, b, c]) => h('li', { class: c, 'aria-current': c === 'now' ? 'step' : null }, (c ? '' : '✓ ') + a, h('span', { text: b }))));

	// ---- pictures
	const qa = job.data?.qa || {};
	const sheets = Array.from({ length: Math.min(qa.sheets || 0, 12) }, (_, i) => h('a', { href: artifact(id, `qa/sheet_${i + 1}.jpg`), target: '_blank', rel: 'noopener' }, h('img', { src: artifact(id, `qa/sheet_${i + 1}.jpg`), alt: `Contact sheet ${i + 1}: lines burned onto video frames`, loading: 'lazy' })));
	const pictures = h(
		'details',
		{ class: 'panel', open: true },
		h('summary', { class: 'big', text: 'Look at the pictures' }),
		h('p', { class: 'sub', style: { margin: '12px 0' }, text: 'A computer can’t see whether a subtitle covers a face, a camera box or the English already on screen. Take a quick look.' }),
		h('video', { class: 'clip', controls: true, preload: 'metadata', src: artifact(id, 'previews/test-720p.mp4'), 'aria-label': 'A 20-second test clip with the subtitles burned in' }),
		sheets.length ? h('div', { class: 'sheets', style: { marginTop: '12px' } }, sheets) : null,
	);

	// ---- send
	const err = h('p', { class: 'warnline', role: 'alert' });
	const send = h('button', { type: 'button', class: 'btn primary' }, 'Make the video and send');
	async function go(btn, call) {
		btn.disabled = true;
		err.textContent = '';
		try {
			ctx.setJob((await call()).job);
		} catch (e) {
			btn.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state' || e.code === 'locked') ctx.refresh().catch(() => {});
		}
	}
	send.addEventListener('click', () => go(send, () => api('POST', `/jobs/${id}/advance`, { from: 'check' })));

	// ---- restyle
	const ed = createStyleEditor({ job, style: job.style, fixedLangs: langs });
	const restyle = h('button', { type: 'button', class: 'btn solid' }, 'Make the video in this style');
	restyle.addEventListener('click', () => go(restyle, () => api('POST', `/jobs/${id}/restyle`, { style: ed.getStyle() })));

	const problems = (qa.issues || []).length;
	const driveOn = (ctx.delivers || []).includes('drive');
	const localOn = !(ctx.delivers || []).length || ctx.delivers.includes('local'); // nobody online: the default
	const r2On = (ctx.delivers || []).includes('r2');
	root.replaceChildren(
		...[
		h('section', { class: 'intro' }, h('h1', { text: 'Check and send' }), h('p', { text: 'The translation is done. Glance at the lines the AI was unsure of, choose where the video goes, and we’ll make it.' })),
		timeline,
		job.error && job.failed_stage === 'rendering' ? h('div', { class: 'note problem', role: 'alert' }, h('div', { class: 'grow' }, h('b', { text: 'The last try at making the video stopped.' }), h('span', { class: 'small', text: job.error }), h('span', { text: 'If the text is the cause, fix it below. Then send again.' }))) : null,
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				h('section', { 'aria-labelledby': 'chk', class: 'panel' }, h('div', { class: 'headrow' }, h('div', { class: 'grow', id: 'chk' }, heading), toggle), general.length ? h('div', { class: 'note' }, h('div', { class: 'grow' }, general.slice(0, 5).map((g) => h('span', { text: g })))) : null, table),
				pictures,
				h('details', { class: 'panel' }, h('summary', { class: 'big', text: 'Change how the subtitles look' }), h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', marginTop: '16px' } }, ed.preview, ed.cards, h('div', { class: 'row' }, restyle, h('span', { class: 'hint', text: 'This makes the video straight away, like “Make the video and send”.' })))),
			),
			h(
				'aside',
				{},
				h('h2', { text: 'Where should it go?' }),
					// Where it goes is set up on the church computer, so these rows show what is on (the runner
					// reports it). They are not switches. Download from this page is the default.
					h('section', { class: 'dest', 'aria-labelledby': 'lc' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: localOn, disabled: true }), h('span', {}, h('b', { id: 'lc', text: 'Saved on the church computer' }), h('span', { class: 'hint', text: localOn ? `A video file with the subtitles burned in, saved in ${ctx.localDir ? 'the folder ' + ctx.localDir : 'the Subtitled Sermons folder in Movies'} on the church computer. Nothing is uploaded anywhere.` : 'Not switched on at the church computer.' })))),
						r2On ? h('section', { class: 'dest', 'aria-labelledby': 'gd' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: true, disabled: true }), h('span', {}, h('b', { id: 'gd', text: 'Download from this page' }), h('span', { class: 'hint', text: 'Also kept on this website, so you can download it here. Only people signed in to this site can get it.' })))) : null,
					driveOn ? h('section', { class: 'dest', 'aria-labelledby': 'dv' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: true, disabled: true }), h('span', {}, h('b', { id: 'dv', text: 'Google Drive' }), h('span', { class: 'hint', text: 'Also copied to the church’s Translated Sermons folder in Google Drive.' })))) : null,
				h(
					'section',
					{ class: 'dest', 'aria-labelledby': 'yt' },
					h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: job.source_kind === 'youtube', disabled: true }), h('span', {}, h('b', { id: 'yt', text: 'Subtitle tracks on YouTube' }), h('span', { class: 'hint', text: job.source_kind === 'youtube' ? 'Added to the YouTube video as drafts: nothing is public until you publish them. Viewers pick one language with the CC button, one at a time, in YouTube’s own style.' : 'Only for videos that came from a YouTube link. A recording’s timing may not match the copy on YouTube.' }))),
				),
				problems ? h('div', { class: 'note' }, h('span', { text: `The last check found ${problems} ${problems === 1 ? 'problem' : 'problems'}. If one is still there when the video is made, it comes back here.` })) : null,
				err,
				send,
				h('div', { class: 'hint' }, 'Subtitle files you can keep: ', srtLinks(job)),
				h('p', { class: 'hint', text: 'Times in the files start at the beginning of the sermon, like the video.' }),
			),
		),
		].filter(Boolean),
	);
	drawTable();
	return {};
}

// ------------------------------------------------------------------ progress

const SEND_STAGES = [
	['rendering', 'Making the video', 'About 10 minutes for a long sermon. The church computer burns the subtitles in.'],
	['delivering', 'Saving it', 'Saving the video on the church computer. The copy is checked against the original before it gets its final name.'],
	['publishing', 'Publishing the tracks', 'Making the YouTube subtitle tracks public.'],
];

function progress(root, ctx) {
	const bar = progressBar(null);
	const log = workLog(ctx);
	const stages = h('ol', { class: 'stages', 'aria-label': 'Progress' });
	const head = h('h2');
	const sub = h('p', { class: 'sub' });
	const note = h('div');
	const fail = h('div');
	function draw() {
		const job = ctx.job;
		const failed = job.state === 'failed';
		const state = failed ? job.failed_stage : job.state;
		const shown = state === 'publishing' ? SEND_STAGES.slice(2) : SEND_STAGES.slice(0, 2);
		const at = Math.max(0, shown.findIndex((s) => s[0] === state));
		stages.replaceChildren(...shown.map(([, label], i) => h('li', { class: i < at ? 'done' : i === at && !failed ? 'now' : '' }, h('span', { class: 'mk', text: i < at ? '✓' : '' }), label)));
		head.textContent = failed ? 'Stopped' : shown[at][1];
		sub.textContent = shown[at][2];
		bar.hidden = failed;
		setProgress(bar, wholeJob(job));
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
		h('section', { class: 'intro' }, h('h1', { text: 'Making your video' }), h('p', { text: "You can leave this page. It keeps going, and you'll find this under “Your recent videos” on the first page." })),
		h('div', { class: 'cols' }, h('div', { class: 'main' }, h('section', { class: 'panel', 'aria-live': 'polite' }, head, sub, bar, log.live, stages, log.heard, note, fail), log.box)),
	);
	draw();
	return { update: draw };
}

// ------------------------------------------------------------------ done

function done(root, ctx) {
	const job = ctx.job;
	const id = job.id;
	const d = job.data?.delivered || {};
	const published = new Set(job.data?.published_tracks || []);
	const langs = job.langs || [];
	const tracks = langs.filter((l) => d[`yt_${l}`]);
	const allPublished = tracks.length > 0 && tracks.every((l) => published.has(d[`yt_${l}`]));

	const err = h('p', { class: 'warnline', role: 'alert' });
	const where = d.drive ? driveWhere(d.drive) : null;
	// A file saved on the church computer: the folder and the name, as the runner reported them.
	const localPath = typeof d.local === 'string' ? d.local : null;
	const localName = localPath ? localPath.split('/').pop() : null;
	const localFolder = localPath ? localPath.slice(0, localPath.length - localName.length).replace(/\/$/, '') || '/' : null;
	const copy = h('button', { type: 'button', class: 'btn small' }, 'Copy name');
	copy.addEventListener('click', async () => {
		try {
			await navigator.clipboard.writeText(where.split(' › ').pop());
			toast('Copied the file name.');
		} catch {
			toast('Could not copy. Select the name and copy it.', true);
		}
	});

	const publishBox = h('div', { class: 'row' });
	function drawPublish(confirming) {
		if (!tracks.length) return publishBox.replaceChildren();
		if (allPublished) return publishBox.replaceChildren(h('span', { class: 'badge ok', text: 'Published' }));
		if (!confirming) {
			return publishBox.replaceChildren(h('span', { class: 'badge', text: 'Draft: only your team can see it' }), h('button', { type: 'button', class: 'btn', onclick: () => drawPublish(true) }, 'Publish tracks'));
		}
		const yes = h('button', { type: 'button', class: 'btn solid' }, 'Yes, publish');
		yes.addEventListener('click', async () => {
			yes.disabled = true;
			try {
				ctx.setJob((await api('POST', `/jobs/${id}/publish-tracks`)).job);
			} catch (e) {
				yes.disabled = false;
				err.textContent = say(e);
			}
		});
		publishBox.replaceChildren(h('span', { class: 'sub', text: 'Anyone watching the video can then turn them on.' }), yes, h('button', { type: 'button', class: 'btn ghost', onclick: () => drawPublish(false) }, 'Not yet'));
	}
	drawPublish(false);
	// The stored video: download it here; delete it when it is no longer wanted (it is kept until then).
	const videoPanel = h('section', { class: 'panel', 'aria-labelledby': 'dl' });
	let video = ctx.video;
	function drawVideo(confirming) {
		videoPanel.hidden = !video && (!!d.drive || !!localPath) && !d.r2; // saved elsewhere: nothing stored here
		const kids = [h('h2', { id: 'dl', text: 'Download video' })];
		if (!video) {
			kids.push(h('p', { class: 'sub', text: d.r2 ? 'This video was deleted from this page. To get it again, change the style below and make it again.' : 'No video is stored on this page for this job.' }));
			return videoPanel.replaceChildren(...kids);
		}
		const gone = h('button', { type: 'button', class: 'btn ghost', onclick: () => drawVideo(true) }, 'Delete video');
		const yes = h('button', { type: 'button', class: 'btn solid' }, 'Yes, delete it');
		yes.addEventListener('click', async () => {
			yes.disabled = true;
			try {
				await api('DELETE', `/jobs/${id}/video`);
				video = null;
				drawVideo(false);
			} catch (e) {
				yes.disabled = false;
				err.textContent = say(e);
			}
		});
		kids.push(
			h('div', { class: 'copyline' }, h('code', { text: video.name }), video.size ? h('span', { class: 'muted', text: fmtSize(video.size) }) : null),
			confirming
				? h('div', { class: 'row' }, h('span', { class: 'sub', text: 'This removes the file from this page. It can be made again.' }), yes, h('button', { type: 'button', class: 'btn ghost', onclick: () => drawVideo(false) }, 'Keep it'))
				: h('div', { class: 'row' }, h('a', { class: 'btn primary', href: artifact(id, video.key), download: video.name }, 'Download video'), gone),
			h('p', { class: 'hint', text: 'The subtitles are burned in, so it plays anywhere. It stays here until you delete it, and only people signed in to this site can download it.' }),
		);
		videoPanel.replaceChildren(...kids);
	}
	drawVideo(false);


	const ed = createStyleEditor({ job, style: job.style, fixedLangs: langs });
	const again = h('button', { type: 'button', class: 'btn solid' }, 'Make it again in this style');
	again.addEventListener('click', async () => {
		again.disabled = true;
		err.textContent = '';
		try {
			ctx.setJob((await api('POST', `/jobs/${id}/restyle`, { style: ed.getStyle() })).job);
		} catch (e) {
			again.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
		}
	});

	root.append(
		h('section', { class: 'intro' }, h('h1', { text: 'Your video is ready' }), h('p', { text: job.title })),
		h(
			'div',
			{ class: 'cols' },
			h(
				'div',
				{ class: 'main' },
				localPath
						? h(
								'section',
								{ class: 'panel', 'aria-labelledby': 'lcd' },
								h('h2', { id: 'lcd', text: 'Saved on the church computer' }),
								h('p', { class: 'hint', text: 'In the folder:' }),
								h('div', { class: 'copyline' }, h('code', { text: localFolder })),
								h('p', { class: 'hint', text: 'File name:' }),
								h('div', { class: 'copyline' }, h('code', { text: localName }), h('button', { type: 'button', class: 'btn small', onclick: async () => { try { await navigator.clipboard.writeText(localName); toast('Copied the file name.'); } catch { toast('Could not copy. Select the name and copy it.', true); } } }, 'Copy name')),
								h('p', { class: 'hint', text: 'The subtitles are burned in, so it plays anywhere. Nothing was uploaded: the file is only on the church computer.' }),
						  )
						: null,
					videoPanel,
					d.drive
						? h(
							'section',
							{ class: 'panel', 'aria-labelledby': 'dr' },
							h('h2', { id: 'dr', text: 'Google Drive' }),
							h('div', { class: 'copyline' }, h('code', { text: where }), copy),
							h('p', { class: 'hint', text: 'The subtitles are burned in, so it plays anywhere. Drive may take a few minutes to make it playable.' }),
					  )
					: null,
				job.source_kind === 'youtube'
					? h(
							'section',
							{ class: 'panel', 'aria-labelledby': 'ytt' },
							h('h2', { id: 'ytt', text: 'YouTube subtitle tracks' }),
							tracks.length ? h('ul', { class: 'fixes' }, tracks.map((l) => h('li', {}, h('span', { lang: l === 'zh' ? 'zh-Hant' : 'fa', text: LANGS[l].native }), h('span', { class: 'muted', text: LANG_NAME[l] }), h('span', { class: 'n', text: published.has(d[`yt_${l}`]) ? 'Published' : 'Draft' })))) : h('p', { class: 'sub', text: 'No tracks were added. YouTube may have refused them, or tracks are switched off on the church computer.' }),
							publishBox,
					  )
					: null,
				h('details', { class: 'panel' }, h('summary', { class: 'big', text: 'Change the style and make it again' }), h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', marginTop: '16px' } }, ed.preview, ed.cards, h('div', { class: 'row' }, again, h('span', { class: 'hint', text: 'No new translation. The new video is saved next to this one with a new number in its name.' })))),
			),
			h('aside', {}, err, h('section', { class: 'well' }, h('h2', { text: 'Privacy' }), h('p', { class: 'hint', text: RETENTION_NOTE }), deleteNowControl(job)), h('section', { class: 'well' }, h('h2', { text: 'Subtitle files' }), h('p', { class: 'hint', text: 'To keep or upload yourself. Times start at the beginning of the sermon, like the video.' }), srtLinks(job)), h('a', { class: 'btn primary', href: '#/' }, 'Start another video')),
		),
	);
	return {};
}
