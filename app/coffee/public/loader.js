// The Hebrews loader ("Latte art 3D", picked by Charles 2026-12-08): the Heartbeat logo hops into a cup, the H
// pours milk like a barista and a latte-art heart drifts on the surface, then everything hops home. Generated from
// the loader options page (artifact V7T9WHFxk5vpSGbszjtw15). latteLoader(host, label) -> { replay, stop, seek }.
// Reduced motion: shows the finished cup with a slow fade instead.
/* Hebrews loader core: the Heartbeat letterforms, their logo and cup poses, and a small hop/squash engine.
   Shapes: brand/assets/heartbeat-mark-black.svg. CUP = the CUP_MARK transforms in app/coffee/public/mark.js,
   written as centre (x, y), angle r and scale s, so any pose can be blended into any other. */
const HB = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const L = {
    C: { tag: 'path', a: { d: 'M14.56,82.05c0-13.8,9.31-26.44,35.38-26.44v27.09h-8.98v1.5h8.98v27.06c-26.22,0-35.38-11.39-35.38-25.94v-3.28Z' }, w: 35.38, h: 55.66, cx: 32.25, cy: 83.44 },
    B: { tag: 'path', a: { d: 'M51.87,82.7V28.87h20.96c6.21,0,15.08,1.6,15.08,12.73,0,10.46-7.43,12.48-10.54,12.48v1.5c6.8,0,16.03,1.74,16.03,13.48s-9.23,13.63-14.2,13.63h-27.34Z' }, w: 41.56, h: 53.83, cx: 72.65, cy: 55.785 },
    H: { tag: 'polygon', a: { points: '49.83 0 25.59 0 25.59 8.98 24.1 8.98 24.1 0 0 0 0 53.82 24.1 53.82 24.1 44.84 25.59 44.84 25.59 53.82 49.83 53.82 49.83 0' }, w: 49.83, h: 53.82, cx: 24.915, cy: 26.91 }
  };
  const FLOOR = 35.38; // bottom of the cup
  // C rotated -90 is the cup, B at 0.42 the handle, H at 0.5 tilted 14deg the sugar cube.
  const CUP = { C: { x: 0, y: 17.69, r: -90, s: 1 }, B: { x: 33.93, y: 13.5, r: 0, s: .42 }, H: { x: 3.334, y: -22.448, r: 14, s: .5 } };
  // The logo as drawn, scaled by k, centred on cx, standing on the floor.
  const logo = (k = .62, cx = 7.5, floor = FLOOR) => { const o = {}; for (const n in L) o[n] = { x: cx + (L[n].cx - 46.715) * k, y: floor - (111.27 - L[n].cy) * k, r: 0, s: k }; return o; };
  const shift = (P, dx = 0, dy = 0) => { const o = {}; for (const n in P) o[n] = { ...P[n], x: P[n].x + dx, y: P[n].y + dy }; return o; };
  const E = {
    lin: u => u,
    io: u => u < .5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2,
    out: u => 1 - (1 - u) ** 3,
    in: u => u * u,
    back: u => 1 + 3.2 * (u - 1) ** 3 + 2.2 * (u - 1) ** 2,
    spring: u => u >= 1 ? 1 : 1 - Math.exp(-5.5 * u) * Math.cos(u * Math.PI * 2.6)
  };
  const mix = (a, b, u) => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, r: a.r + (b.r - a.r) * u, s: a.s + (b.s - a.s) * u });
  // A track is a list of keys {t, p, arc, e, land, amp}. A key with arc is a hop from the previous key:
  // straight in x, a parabola in y, stretched in flight, crouching before take-off and squashing on landing.
  const track = keys => t => {
    let i = 0;
    while (i < keys.length - 1 && keys[i + 1].t <= t) i++;
    const a = keys[i], b = keys[i + 1];
    let p = { ...a.p }, st = 1, q = 0;
    if (b && t > a.t) {
      const u = (t - a.t) / (b.t - a.t);
      p = mix(a.p, b.p, E[b.e || 'io'](u));
      if (b.arc) {
        p.x = a.p.x + (b.p.x - a.p.x) * u;
        p.y = a.p.y + (b.p.y - a.p.y) * u - b.arc * 4 * u * (1 - u);
        st = 1 + .16 * Math.abs(1 - 2 * u) * Math.min(1, u / .06) * Math.min(1, (1 - u) / .05);
      }
    }
    for (let j = 0; j < keys.length; j++) {
      const k = keys[j], nk = keys[j + 1], d = t - k.t;
      if ((k.arc || k.land) && k.amp !== 0 && d >= 0 && d < .9) q += (k.amp ?? .22) * Math.exp(-d * 8) * Math.cos(d * 24);
      if (nk && nk.arc && nk.amp !== 0 && !k.arc && d > -.1 && d < 0) q += .13 * Math.sin(Math.PI * (d + .1) / .1);
    }
    p.sy = (1 - q) * st;
    p.sx = (1 + q * .9) / Math.sqrt(st);
    return p;
  };
  const f = v => Math.round(v * 100) / 100, f3 = v => Math.round(v * 1000) / 1000;
  // Pose a shape; squash and stretch keep its bottom edge where it is.
  const put = (el, n, p) => {
    const l = typeof n === 'string' ? L[n] : n, R = p.r * Math.PI / 180, sx = p.sx ?? 1, sy = p.sy ?? 1;
    const hh = p.s * (Math.abs(Math.cos(R)) * l.h + Math.abs(Math.sin(R)) * l.w) / 2;
    el.setAttribute('transform', `translate(${f(p.x)} ${f(p.y + hh * (1 - sy))}) scale(${f3(sx)} ${f3(sy)}) rotate(${f(p.r)}) scale(${f3(p.s)}) translate(${-l.cx} ${-l.cy})`);
  };
  // Move and squash a whole group about a point on the floor.
  const group = (el, p, ax = 7.5, ay = FLOOR) => el.setAttribute('transform', `translate(${f(p.x + ax)} ${f(p.y + ay)}) scale(${f3(p.sx ?? 1)} ${f3(p.sy ?? 1)}) translate(${-ax} ${-ay})`);
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; };
  const letter = (parent, n) => el(L[n].tag, L[n].a, parent);
  const letters = parent => ({ C: letter(parent, 'C'), B: letter(parent, 'B'), H: letter(parent, 'H') });
  if (!document.getElementById('hb-style')) {
    const s = document.createElement('style');
    s.id = 'hb-style';
    s.textContent = '.hb-loader{display:block;width:100%;height:100%;overflow:visible}.hb-calm{animation:hb-calm 2.4s ease-in-out infinite alternate}@keyframes hb-calm{to{opacity:.5}}';
    document.head.appendChild(s);
  }
  const stage = (host, vb, label = 'Loading') => { host.textContent = ''; return el('svg', { viewBox: vb, role: 'img', 'aria-label': label, class: 'hb-loader', fill: 'currentColor' }, host); };
  // A word set in Inter Tight, one <text> per character so each can bounce; kerned positions come from a hidden copy.
  const word = (parent, str, o) => {
    const at = { 'font-family': '"Inter Tight", system-ui, sans-serif', 'font-weight': o.weight || 700, 'font-size': o.size, 'letter-spacing': f((o.track ?? -.045) * o.size) };
    const m = el('text', { ...at, x: 0, y: o.y, visibility: 'hidden', 'aria-hidden': 'true' }, parent);
    m.textContent = str;
    const w = { chars: [...str].map(c => { const t = el('text', { ...at, y: o.y, 'aria-hidden': 'true' }, parent); t.textContent = c; return t; }), x0: o.x, width: 0 };
    const lay = () => {
      try {
        w.width = m.getComputedTextLength();
        w.x0 = o.anchor === 'end' ? o.x - w.width : o.anchor === 'middle' ? o.x - w.width / 2 : o.x;
        w.chars.forEach((c, i) => c.setAttribute('x', f(w.x0 + m.getStartPositionOfChar(i).x)));
        o.onLayout && o.onLayout(w);
      } catch (e) { /* not rendered yet */ }
    };
    lay();
    if (document.fonts) { document.fonts.load(`${at['font-weight']} ${o.size}px "Inter Tight"`).then(lay, () => {}); document.fonts.ready.then(lay); }
    return w;
  };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  // Loop frame(t) over period seconds. With reduced motion, draw the still frame at rest and fade gently.
  const run = (svg, period, frame, rest) => {
    let raf = 0, last = 0, t = 0;
    const tick = now => { t = (t + Math.min(.05, (now - last) / 1000) * api.speed) % period; last = now; frame(t); raf = requestAnimationFrame(tick); };
    const start = () => {
      cancelAnimationFrame(raf);
      svg.classList.toggle('hb-calm', reduce.matches);
      if (reduce.matches) return frame(rest);
      last = performance.now(); frame(t); raf = requestAnimationFrame(tick);
    };
    reduce.addEventListener('change', start);
    start();
    return { replay() { t = 0; start(); }, stop() { cancelAnimationFrame(raf); reduce.removeEventListener('change', start); }, seek(v) { t = v % period; frame(t); } };
  };
  const api = { L, CUP, FLOOR, E, logo, shift, mix, track, put, group, el, letter, letters, stage, word, run, speed: 1 };
  return api;
})();

