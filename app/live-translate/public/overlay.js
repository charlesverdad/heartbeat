// FreeShow overlay: a transparent page for a Website item. Shows the latest lines only.
// URL options (all optional):
//   lang=vi          language to show (vi, fa, zh-Hant, en)
//   lines=2          how many lines of text to keep on screen
//   size=48          font size in px (the Website item's own size scales the page)
//   align=start      start | left | center | right (start: left, or right for Farsi; keeps words still while new ones arrive)
//   pos=bottom       bottom | top
//   interim=1        show words still being recognised (0 = only settled sentences)
//   en=0             1 = add the English underneath, smaller (two-way: what was said, under a line shown in English)
//   pair=1           two-way: a line spoken in this overlay's language shows in English (0 = every line in lang)
//   pop=1            0 = no word-by-word animation
//   freeze=0         1 = an unfinished sentence's lines stop changing once they scroll up (0: they keep improving)
//   chars=auto       longest caption line in characters (default: fits the page width at this size)
//   hold=12          seconds of silence before the text fades out (0 = never)
//   pace=700         ms between redraws of a sentence still being recognised, so a burst of changes lands in one
//                    go (0 = redraw on every change); a settled sentence always shows at once
//   color=ffffff     text colour (hex, no #)
//   bg=0             1 = dark translucent box behind the text instead of an outline
import { CaptionFlow, diffTokens } from '/captions.mjs';
import { channelFromPath, overlayLine, RTL, subscribe } from '/viewer.mjs';

const p = new URLSearchParams(location.search);
const lang = p.get('lang') || 'vi';
const lines = Math.max(1, Math.min(6, +p.get('lines') || 2));
const showInterim = p.get('interim') !== '0';
const showEn = p.get('en') === '1';
// Two-way Zoom (the camera page's two boxes): show only what the other side said, i.e. skip lines spoken in this
// box's own language. A line without `src` was spoken in English.
const others = p.get('others') === '1';
const mine = (m) => others && (m?.src || 'en') === lang;
// Two-way in the room: a line spoken in this overlay's language shows in English (overlayLine in viewer.mjs). Read
// from each line's src, so a FreeShow overlay set up once needs no new link. Not on the camera page's boxes.
const flip = p.get('pair') !== '0' && !others;
const view = (m) => overlayLine(m, lang, { flip });
const said = (m) => (mine(m) ? '' : view(m).text);
let interimMine = false; // the live line now is the box's own side (others=1)
const pop = p.get('pop') !== '0' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
const holdMs = Math.max(0, +(p.get('hold') ?? 12)) * 1000;
const paceMs = Math.min(3000, Math.max(0, +(p.get('pace') ?? 700) || 0));
const color = /^[0-9a-f]{6}$/i.test(p.get('color') || '') ? `#${p.get('color')}` : '#ffffff';
const sizePx = Math.max(12, Math.min(200, +p.get('size') || 48));
const spacedOf = (l) => !/^(zh|ja)/.test(l);
const spaced = spacedOf(lang);
// Average glyph width is about half the font size for Latin/Vietnamese; CJK is about a full em.
const fitChars = (sp = spaced) => Math.max(12, +p.get('chars') || Math.floor((innerWidth * 0.92) / (sizePx * (sp ? 0.52 : 1.0))));
const maxChars = fitChars();

const box = document.getElementById('box');
const root = document.documentElement.style;
root.setProperty('--size', `${sizePx}px`);
root.setProperty('--color', color);
// The English line: 0.55em text at line-height 1.4, plus its 0.15em (of 0.55em) top margin.
root.setProperty('--max-h', `${lines * 1.25 + (showEn ? 0.55 * (1.4 + 0.15) : 0) + 0.6}em`);
document.body.dataset.align = ['center', 'left', 'right'].includes(p.get('align')) ? p.get('align') : 'start'; // start: right for Farsi
document.body.dataset.pos = p.get('pos') === 'top' ? 'top' : 'bottom';
document.body.classList.toggle('boxed', p.get('bg') === '1');
document.documentElement.lang = lang;

