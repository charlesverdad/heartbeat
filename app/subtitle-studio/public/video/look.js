// Step 3: languages and style, with a live preview over a saved frame. The same editor is
// used on the last page to restyle a finished video.
import { api, say, artifact } from './api.js';
import { h, icon, progressBar, setProgress, runnerNote, failedCard, workLog, wholeJob, machineLoader } from './ui.js';

export const LANGS = {
	fa: { native: 'فارسی', english: 'Farsi', dir: 'rtl', family: "Vazirmatn, 'Noto Sans Arabic', -apple-system, 'Segoe UI', sans-serif", weight: 600, bump: 4, text: 'عیسی به او گفت: «من قیامت و حیات هستم.»' },
	zh: { native: '繁體中文', english: 'Traditional Chinese', dir: 'ltr', family: "'Noto Sans TC', 'PingFang TC', -apple-system, sans-serif", weight: 500, bump: 0, text: '耶穌對她說：「復活在我，生命也在我。」' },
};
const SIZE = { M: 70, L: 90, XL: 112 };
const COLOR = { white: '#ffffff', yellow: '#ffe14d' };
const OUTLINE = '0 0 0.25cqw #000, 0 0 0.12cqw #000, 0 0.12cqw 0.3cqw rgba(0,0,0,.6)';
const DEFAULT = { size: 'L', look: 'outline', color: 'white' };
const HOUSE_KEY = 'hb-house-style';

const loadHouse = () => {
	try {
		const s = JSON.parse(localStorage.getItem(HOUSE_KEY));
		return s && s.subs ? s : null;
	} catch {
		return null;
	}
};

/** Fill in positions for a language set from a preset. */
function applyPreset(subs, preset, house) {
	const out = subs.map((s) => ({ ...s }));
	if (out.length === 2) {
		const [a, b] = out;
		if (preset === 'house') (a.pos = 'top'), (b.pos = 'bottom');
		if (preset === 'stacked') (a.pos = 'bottom'), (b.pos = 'bottom');
	} else out.forEach((s) => (s.pos = 'bottom'));
	// A saved house style overlays the shipped one, for the languages it knows.
	if (preset === 'house' && house) {
		for (const s of out) {
			const saved = house.subs.find((x) => x.lang === s.lang);
			if (saved) Object.assign(s, { size: saved.size, look: saved.look, color: saved.color }, out.length === 2 ? { pos: saved.pos } : {});
		}
	}
	return out;
}

/**
 * opts: { job, style (initial, may be null), fixedLangs? }.
 * Returns { preview, langs, cards, side, getStyle, onChange }.
 */
