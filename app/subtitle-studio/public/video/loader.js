// COPY of app/live-translate/public/loader.mjs (the live-translate Worker serves its own; this one is the
// Studio's, under /video). Change both together. Fonts: /video/fonts/loader-*.woff2, CSS in style.css (.loader).
// The "Relay" loading animation: the H, B and C of the Heartbeat mark spring, one after another,
// into Japanese 鼓動会, Farsi حبچ or Chinese 心跳會, hold, and spring back to the logo.
// One script per 4.6 s loop. Under prefers-reduced-motion the letters crossfade in place instead.
// Only transform and opacity change, and nothing is drawn while the loader is off screen or removed.
//
// Glyph fonts are tiny subsets (three characters each) in /fonts/loader-*.woff2:
// Noto Sans JP, Vazirmatn and Noto Sans TC, all SIL Open Font License.

const P = {
	H: ['0 0 49.83 53.82', '<polygon points="49.83 0 25.59 0 25.59 8.98 24.1 8.98 24.1 0 0 0 0 53.82 24.1 53.82 24.1 44.84 25.59 44.84 25.59 53.82 49.83 53.82 49.83 0"/>'],
	B: ['51.87 28.87 41.56 53.83', '<path d="M51.87,82.7V28.87h20.96c6.21,0,15.08,1.6,15.08,12.73,0,10.46-7.43,12.48-10.54,12.48v1.5c6.8,0,16.03,1.74,16.03,13.48s-9.23,13.63-14.2,13.63h-27.34Z"/>'],
	C: ['14.56 55.61 35.38 55.66', '<path d="M14.56,82.05c0-13.8,9.31-26.44,35.38-26.44v27.09h-8.98v1.5h8.98v27.06c-26.22,0-35.38-11.39-35.38-25.94v-3.28Z"/>'],
};
const GLY = { H: ['鼓', 'ح', '心'], B: ['動', 'ب', '跳'], C: ['会', 'چ', '會'] };
const LANG = ['ja', 'fa', 'zh-Hant'];
const MW = 93.43, MH = 111.27, PERIOD = 4.6;

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mod = (a, n) => ((a % n) + n) % n;
const eIn = (k) => k * k * k;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a)); return k * k * (3 - 2 * k); };
// Damped spring from 0 to 1, x seconds after release: about 14% overshoot, settled by 0.45 s.
const spring = (x) => (x <= 0 ? 0 : 1 - Math.exp(-x * 10) * Math.cos(x * 16));
const st = (el, tf, o) => { el.style.transform = tf; el.style.opacity = o; };

function relay(slots, t) {
	const n = Math.floor(t / PERIOD), ph = t - n * PERIOD, lang = 1 + mod(n, 3);
	slots.forEach((s, i) => {
		const a = 0.25 + 0.2 * i, b = 1.95 + 0.2 * i;
		let L, G;
		if (ph < b) { L = 1 - eIn(clamp((ph - a) / 0.16)); G = spring(ph - a - 0.1); }
		else { G = 1 - eIn(clamp((ph - b) / 0.16)); L = spring(ph - b - 0.1); }
		s.faces.forEach((f, k) => {
			if (k === 0) st(f, `scale(${1 + 0.18 * (1 - L)}, ${L})`, L > 0.01 ? 1 : 0);
			else if (k === lang) st(f, `scale(${G})`, G > 0.01 ? 1 : 0);
			else st(f, 'none', 0);
		});
	});
}

// Reduced motion: the logo for 2.4 s, then each script for 1.2 s, fading in place.
function calm(slots, t) {
	const ph = mod(t, 6), j = ph < 2.4 ? 0 : 1 + Math.floor((ph - 2.4) / 1.2);
	const x = ph < 2.4 ? ph - 1.2 : ph - 2.4 - (j - 1) * 1.2;
	const to = mod(j + 1, 4), out = smooth(0.7, 0.95, x), k = smooth(0.95, 1.2, x);
	slots.forEach((s) => s.faces.forEach((f, i) => st(f, 'none', i === j ? 1 - out : i === to ? k : 0)));
}

// Returns the loader element. Call play() whenever it is (re)attached to the page: it draws while
// attached and on screen, and stops by itself once removed. The loop keeps its own clock, so
// re-attaching it after a re-render carries on where it was instead of starting over.
export function loader() {
	const mk = document.createElement('div');
	mk.className = 'loader';
	mk.setAttribute('aria-hidden', 'true');
	const slots = ['H', 'B', 'C'].map((key) => {
		const [vb, shape] = P[key], [x, y, w, h] = vb.split(' ').map(Number);
		const el = document.createElement('div');
		el.className = 'slot';
		Object.assign(el.style, { left: `${(x / MW) * 100}%`, top: `${(y / MH) * 100}%`, width: `${(w / MW) * 100}%`, height: `${(h / MH) * 100}%` });
		el.innerHTML = `<div class="face"><svg viewBox="${vb}">${shape}</svg></div>` +
			GLY[key].map((g, i) => `<div class="face" style="opacity:0"><span class="g g-${LANG[i]}" lang="${LANG[i]}">${g}</span></div>`).join('');
		mk.append(el);
		return { faces: [...el.children] };
	});

	const mq = matchMedia('(prefers-reduced-motion: reduce)');
	const t0 = performance.now();
	let visible = true, running = false;
	new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; }).observe(mk);
	const tick = (now) => {
		if (!mk.isConnected) { running = false; return; }
		if (visible) (mq.matches ? calm : relay)(slots, (now - t0) / 1000);
		requestAnimationFrame(tick);
	};
	mk.play = () => { if (!running) { running = true; requestAnimationFrame(tick); } };
	return mk;
}
