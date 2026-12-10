// FreeShow overlay: a transparent page for a Website item. Shows the latest lines only.
// URL options (all optional):
//   lang=vi          language to show (vi, fa, zh-Hant, en)
//   lines=2          how many lines of text to keep on screen
//   size=48          font size in px (the Website item's own size scales the page)
//   align=start      start | left | center | right (start: left, or right for Farsi; keeps words still while new ones arrive)
//   pos=bottom       bottom | top
//   interim=1        show words still being recognised (0 = only settled sentences)
//   en=0             1 = add the English underneath, smaller
//   pop=1            0 = no word-by-word animation
//   freeze=1         0 = let every line of an unfinished sentence keep changing (1: only the bottom line changes)
//   chars=auto       longest caption line in characters (default: fits the page width at this size)
//   hold=12          seconds of silence before the text fades out (0 = never)
//   color=ffffff     text colour (hex, no #)
//   bg=0             1 = dark translucent box behind the text instead of an outline
import { CaptionFlow, diffTokens } from '/captions.mjs';
import { channelFromPath, RTL, subscribe, textFor } from '/viewer.mjs';

const p = new URLSearchParams(location.search);
const lang = p.get('lang') || 'vi';
const lines = Math.max(1, Math.min(6, +p.get('lines') || 2));
const showInterim = p.get('interim') !== '0';
const showEn = p.get('en') === '1';
// Two-way Zoom (the camera page's two boxes): show only what the other side said, i.e. skip lines spoken in this
// box's own language. A line without `src` was spoken in English.
const others = p.get('others') === '1';
const mine = (m) => others && (m?.src || 'en') === lang;
const said = (m) => (mine(m) ? '' : textFor(m, lang));
const pop = p.get('pop') !== '0' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
const holdMs = Math.max(0, +(p.get('hold') ?? 12)) * 1000;
const color = /^[0-9a-f]{6}$/i.test(p.get('color') || '') ? `#${p.get('color')}` : '#ffffff';
const sizePx = Math.max(12, Math.min(200, +p.get('size') || 48));
const spaced = !/^(zh|ja)/.test(lang);
// Average glyph width is about half the font size for Latin/Vietnamese; CJK is about a full em.
const fitChars = () => Math.max(12, +p.get('chars') || Math.floor((innerWidth * 0.92) / (sizePx * (spaced ? 0.52 : 1.0))));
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

const flow = new CaptionFlow({ maxChars, spaced, freeze: p.get('freeze') !== '0' });
// The frame can be resized while captions run (the camera page narrows it beside the camera): re-fit the lines.
addEventListener('resize', () => (flow.maxChars = fitChars()));
let shown = []; // token lines currently on screen
let english = '';
let hidden = false;
let fadeTimer = null;

function render() {
	box.classList.remove('faded');
	if (hidden) {
		box.replaceChildren();
		shown = [];
		return;
	}
	const next = flow.lines(lines);
	const fresh = pop ? diffTokens(shown, next) : next.map((l) => l.map(() => false));
	let n = 0;
	const els = next.map((tokens, li) => {
		const line = document.createElement('div');
		line.className = 'line';
		const para = document.createElement('p');
		para.lang = lang;
		para.dir = RTL.has(lang) ? 'rtl' : 'ltr';
		tokens.forEach((tok, ti) => {
			if (ti && spaced) para.append(' ');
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
		e.lang = 'en';
		e.textContent = english.length > maxChars * 1.6 ? `…${english.slice(-Math.floor(maxChars * 1.6))}` : english;
		els.push(e);
	}
	box.replaceChildren(...els);
	shown = next;
	clearTimeout(fadeTimer);
	if (holdMs) {
		fadeTimer = setTimeout(() => {
			box.classList.add('faded');
			// After a pause, start the next sentence on a clean slate.
			setTimeout(() => {
				if (box.classList.contains('faded')) {
					flow.reset();
					shown = [];
					english = '';
					box.replaceChildren();
				}
			}, 700);
		}, holdMs);
	}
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
			} else {
				clearInterval(step);
				flow.addFinal(text);
				setTimeout(next, 1600);
			}
			render();
		}, 260);
	};
	next();
} else if (channel) {
	subscribe(channel, {
		onSnapshot: (m) => {
			flow.reset();
			for (const c of m.cues.filter((c) => !mine(c)).slice(-3)) flow.addFinal(textFor(c, lang));
			if (showInterim && m.interim) flow.setInterim(said(m.interim));
			english = (m.interim || m.cues[m.cues.length - 1])?.en || '';
			hidden = m.status.hidden;
			shown = flow.lines(lines); // no animation for what was already there
			render();
		},
		onInterim: (m) => {
			if (!showInterim) return;
			flow.setInterim(said(m));
			english = m.en;
			render();
		},
		onFinal: (m) => {
			if (mine(m)) return flow.clearInterim(), render();
			flow.addFinal(textFor(m, lang));
			english = m.en;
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