export function createStyleEditor({ job, style, fixedLangs, onChange }) {
	const house = loadHouse();
	let langs = fixedLangs || (style ? style.subs.map((s) => s.lang) : ['fa', 'zh']);
	let preset = style ? (style.layout === 'split' ? 'house' : style.layout === 'stacked' ? 'stacked' : 'custom') : 'house';
	let subs = style ? style.subs.map((s) => ({ ...s })) : applyPreset(langs.map((lang) => ({ lang, ...DEFAULT })), 'house', house);

	const dur = job.duration || 0;
	const mid = ((job.span_start ?? 0) + (job.span_end ?? dur)) / 2;
	const n = dur ? Math.min(12, Math.max(1, Math.round((mid / dur) * 13))) : 1;

	// ---- preview
	const top = h('div', { class: 'zone top' });
	const bottom = h('div', { class: 'zone bottom' });
	const img = h('img', { alt: '', src: artifact(job.id, `frames/${String(n).padStart(2, '0')}.jpg`) });
	img.addEventListener('error', () => img.remove()); // no saved frame: the dark placeholder stays
	const chip = h('span', { class: 'chip', text: 'Preview' });
	const preview = h('div', { class: 'shot', role: 'img', 'aria-label': 'Preview of the subtitles over the sermon video' }, img, top, bottom, chip);

	function drawPreview() {
		top.replaceChildren();
		bottom.replaceChildren();
		for (const s of subs) {
			const L = LANGS[s.lang];
			const p = h('p', { lang: s.lang === 'zh' ? 'zh-Hant' : 'fa', dir: L.dir, text: L.text });
			const st = p.style;
			st.fontFamily = L.family;
			st.fontWeight = String(L.weight);
			st.fontSize = `${(((SIZE[s.size] + L.bump) / 1920) * 100).toFixed(2)}cqw`;
			st.color = COLOR[s.color];
			if (s.look === 'box') {
				st.background = 'rgba(0,0,0,.72)';
				st.padding = '0.2cqw 0.9cqw';
				st.borderRadius = '0.4cqw';
			} else st.textShadow = OUTLINE;
			(s.pos === 'top' ? top : bottom).append(p);
		}
	}

	// ---- language choice
	const langBox = h('div', { class: 'langs', role: 'group', 'aria-label': 'Languages' });
	function drawLangs() {
		langBox.replaceChildren(
			...Object.entries(LANGS).map(([code, L]) => {
				const inp = h('input', { type: 'checkbox', checked: langs.includes(code) || undefined, disabled: fixedLangs ? true : undefined });
				inp.addEventListener('change', () => {
					const next = Object.keys(LANGS).filter((c) => (c === code ? inp.checked : langs.includes(c)));
					if (!next.length) {
						inp.checked = true; // at least one
						return;
					}
					const had = langs.length;
					langs = next;
					subs = next.map((lang) => ({ ...(subs.find((s) => s.lang === lang) || { ...DEFAULT, pos: 'bottom' }), lang }));
					if (next.length < 2) {
						preset = 'custom';
						subs.forEach((s) => (s.pos = 'bottom'));
					} else if (had < 2) {
						preset = 'house';
						subs = applyPreset(subs, 'house', house);
					}
					changed(true);
				});
				return h('label', {}, inp, h('span', { lang: code === 'zh' ? 'zh-Hant' : 'fa', text: L.native }), h('small', { text: L.english }));
			}),
		);
	}

	// ---- per-language cards
	const cards = h('div', { class: 'subcards' });
	function seg(name, label, options, value, pick) {
		const grp = h('div', { class: 'grp' }, h('span', { class: 'lbl', id: name, text: label }));
		const box = h('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': name });
		for (const [val, text] of options) {
			const inp = h('input', { type: 'radio', name, value: val, checked: value === val || undefined });
			inp.addEventListener('change', () => pick(val));
			box.append(h('label', {}, inp, h('span', { text })));
		}
		grp.append(box);
		return grp;
	}
	function drawCards() {
		cards.replaceChildren(
			...subs.map((s, i) => {
				const L = LANGS[s.lang];
				const pre = `${s.lang}-`;
				const set = (patch) => {
					subs[i] = { ...subs[i], ...patch };
					if (patch.pos && langs.length === 2) preset = 'custom';
					changed(!!patch.pos);
				};
				const colors = h('div', { class: 'grp' }, h('span', { class: 'lbl', id: pre + 'color', text: 'Colour' }));
				const sw = h('div', { class: 'swatches', role: 'radiogroup', 'aria-labelledby': pre + 'color' });
				for (const c of ['white', 'yellow']) {
					const inp = h('input', { type: 'radio', name: pre + 'colorv', value: c, 'aria-label': c === 'white' ? 'White' : 'Yellow', checked: s.color === c || undefined });
					inp.addEventListener('change', () => set({ color: c }));
					sw.append(h('label', {}, inp, h('span', { class: c })));
				}
				colors.append(sw);
				return h(
					'section',
					{ class: 'subcard', 'aria-label': `${L.english} subtitle` },
					h('div', { class: 'lang' }, h('span', { lang: s.lang === 'zh' ? 'zh-Hant' : 'fa', text: L.native }), h('small', { text: L.english })),
					seg(pre + 'size', 'Size', [['M', 'Medium'], ['L', 'Large'], ['XL', 'Extra large']], s.size, (v) => set({ size: v })),
					h(
						'div',
						{ class: 'two' },
						seg(pre + 'pos', 'Where', [['top', 'Top'], ['bottom', 'Bottom']], s.pos, (v) => set({ pos: v })),
						seg(pre + 'look', 'Behind the text', [['outline', 'Outline'], ['box', 'Dark box']], s.look, (v) => set({ look: v })),
					),
					colors,
				);
			}),
		);
	}

	// ---- presets
	const presetBox = h('div', { class: 'presets', role: 'radiogroup', 'aria-labelledby': 'pre' });
	function drawPresets() {
		const two = langs.length === 2;
		const defs = [
			['house', 'House style', house ? 'Your saved style' : 'Farsi at the top, Chinese at the bottom'],
			['stacked', 'Both at the bottom', 'Farsi above Chinese, like a film'],
			['custom', 'Your own', 'Set each language yourself'],
		].filter(([id]) => two || id === 'custom');
		presetBox.replaceChildren(
			...defs.map(([id, label, note]) => {
				const inp = h('input', { type: 'radio', name: 'preset', value: id, checked: preset === id || undefined });
				inp.addEventListener('change', () => {
					preset = id;
					if (id !== 'custom') subs = applyPreset(subs, id, house);
					changed(true);
				});
				return h('label', { class: 'preset' }, inp, h('b', { text: label }), h('span', { text: note }));
			}),
		);
		if (!two) presetBox.append(h('p', { class: 'hint', text: 'With one language there is nothing to arrange: it goes where you put it.' }));
	}
	const saveBtn = h('button', { type: 'button', class: 'btn ghost' }, 'Save this as our house style');
	const saved = h('p', { class: 'hint', 'aria-live': 'polite' });
	saveBtn.addEventListener('click', () => {
		localStorage.setItem(HOUSE_KEY, JSON.stringify({ subs }));
		saved.textContent = 'Saved on this browser. “House style” now starts from it.';
	});

	function changed(redrawAll) {
		drawPreview();
		if (redrawAll) {
			drawLangs();
			drawCards();
			drawPresets();
		}
		onChange?.();
	}
	drawLangs();
	drawCards();
	drawPresets();
	drawPreview();

	return {
		preview,
		langs: fixedLangs ? null : langBox,
		cards,
		presets: h('section', { class: 'well', 'aria-labelledby': 'pre' }, h('h2', { id: 'pre', text: 'Start from' }), presetBox, saveBtn, saved),
		getStyle() {
			const layout = langs.length === 2 && preset === 'house' ? 'split' : langs.length === 2 && preset === 'stacked' ? 'stacked' : 'custom';
			return { layout, subs: subs.map(({ lang, size, pos, look, color }) => ({ lang, size, pos, look, color })) };
		},
	};
}