// Not with others=1: one live line serves both sides there, so frozen words could belong to the other speaker.
const flow = new CaptionFlow({ maxChars, spaced, freeze: p.get('freeze') === '1' && !others });
// The frame can be resized while captions run (the camera page narrows it beside the camera): re-fit the lines.
addEventListener('resize', () => (flow.maxChars = fitChars(flow.spaced)));
// The language of the lines in the flow now: two-way switches it, and each language starts on a line of its own.
let flowLang = lang;
function place(v) {
	if (!v.text || v.lang === flowLang) return;
	flowLang = v.lang;
	if (spacedOf(v.lang) === flow.spaced) return flow.breakLine();
	// Chinese and English cannot share a line layout (characters or words): start afresh.
	flow.reset();
	flow.spaced = spacedOf(v.lang);
	flow.maxChars = fitChars(flow.spaced);
}
let shown = []; // token lines currently on screen
let shownFirst = 0; // the running number of the top one (flow.first)
const scroll = pop; // lines slide up a line at a time instead of jumping (off with pop=0 or reduced motion)
const SLIDE_MS = 320;
let slide = null; // a slide under way: { leaving: line elements above, from: px, start: ms }
let english = '';
let englishLang = 'en'; // two-way: under a line shown in English, what was said (not English)
let hidden = false;
let fadeTimer = null;

// Unfinished text redraws at most every paceMs: the first change after a quiet spell shows at once, the ones that
// follow wait and land together.
let lastDraw = 0;
let pending = null;
function soon() {
	if (!paceMs) return render();
	if (pending) return;
	pending = setTimeout(render, Math.max(0, lastDraw + paceMs - performance.now()));
}