/* Option 7, Latte art 3D: the cup is seen from a little above, so you look into it. Espresso fills it, the H hops up
   as the milk jug and pours like a barista: high and thin first (the milk sinks, the crema lightens), then low and
   close, wiggling side to side so rings of foam spread out, then a lift and a pull-through that cuts the rings into
   a heart. The heart drifts and turns on the surface as the coffee settles, a red heart floats up with the steam,
   and everything hops home to the logo. */
function hebrewsLatte3D(host) {
  const svg = HB.stage(host, '-60 -82 136 128');
  const F = HB.FLOOR, L = HB.logo(), C = HB.CUP, Z = { x: 0, y: 0, r: 0, s: 1 };
  const uid = 'hb3' + Math.random().toString(36).slice(2, 8);
  const defs = HB.el('defs', {}, svg);
  // Soft floor shadow.
  const sg = HB.el('radialGradient', { id: uid + 's' }, defs);
  HB.el('stop', { offset: '0', 'stop-color': '#000', 'stop-opacity': '.22' }, sg);
  HB.el('stop', { offset: '1', 'stop-color': '#000', 'stop-opacity': '0' }, sg);
  // The liquid's surface: a little lighter towards the back, like light falling on it.
  const lg = HB.el('linearGradient', { id: uid + 'l', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  const l0 = HB.el('stop', { offset: '0' }, lg), l1 = HB.el('stop', { offset: '1' }, lg);
  const inner = HB.el('clipPath', { id: uid + 'i' }, defs);
  const innerShape = HB.el('ellipse', { cx: 0, cy: 0, rx: 24.6, ry: 6.4 }, inner);

  const shadow = HB.el('ellipse', { cx: 2, cy: F + 1.5, rx: 34, ry: 4.5, fill: `url(#${uid}s)`, opacity: 0 }, svg);
  const steam = [-8, 5].map(() => HB.el('path', { d: 'M0 0c-3.5-4.5 3.5-8 0-12.5s3.5-8 0-12.5', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', opacity: 0 }, svg));
  const love = HB.el('path', { d: 'M0 4.2C-6.5-.8-6.2-6.5-2.6-6.5-1-6.5 0-5.2 0-4.4 0-5.2 1-6.5 2.6-6.5 6.2-6.5 6.5-.8 0 4.2Z', fill: 'oklch(0.55 0.21 27)', opacity: 0 }, svg);
  const g = HB.el('g', {}, svg), el = {};
  el.C = HB.letter(g, 'C');
  el.B = HB.letter(g, 'B');
  // The rim and the inside of the cup, seen from above. Squashed flat while the cup is still a letter.
  const rim = HB.el('g', { opacity: 0 }, g);
  HB.el('rect', { x: -2, y: 0, width: 4, height: 11 }, rim); // hides the C's notch under the rim
  HB.el('ellipse', { cx: 0, cy: 0, rx: 27.83, ry: 7.6 }, rim);
  HB.el('ellipse', { cx: 0, cy: 0, rx: 24.6, ry: 6.4, fill: '#2b2522' }, rim);
  const shine = HB.el('path', { d: 'M-21.5 7.5C-21 15-17.5 22-12 27', fill: 'none', stroke: '#fff', 'stroke-width': 2.2, 'stroke-linecap': 'round', opacity: 0 }, g);
  const pool = HB.el('g', { 'clip-path': `url(#${uid}i)` }, rim);
  const wall = HB.el('ellipse', { cx: 0, cy: 0, rx: 24.6, ry: 6.4, fill: '#1c1816' }, pool);
  const surface = HB.el('ellipse', { fill: `url(#${uid}l)` }, pool);
  const art = HB.el('g', {}, pool);
  const RINGS = 4;
  const rings = Array.from({ length: RINGS }, (_, k) => HB.el('path', { fill: k % 2 ? '#C08B5C' : '#FBF4EA' }, art));
  const gloss = HB.el('ellipse', { rx: 9, ry: 1.3, fill: '#fff', opacity: 0 }, pool);
  const stream = HB.el('path', { fill: 'none', stroke: '#FBF4EA', 'stroke-linecap': 'round', opacity: 0 }, g);
  const streamEdge = HB.el('path', { fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', opacity: 0 }, g);
  g.insertBefore(streamEdge, stream);
  el.H = HB.letter(g, 'H');

  // Jug poses: high and gentle, tipped to pour high, close to the surface for the pattern.
  const high = { x: 24, y: -44, r: -14, s: .5 }, pourHigh = { ...high, x: 22, r: -58 }, low = { x: 19, y: -27, r: -66, s: .5 }, lift = { x: 18, y: -36, r: -60, s: .5 };
  const T = {
    C: HB.track([{ t: 0, p: L.C }, { t: .3, p: L.C }, { t: .7, p: C.C, arc: 8 }, { t: 6.85, p: C.C }, { t: 7.25, p: L.C, arc: 12 }]),
    B: HB.track([{ t: 0, p: L.B }, { t: .45, p: L.B }, { t: .88, p: C.B, arc: 18 }, { t: 6.75, p: C.B }, { t: 7.2, p: L.B, arc: 16 }]),
    H: HB.track([{ t: 0, p: L.H }, { t: 1, p: L.H }, { t: 1.5, p: high, arc: 30 }, { t: 1.62, p: high }, { t: 1.95, p: pourHigh, e: 'back' },
      { t: 2.9, p: pourHigh }, { t: 3.25, p: low, e: 'io' }, { t: 4.6, p: low }, { t: 5, p: lift, e: 'io' }, { t: 5.35, p: high, e: 'back' },
      { t: 6.35, p: high }, { t: 6.85, p: { ...L.H, r: -360 }, arc: 24 }])
  };
  const G = HB.track([{ t: 0, p: Z }, { t: 5.05, p: Z }, { t: 5.07, p: Z, land: 1, amp: .08 }]);
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const at = (t, a, b) => clamp((t - a) / (b - a));
  const blend = (a, b, u) => '#' + [0, 2, 4].map(i => Math.round(parseInt(a.substr(i + 1, 2), 16) * (1 - u) + parseInt(b.substr(i + 1, 2), 16) * u).toString(16).padStart(2, '0')).join('');
  const f = v => v.toFixed(2);
  // How far below the rim the liquid is (0 = full), how milky the crema is.
  const depth = t => t < 1 ? 30 : t < 1.75 ? 30 - 20 * HB.E.io(at(t, 1, 1.75)) : t < 1.95 ? 10 : t < 5 ? 10 - 8.5 * HB.E.io(at(t, 1.95, 5)) : t < 6.45 ? 1.5 : 1.5 + 30 * HB.E.in(at(t, 6.45, 6.9));
  // A ring: a circle that turns into a heart (point to the front) as the pull-through cuts it.
  const ringPath = (R, heart, ox, oy, wob, t, k) => {
    let d = '';
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2, s = Math.sin(a), c = Math.cos(a);
      const hx = s * s * s, hy = -(13 * c - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a)) / 16 - .16;
      const w = 1 + wob * Math.sin(a * 3 + t * 9 + k);
      const x = (s * (1 - heart) + hx * 1.08 * heart) * R * w, y = (-c * (1 - heart) + hy * heart) * R * w;
      d += (i ? 'L' : 'M') + f(ox + x) + ' ' + f(oy + y);
    }
    return d + 'Z';
  };
  const spout = p => {
    const Rr = p.r * Math.PI / 180, lx = -HB.L.H.cx * p.s, ly = -HB.L.H.cy * p.s;
    return { x: p.x + lx * Math.cos(Rr) - ly * Math.sin(Rr), y: p.y + lx * Math.sin(Rr) + ly * Math.cos(Rr) };
  };

  return HB.run(svg, 8, t => {
    const ph = {};
    for (const n in el) ph[n] = T[n](t);
    // The barista's wiggle while pouring low: the jug rocks side to side.
    const wig = t > 3.3 && t < 4.6 ? Math.sin((t - 3.3) * 2 * Math.PI * 3.2) * Math.sin(Math.PI * at(t, 3.3, 4.6)) : 0;
    ph.H = { ...ph.H, x: ph.H.x + wig * 2.6, r: ph.H.r + wig * 4 };
    for (const n in el) HB.put(el[n], n, ph[n]);
    HB.group(g, G(t));
    // Rim: opens out of the flat letter once the cup has landed, folds away before it hops home.
    const open = t < .7 ? 0 : t < 6.85 ? HB.E.spring(at(t, .7, 1.15)) : 1 - HB.E.in(at(t, 6.85, 7.05));
    rim.setAttribute('opacity', f(clamp(open * 3)));
    rim.setAttribute('transform', `translate(${f(ph.C.x)} ${f(ph.C.y - 17.69)}) scale(1 ${f(Math.max(.01, open))})`);
    shine.setAttribute('opacity', f(.16 * clamp(open)));
    shine.setAttribute('transform', `translate(${f(ph.C.x)} ${f(ph.C.y - 17.69)})`);
    shadow.setAttribute('opacity', f(clamp(open)));
    // The liquid: a smaller ellipse further down when the cup is less full.
    const dep = depth(t), rx = 24.6 - dep * .3, ry = rx * .26, cy = dep * .62;
    surface.setAttribute('cx', 0); surface.setAttribute('cy', f(cy)); surface.setAttribute('rx', f(rx)); surface.setAttribute('ry', f(ry));
    const milk = HB.E.io(at(t, 1.95, 3.3)), espresso = t > 1;
    l0.setAttribute('stop-color', espresso ? blend('#6B3F22', '#C89A6C', milk) : '#2b2522');
    l1.setAttribute('stop-color', espresso ? blend('#3E2314', '#A8774D', milk) : '#2b2522');
    wall.setAttribute('opacity', f(clamp(dep / 4)));
    // The pattern: foam rings spread from where the low stream lands; the pull-through makes them a heart.
    const spread = HB.E.out(at(t, 3.25, 4.6)), pull = HB.E.io(at(t, 4.62, 5.02)), fade = 1 - at(t, 6.4, 6.7);
    const settle = at(t, 5.05, 6.4);
    const drift = { x: Math.sin(settle * Math.PI * 1.3) * 2.2 * (1 - settle * .5), y: Math.sin(settle * Math.PI) * .6 };
    const turn = Math.sin(settle * Math.PI * 1.1) * 14 * (1 - settle * .4);
    const sway = wig * 1.6 * (1 - spread * .5);
    art.setAttribute('transform', `translate(${f(drift.x)} ${f(cy + drift.y)}) scale(1 .27) rotate(${f(turn)})`);
    art.setAttribute('opacity', f(fade * clamp(spread * 4)));
    const R = 15.5 * spread;
    rings.forEach((p, k) => {
      const born = clamp((spread - k * .17) / .35), Rk = R * (1 - k * .23) * born;
      p.setAttribute('d', Rk > .1 ? ringPath(Rk, pull, sway * (1 - k * .25), -1.5 * pull * (1 - k * .15) + k * .5 * (1 - pull), .03 * (1 - pull), t, k) : '');
    });
    gloss.setAttribute('cx', f(-6 + drift.x)); gloss.setAttribute('cy', f(cy - ry * .5));
    gloss.setAttribute('opacity', f(.18 * clamp((12 - dep) / 6) * fade));
    // The stream: where it lands moves to the front during the pull-through (that cuts the heart's point).
    const s = spout(ph.H), on = clamp(Math.min((t - 1.95) / .12, (5.02 - t) / .12));
    const landBack = { x: sway, y: cy - ry * .15 }, landFront = { x: 0, y: cy + ry * .95 };
    const land = { x: landBack.x + (landFront.x - landBack.x) * pull, y: landBack.y + (landFront.y - landBack.y) * pull };
    const mid = { x: (s.x + land.x) / 2 - 2.5, y: (s.y + land.y) / 2 - 5 };
    const d = `M${f(s.x)} ${f(s.y)}Q${f(mid.x)} ${f(mid.y)} ${f(land.x)} ${f(land.y)}`;
    const thick = t < 2.9 ? 1.3 : t < 4.62 ? 1.3 + 1.6 * at(t, 2.9, 3.3) : 2.9 - 1.9 * pull;
    stream.setAttribute('d', d); streamEdge.setAttribute('d', d);
    stream.setAttribute('stroke-width', f(thick)); streamEdge.setAttribute('stroke-width', f(thick + 1.6));
    stream.setAttribute('opacity', f(on)); streamEdge.setAttribute('opacity', f(on));
    // A red heart and steam once it's done.
    const u = (t - 5.2) / 1.25;
    love.setAttribute('opacity', u > 0 && u < 1 ? f(Math.sin(Math.PI * u)) : 0);
    if (u > 0 && u < 1) love.setAttribute('transform', `translate(${f(2 + 3 * Math.sin(u * 7))} ${f(-12 - 24 * u)}) scale(${f(.6 + .5 * HB.E.spring(Math.min(1, u * 2.5)))})`);
    steam.forEach((p, i) => {
      const v = (t - 5.1 - .35 * i) / 1.4, o = v > 0 && v < 1;
      p.setAttribute('opacity', o ? (.4 * Math.sin(Math.PI * v)).toFixed(3) : 0);
      if (o) p.setAttribute('transform', `translate(${f(-8 + 13 * i + 2 * Math.sin(v * 6 + i))} ${f(-8 - 16 * v)}) scale(1 ${f(.7 + .5 * v)})`);
    });
  }, 5.6);
}

export function latteLoader(host, label = 'Loading') {
	const player = hebrewsLatte3D(host);
	host.querySelector('svg')?.setAttribute('aria-label', label);
	return player;
}