const STAGES = [
	['translating', 'Translating', 'About 10 minutes. The church computer does each language at once.'],
	['building', 'Checking the subtitles', 'Looking for lines that are too long or too fast, and taking test pictures.'],
];

export async function mountLook(root, ctx) {
	const job = ctx.job;
	if (job.state === 'style') return editor(root, ctx);
	return progress(root, ctx);
}

function editor(root, ctx) {
	const job = ctx.job;
	const ed = createStyleEditor({ job, style: job.style });
	const err = h('p', { class: 'warnline', role: 'alert' });
	const go = h('button', { type: 'button', class: 'btn primary' }, 'Translate', icon('arrow', 18));
	go.addEventListener('click', async () => {
		go.disabled = true;
		err.textContent = '';
		try {
			ctx.setJob((await api('POST', `/jobs/${job.id}/advance`, { from: 'style', style: ed.getStyle() })).job);
		} catch (e) {
			go.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
		}
	});
	root.append(
		h('section', { class: 'intro' }, h('h1', { text: 'Languages and style' }), h('p', { text: 'Up to two languages. Each shows one line at a time, so together they never cover more than a third of the picture. What you see here is what gets burned in.' })),
		h(
			'div',
			{ class: 'cols' },
			h('div', { class: 'main' }, ed.preview, h('section', { 'aria-labelledby': 'lg' }, h('h2', { id: 'lg', text: 'Languages', style: { marginBottom: '12px' } }), ed.langs), ed.cards),
			h(
				'aside',
				{},
				ed.presets,
				h('section', { class: 'well', 'aria-labelledby': 'ph' }, h('h2', { id: 'ph', text: 'Watching on a phone?' }), h('p', { class: 'hint', text: 'Large is the smallest size that stays readable on a phone. Most of our older viewers watch that way.' })),
				err,
				go,
				h('p', { class: 'hint', text: 'About 10 minutes. You can change the style again afterwards without translating again.' }),
			),
		),
	);
	return {};
}

function progress(root, ctx) {
	const bar = progressBar(null);
	const log = workLog(ctx);
	const stages = h('ol', { class: 'stages', 'aria-label': 'Progress' });
	const head = h('h2');
	const sub = h('p', { class: 'sub' });
	const note = h('div');
	const fail = h('div');
	const spin = machineLoader();
	function draw() {
		const job = ctx.job;
		spin.update(job);
		const failed = job.state === 'failed';
		const state = failed ? job.failed_stage : job.state;
		const at = Math.max(0, STAGES.findIndex((s) => s[0] === state));
		stages.replaceChildren(...STAGES.map(([, label], i) => h('li', { class: i < at ? 'done' : i === at && !failed ? 'now' : '' }, h('span', { class: 'mk', text: i < at ? '✓' : '' }), label)));
		head.textContent = failed ? 'Stopped' : STAGES[at][1];
		sub.textContent = STAGES[at][2];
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
		h('section', { class: 'intro' }, h('h1', { text: 'Translating' }), h('p', { text: "You can leave this page. It keeps going, and the next step opens when it's done." })),
		h('div', { class: 'cols' }, h('div', { class: 'main' }, h('section', { class: 'panel', 'aria-live': 'polite' }, h('div', { class: 'workhead' }, spin.el, head), sub, bar, log.live, stages, log.heard, note, fail), log.box)),
	);
	draw();
	return { update: draw };
}