function render() {
	clearTimeout(pending);
	pending = null;
	lastDraw = performance.now();
	box.classList.remove('faded');
	if (hidden) {
		box.replaceChildren();
		slide = null;
		shown = [];
		return;
	}
	const next = flow.lines(lines);
	const first = flow.first(lines);
	const up = scroll && shown.length ? Math.min(first - shownFirst, shown.length) : 0;
	const fresh = pop ? diffTokens(shown, next) : next.map((l) => l.map(() => false));
	let n = 0;
	const els = next.map((tokens, li) => {
		const line = document.createElement('div');
		line.className = 'line';
		const para = document.createElement('p');
		para.lang = flowLang;
		para.dir = RTL.has(flowLang) ? 'rtl' : 'ltr';
		tokens.forEach((tok, ti) => {
			if (ti && flow.spaced) para.append(' ');
			const w = document.createElement('span');
			w.textContent = tok;
			if (fresh[li][ti]) {
				w.className = 'pop';
				w.style.animationDelay = `${Math.min(n++, 12) * 70}ms`; // one word after another
			}
			para.append(w);
		});
		line.append(para);
		return line;
	});
	if (showEn && lang !== 'en' && english) {
		const e = document.createElement('p');
		e.className = 'en';
		e.lang = englishLang;
		e.dir = RTL.has(englishLang) ? 'rtl' : 'auto';
		e.textContent = english.length > maxChars * 1.6 ? `…${english.slice(-Math.floor(maxChars * 1.6))}` : english;
		els.push(e);
	}
	// Scrolled up: the lines that left stay above for a moment, and everything slides up from where it was. New
	// words arrive several times a second, so a slide carries on across renders (and a further scroll adds to it).
	const now = performance.now();
	let carry = 0;
	if (slide && now - slide.start >= SLIDE_MS) slide = null;
	if (slide) {
		const el = box.querySelector('.line:not(.leaving)');
		carry = el ? new DOMMatrix(getComputedStyle(el).transform).m42 : 0;
	}
	if (up > 0) {
		const left = [...box.querySelectorAll('.line:not(.leaving)')].slice(0, up);
		for (const el of left) {
			el.classList.add('leaving');
			el.querySelectorAll('.pop').forEach((w) => w.classList.remove('pop'));
		}
		const lh = left[0]?.offsetHeight || slide?.lh || 0;
		const s = (slide = { leaving: (slide?.leaving || []).concat(left), from: carry + up * lh, start: now, lh });
		setTimeout(() => {
			if (slide !== s) return;
			s.leaving.forEach((el) => el.remove());
			slide = null;
		}, SLIDE_MS);
	}
	box.replaceChildren(...(slide?.leaving || []), ...els);
	if (slide) {
		// The lines leaving take no room, so the box keeps its height: the first one's negative margin cancels
		// them all, and they sit just above the box's top edge, which clips them.
		slide.leaving.forEach((el, i) => (el.style.marginTop = i ? '' : `${-slide.leaving.length * slide.lh}px`));
		const opts = { duration: SLIDE_MS, delay: slide.start - now, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' };
		for (const el of box.querySelectorAll('.line')) el.animate([{ transform: `translateY(${slide.from}px)` }, { transform: 'none' }], opts);
	}
	shown = next;
	shownFirst = first;
	clearTimeout(fadeTimer);
	if (holdMs) {
		fadeTimer = setTimeout(() => {
			box.classList.add('faded');
			// After a pause, start the next sentence on a clean slate.
			setTimeout(() => {
				if (box.classList.contains('faded')) {
					flow.reset();
					slide = null;
					shown = [];
					english = '';
					box.replaceChildren();
				}
			}, 700);
		}, holdMs);
	}
}

/** The small line under the captions: the English, or in two-way what was said when the line shows in English. */
function setUnder(m) {
	const v = m ? view(m) : null;
	english = v?.under || '';
	englishLang = v?.underLang || 'en';
}

const channel = channelFromPath(location.pathname);
if (p.get('demo') === '1') {
	// Sample captions for setting up size and position (operator preview, FreeShow edit mode).
	const SAMPLE = [
		{ vi: 'Chúa Giê-xu đã khóc.', fa: 'عیسی گریست.', 'zh-Hant': '耶穌哭了。', en: 'Jesus wept.' },
		{
			vi: 'Ngài biết điều gì sẽ xảy ra, nhưng điều đó vẫn làm Ngài đau lòng.',
			fa: 'او می‌دانست چه اتفاقی خواهد افتاد، اما باز هم دلش به درد آمد.',
			'zh-Hant': '祂知道會發生什麼，但祂仍然心痛。',
			en: 'He knew what would happen, but it still hurt him.',
		},
		{
			vi: 'Theo Chúa Giê-xu không phải là trở thành một cỗ máy vô cảm trong công việc mục vụ.',
			fa: 'پیروی از عیسی به معنای تبدیل شدن به ماشینی بی‌احساس برای خدمت نیست.',
			'zh-Hant': '跟隨耶穌不是要成為事奉中沒有感情的機器。',
			en: 'Following Jesus is not about being an emotionless machine for ministry.',
		},
	];
	let i = 0;
	const next = () => {
		const sample = SAMPLE[i++ % SAMPLE.length];
		const text = sample[lang] || sample.vi;
		const en = sample.en;
		const words = spaced ? text.split(' ') : Array.from(text);
		let n = 0;
		const step = setInterval(() => {
			n += 1;
			if (n < words.length) {
				flow.setInterim(words.slice(0, n).join(spaced ? ' ' : ''));
				english = en;
				soon();
			} else {
				clearInterval(step);
				flow.addFinal(text);
				setTimeout(next, 1600);
				render();
			}
		}, 260);
	};
	next();
} else if (channel) {
	subscribe(channel, {
		onSnapshot: (m) => {
			flow.reset();
			for (const c of m.cues.filter((c) => !mine(c)).slice(-3)) {
				const v = view(c);
				place(v);
				flow.addFinal(v.text);
			}
			if (showInterim && m.interim && !mine(m.interim)) {
				place(view(m.interim));
				flow.setInterim(said(m.interim));
			}
			setUnder(m.interim || m.cues[m.cues.length - 1]);
			hidden = m.status.hidden;
			shown = flow.lines(lines); // no animation for what was already there
			shownFirst = flow.first(lines);
			render();
		},
		onInterim: (m) => {
			if (!showInterim) return;
			interimMine = mine(m);
			if (!interimMine) place(view(m));
			flow.setInterim(said(m));
			setUnder(m);
			soon();
		},
		onFinal: (m) => {
			// The box's own language: nothing to add; clear the live line only if it was this side's.
			if (mine(m)) return interimMine ? (flow.clearInterim(), render()) : undefined;
			const v = view(m);
			place(v);
			flow.addFinal(v.text);
			setUnder(m);
			render();
		},
		onStatus: (m) => {
			hidden = m.hidden;
			if (m.hidden || !m.live) flow.clearInterim();
			render();
		},
		onClear: () => {
			flow.reset();
			english = '';
			render();
		},
	}, { preview: p.get('preview') === '1', lang });
}
