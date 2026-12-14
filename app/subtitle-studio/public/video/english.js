// Step 2: check the English. A sentence list with click-to-edit, "Needs a look" lines with the
// resolver's suggestion, find, "change it everywhere", play a line, and checked-to progress.
import { api, say, loadSentences, textHash, normText } from './api.js';
import { h, icon, fmt, toast } from './ui.js';
import { createPlayer } from './player.js';
import { mayChangeEverywhere, MAX_EVERYWHERE } from './commonwords.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Same word rule as the Worker's "change it everywhere".
const wordRe = (find) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(find)}(?![\\p{L}\\p{N}])`, 'giu');
const trimP = (x) => x.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** The small change between two versions of a line, as a find/replace pair, or null if it isn't small. */
function smallDiff(oldT, newT) {
	const a = oldT.trim().split(/\s+/);
	const b = newT.trim().split(/\s+/);
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	let j = 0;
	while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
	const am = a.slice(i, a.length - j);
	const bm = b.slice(i, b.length - j);
	if (!am.length || !bm.length || am.length > 3 || bm.length > 3) return null;
	const find = trimP(am.join(' '));
	const replace = trimP(bm.join(' '));
	return find && replace && find !== replace ? { find, replace } : null;
}

/** Split text into plain and highlighted parts. */
function highlight(text, unsure, query) {
	const marks = [];
	for (const w of unsure || []) if (w) marks.push([w, 'unsure']);
	if (query) marks.push([query, 'hit']);
	if (!marks.length) return [text];
	const re = new RegExp(marks.map(([w, k]) => (k === 'unsure' ? `(?<![\\p{L}\\p{N}])${esc(w)}(?![\\p{L}\\p{N}])` : esc(w))).join('|'), 'giu');
	const out = [];
	let last = 0;
	for (const m of text.matchAll(re)) {
		if (m.index > last) out.push(text.slice(last, m.index));
		const kind = query && m[0].toLowerCase() === query.toLowerCase() ? 'hit' : 'unsure';
		out.push(h('mark', { class: kind }, m[0]));
		last = m.index + m[0].length;
	}
	if (last < text.length) out.push(text.slice(last));
	return out;
}

/**
 * A candidate line with the words that differ from the current line marked. Words (or single Han
 * characters, which have no spaces) are matched by their longest common run; anything else is "changed".
 * Too long to compare cheaply: shown plain.
 */
export function diffParts(current, candidate) {
	const tok = (t) => t.match(/\p{Script=Han}|[^\s\p{Script=Han}]+|\s+/gu) || [];
	const a = tok(current);
	const b = tok(candidate);
	if (a.length * b.length > 40000) return [candidate];
	// lcs[i][j]: how many tokens a[i..] and b[j..] share in order.
	const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
	const out = [];
	const push = (t, changed) => {
		const last = out[out.length - 1];
		if (last && last.changed === changed) last.t += t;
		else out.push({ t, changed });
	};
	let i = 0;
	let j = 0;
	while (j < b.length) {
		if (i < a.length && a[i] === b[j]) (push(b[j], false), i++, j++);
		else if (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1]) i++;
		else (push(b[j], !/^\s+$/.test(b[j])), j++);
	}
	return out.map((p) => (p.changed ? h('mark', { class: 'chg' }, p.t) : p.t));
}

/**
 * "Ready-made choices" for one line that needs a look, shared by the English check and the
 * translation check: the line in context (muted), the current text, up to three whole candidate
 * lines as big A / B / C buttons with the changed words marked, a one-line reason, "Keep as it is"
 * and typing as the way out. Keys A/B/C choose, K keeps, Esc closes, while focus is in the panel.
 * `lines` is [{pos: 'before'|'after', label, text, lang, dir}] (the previous and next line), `current` {text, lang, dir}.
 * Callbacks may be async; the panel shows `busy` while one runs so a click can't go twice.
 */
export function choicePanel({ label, lines: around = [], current, options, reason, lang, dir, onPick, onKeep, onType, onClose, keepLabel = 'Keep as it is', extra }) {
	const LETTERS = ['A', 'B', 'C'];
	const cands = options.slice(0, 3);
	const ctxLine = (c) => h('p', { class: 'ctx' + (c.cls ? ' ' + c.cls : ''), lang: c.lang, dir: c.dir }, h('span', { class: 'ctx-label', text: c.label }), ' ', c.text);
	const btns = cands.map((text, i) => {
		const b = h(
			'button',
			{ type: 'button', class: 'choice', 'data-key': LETTERS[i], lang, dir, 'aria-label': `Choice ${LETTERS[i]}: ${text}` },
			h('span', { class: 'key', 'aria-hidden': 'true', text: LETTERS[i] }),
			h('span', { class: 'txt' }, diffParts(current.text || '', text)),
		);
		b.addEventListener('click', () => run(() => onPick(text)));
		return b;
	});
	const keep = h('button', { type: 'button', class: 'btn ghost', 'data-key': 'K', 'aria-label': `${keepLabel} (K)` }, keepLabel);
	keep.addEventListener('click', () => run(onKeep));
	const type = h('button', { type: 'button', class: 'btn' }, 'Type it');
	type.addEventListener('click', () => run(onType));
	const everything = [...btns, keep, type];
	let busy = false;
	async function run(fn) {
		if (busy) return;
		busy = true;
		for (const b of everything) b.disabled = true;
		try {
			await fn();
		} finally {
			// The caller usually redraws and this panel goes away; if it stays (a failed save), let it be used again.
			busy = false;
			for (const b of everything) b.disabled = false;
		}
	}
	const el = h(
		'div',
		{ class: 'choices', role: 'group', tabindex: '-1', 'aria-label': label },
		around.filter((c) => c.pos === 'before').map(ctxLine),
		h('p', { class: 'cur', lang: current.lang, dir: current.dir }, h('span', { class: 'ctx-label', text: current.label || 'Now' }), ' ', current.text || h('i', { text: '(nothing yet)' })),
		around.filter((c) => c.pos === 'after').map(ctxLine),
		h('div', { class: 'choice-list' }, btns),
		reason ? h('p', { class: 'why', text: reason }) : null,
		extra || null,
		h('div', { class: 'row' }, keep, type, h('span', { class: 'hint', text: `${cands.map((_, i) => LETTERS[i]).join(', ')} choose · K keeps · Esc closes` })),
	);
	el.addEventListener('keydown', (e) => {
		if (e.ctrlKey || e.metaKey || e.altKey || /^(TEXTAREA|INPUT)$/.test(e.target.tagName)) return;
		const k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
		const i = LETTERS.indexOf(k);
		if (i >= 0 && i < btns.length) (e.preventDefault(), btns[i].click());
		else if (k === 'K') (e.preventDefault(), keep.click());
		else if (k === 'Escape') (e.preventDefault(), e.stopPropagation(), onClose?.());
	});
	return el;
}

const load = (k, d) => {
	try {
		return JSON.parse(localStorage.getItem(k)) ?? d;
	} catch {
		return d;
	}
};

export async function mountEnglish(root, ctx) {
	const job = ctx.job;
	const id = job.id;
	const t0 = job.span_start ?? 0;
	const t1 = job.span_end ?? job.duration ?? 0;
	const player = createPlayer(id);
	let sentences = [];
	let filter = 'all';
	let query = '';
	let editing = null;
	let playing = null;
	const expanded = new Set();
	const notes = new Map(); // sid -> message shown on that line
	const dismissed = new Set(load(`hb-dismissed:${id}`, []));
	let fixes = []; // every "change it everywhere" on this job, from the Worker (GET /replaces), newest first
	const undoNotes = new Map(); // op -> what an undo left alone
	let checkedTo = load(`hb-checked:${id}`, t0);
	const rows = new Map();

	root.replaceChildren(h('div', { class: 'intro' }, h('p', { class: 'muted', text: 'Loading the transcript…' })));
	try {
		sentences = (await loadSentences(id)).sentences;
	} catch (e) {
		root.replaceChildren(h('div', { class: 'note problem', role: 'alert', text: say(e) }));
		return {};
	}

	const inSpan = (s) => s.end > t0 && s.start < t1;
	const lines = () => sentences.filter(inSpan);
	// The AI check decides (0.5.1): `decision` is fix (applied), ask (needs a look), note or keep (fine
	// as heard), or unchecked (the AI could not answer for it). Jobs from before 0.5.1 have no decision:
	// every suggestion needs a look, as it did then.
	const decision = (s) => s.suggest?.decision;
	const needsLook = (s) => s.kind === 'speech' && s.suggest && !dismissed.has(s.sid) && s.text === s.base && (!decision(s) || decision(s) === 'ask' || decision(s) === 'unchecked');
	const aiFixed = (s) => s.kind === 'speech' && decision(s) === 'fix' && typeof s.suggest.from === 'string' && s.text !== s.suggest.from;
	const unsure = (s) => s.kind === 'speech' && !!s.suggest && (s.suggest.words?.length > 0 || !!decision(s));
	const looks = () => lines().filter(needsLook);
	const SHOWN = { look: needsLook, ai: aiFixed, unsure };
	const suggestionOf = (s) => {
		const g = s.suggest || {};
		if (typeof g.suggest === 'string' && g.suggest.trim() && g.suggest.trim() !== s.text.trim()) return g.suggest.trim();
		if (g.to && g.words?.[0]) return s.text.replace(wordRe(g.words[0]), g.to);
		return null;
	};
	const countWord = (find) => sentences.reduce((n, s) => n + (s.kind === 'speech' ? (s.text.match(wordRe(find)) || []).length : 0), 0);

	// ---- the line list
	const list = h('ol', { class: 'lines', 'aria-label': 'Transcript' });
	const seen = new IntersectionObserver((entries) => {
		for (const en of entries) {
			if (en.isIntersecting || en.boundingClientRect.top > 0) continue;
			const end = Number(en.target.dataset.end);
			if (end > checkedTo) {
				checkedTo = end;
				drawChecked();
			}
		}
	});
	let saveTimer;
	function drawChecked() {
		const span = Math.max(t1 - t0, 1);
		checkedLbl.textContent = `Checked to ${fmt(Math.max(0, checkedTo - t0))}`;
		ofLbl.textContent = `of ${fmt(t1 - t0)}`;
		checkedBar.firstChild.style.width = `${Math.min(100, Math.max(0, ((checkedTo - t0) / span) * 100))}%`;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => localStorage.setItem(`hb-checked:${id}`, JSON.stringify(checkedTo)), 800);
	}

	function row(s) {
		const skip = s.kind !== 'speech';
		const fixed = !skip && s.text !== s.base;
		const look = needsLook(s);
		const li = h('li', { class: 'line' + (skip ? ' skip' : '') + (playing === s.sid ? ' playing' : ''), 'data-sid': s.sid, 'data-end': s.end });
		const play = h('button', { type: 'button', class: 'play', 'aria-label': `${playing === s.sid ? 'Pause' : 'Play'} ${fmt(s.start - t0)}`, onclick: () => playLine(s) }, icon(playing === s.sid ? 'pause' : 'play'));
		const time = h('span', { class: 'time', text: fmt(s.start - t0) });
		const body = h('div', { class: 'body' });
		const tags = h('div', { class: 'tags' });

		if (skip) {
			const lbl = s.kind === 'song' ? 'Music or singing' : s.kind === 'dropped' ? 'Left out' : 'No speech';
			body.append(h('p', { class: 'text', style: { padding: '6px 0', margin: '0', cursor: 'default' }, text: `[${lbl}, ${Math.round(s.end - s.start)} s]${s.kind === 'dropped' ? ' ' + s.text : ''}` }));
			tags.append(h('span', { class: 'tag', text: 'No subtitle' }), h('button', { type: 'button', class: 'btn small', onclick: () => setKind(s, 'speech'), 'aria-label': `Add a subtitle for ${fmt(s.start - t0)}` }, 'Add subtitle'));
		} else if (editing === s.sid) {
			body.append(editBox(s));
		} else {
			body.append(h('button', { type: 'button', class: 'text', 'aria-label': `Edit the line at ${fmt(s.start - t0)}`, onclick: () => startEdit(s) }, highlight(s.text, look || filter === 'unsure' ? s.suggest?.words : null, query)));
			const byAi = aiFixed(s);
			if (byAi) tags.append(h('button', { type: 'button', class: 'tag fixed', 'aria-expanded': String(filter === 'ai' || expanded.has(s.sid)), onclick: () => toggle(s), text: 'Fixed by AI' }));
			else if (fixed) tags.append(h('span', { class: 'tag fixed', text: 'Fixed' }));
			if (look) tags.append(h('button', { type: 'button', class: 'tag check', 'aria-expanded': String(filter === 'look' || expanded.has(s.sid)), onclick: () => toggle(s), text: 'Check' }));
		}
		const open = filter === 'look' || filter === 'unsure' || expanded.has(s.sid);
		if (editing !== s.sid && aiFixed(s) && (filter === 'ai' || expanded.has(s.sid))) body.append(undoPanel(s));
		else if (editing !== s.sid && open && (look || (filter === 'unsure' && s.text === s.base && suggestionOf(s)))) body.append(fixPanel(s));
		if (notes.has(s.sid)) body.append(h('p', { class: 'warnline', role: 'alert', text: notes.get(s.sid) }));
		li.append(play, time, body, tags);
		rows.set(s.sid, li);
		return li;
	}

	function redraw(sid) {
		const s = sentences.find((x) => x.sid === sid);
		const old = rows.get(sid);
		if (!s || !old) return;
		if (SHOWN[filter] && !SHOWN[filter](s) && editing !== sid) {
			old.remove();
			seen.unobserve(old);
			rows.delete(sid);
			return drawCounts();
		}
		const li = row(s);
		old.replaceWith(li);
		seen.unobserve(old);
		seen.observe(li);
		drawCounts();
	}

	function drawList() {
		const q = query.trim().toLowerCase();
		let ls = lines();
		if (SHOWN[filter]) ls = ls.filter(SHOWN[filter]);
		if (q) ls = ls.filter((s) => s.text.toLowerCase().includes(q));
		seen.disconnect();
		rows.clear();
		list.replaceChildren(...ls.map(row));
		if (!ls.length) {
			list.append(h('li', { class: 'hint', style: { padding: '24px 8px' }, text: q ? 'No line has that word.' : filter === 'look' ? 'Nothing left to look at. Switch to “All lines” to read the rest.' : filter === 'ai' ? 'The AI fixed nothing by itself.' : filter === 'unsure' ? 'No unsure words.' : 'No lines in the sermon.' }));
		}
		for (const li of rows.values()) seen.observe(li);
		drawCounts();
		drawReplace();
	}

	// ---- editing
	function startEdit(s) {
		const prev = editing;
		editing = s.sid;
		if (prev && prev !== s.sid) redraw(prev);
		redraw(s.sid);
		rows.get(s.sid)?.querySelector('textarea')?.focus();
	}
	function stopEdit(s) {
		editing = null;
		redraw(s.sid);
		rows.get(s.sid)?.querySelector('.text')?.focus();
	}
	function editBox(s) {
		const ta = h('textarea', { rows: Math.max(2, Math.ceil(s.text.length / 70)), 'aria-label': `Text of the line at ${fmt(s.start - t0)}` });
		ta.value = s.text;
		const save = h('button', { type: 'button', class: 'btn small solid', onclick: () => commit(s, ta.value) }, 'Save');
		ta.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') stopEdit(s);
			else if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				commit(s, ta.value);
			}
		});
		return h(
			'div',
			{ class: 'edit-box' },
			ta,
			h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'btn small ghost', onclick: () => stopEdit(s) }, 'Cancel'), h('button', { type: 'button', class: 'link', onclick: () => setKind(s, 'dropped') }, "Don't put a subtitle on this line"), h('span', { class: 'hint', text: 'Enter saves, Esc cancels' })),
		);
	}

	/** Save one English line. A line changed by someone else meanwhile is shown, not overwritten. */
	async function sendEdit(s, field, text) {
		try {
			const r = await api('POST', `/jobs/${id}/edits`, { edits: [{ sid: s.sid, field, text, base_hash: s.hash }] });
			if (r.conflicts.length) {
				// The conflict payload has no base or suggestion, so take the whole line from the server.
				const cur = r.conflicts[0].current;
				if (cur) Object.assign(s, { text: cur.text ?? s.text, hash: cur.hash ?? s.hash, kind: cur.kind ?? s.kind });
				try {
					const fresh = (await loadSentences(id)).sentences.find((x) => x.sid === s.sid);
					if (fresh) Object.assign(s, fresh);
				} catch {
					// keep what the conflict gave us
				}
				notes.set(s.sid, 'Someone changed this line just now. Their version is shown, and yours was not saved.');
				return false;
			}
			if (field === 'en') {
				s.text = normText(text);
				s.hash = await textHash(s.text);
			} else {
				s.kind = text;
				// The Worker keeps the same English hash for a kind change.
			}
			notes.delete(s.sid);
			return true;
		} catch (e) {
			notes.set(s.sid, say(e));
			if (e.code === 'locked') ctx.refresh().catch(() => {});
			return false;
		}
	}
	async function commit(s, text) {
		const t = normText(text);
		if (!t) {
			notes.set(s.sid, "A line can't be empty. Use “Don't put a subtitle on this line” instead.");
			return redraw(s.sid);
		}
		if (t !== s.text) await sendEdit(s, 'en', t);
		bump(s);
		editing = null;
		redraw(s.sid);
	}
	async function setKind(s, kind) {
		await sendEdit(s, 'kind', kind);
		editing = null;
		redraw(s.sid);
		drawCounts();
	}
	const bump = (s) => {
		if (s.end > checkedTo) ((checkedTo = s.end), drawChecked());
	};

	// ---- suggestions
	function toggle(s) {
		if (expanded.has(s.sid)) expanded.delete(s.sid);
		else expanded.add(s.sid);
		redraw(s.sid);
	}
	function keep(s) {
		dismissed.add(s.sid);
		localStorage.setItem(`hb-dismissed:${id}`, JSON.stringify([...dismissed]));
		bump(s);
		redraw(s.sid);
	}
	/** A line the AI fixed by itself: what it was, why, and one click back. */
	function undoPanel(s) {
		const g = s.suggest;
		const undo = async () => {
			bump(s);
			if (await sendEdit(s, 'en', g.from)) expanded.delete(s.sid);
			redraw(s.sid);
		};
		return h(
			'div',
			{ class: 'fix-panel', role: 'group', 'aria-label': `What the AI changed at ${fmt(s.start - t0)}` },
			h('div', { class: 'q' }, 'It was: ', h('span', { text: `“${g.from}”` })),
			g.why ? h('div', { class: 'why', text: g.why }) : null,
			h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: undo }, 'Undo'), h('button', { type: 'button', class: 'btn', onclick: () => startEdit(s) }, 'Type it')),
		);
	}

	/** The speech lines just before and after, to read a line in its place. */
	function neighbours(s) {
		const ls = lines().filter((x) => x.kind === 'speech');
		const i = ls.findIndex((x) => x.sid === s.sid);
		return { prev: i > 0 ? ls[i - 1] : null, next: i >= 0 ? ls[i + 1] || null : null };
	}
	/** The next line that needs a look after this one (taken before a save changes what needs a look). */
	const nextLook = (s) => looks().find((x) => x.start > s.start && x.sid !== s.sid)?.sid ?? null;
	/** Open that line's choices and put focus in them, so the next A/B/C is one key away. */
	function goTo(sid) {
		if (!sid) return;
		expanded.add(sid);
		if (!rows.has(sid)) return;
		redraw(sid);
		const li = rows.get(sid);
		li?.querySelector('.choices')?.focus({ preventScroll: true });
		li?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
	}
	/** Esc: fold the panel away where it can be folded; on the short list, back to the line itself. */
	function closeChoices(s) {
		if (expanded.delete(s.sid) && filter !== 'look' && filter !== 'unsure') redraw(s.sid);
		rows.get(s.sid)?.querySelector('.text')?.focus();
	}

	function fixPanel(s) {
		const sug = suggestionOf(s);
		const g = s.suggest || {};
		const diff = sug ? smallDiff(s.text, sug) : null;
		const n = diff ? countWord(diff.find) : 0;
		const offer = diff && mayChangeEverywhere(diff.find, diff.replace, n);
		const every = h('input', { type: 'checkbox' });
		const shown = diff ? diff.replace : sug;
		const use = async (text) => {
			bump(s);
			const after = nextLook(s);
			if (offer && every.checked && text === sug && (await previewEverywhere(diff.find, diff.replace))) return; // cancelled: just this line
			const ok = await sendEdit(s, 'en', text);
			if (ok) expanded.delete(s.sid);
			redraw(s.sid);
			if (ok) goTo(after);
		};
		// 0.6: whole candidate lines, suggestion first. Old jobs have none: the single-suggestion panel below.
		const picks = [sug, ...(g.options || [])].filter((o) => typeof o === 'string').map((o) => o.trim()).filter((o, i, all) => o && o !== s.text.trim() && all.indexOf(o) === i);
		if ((g.options || []).length && picks.length) {
			const at = fmt(s.start - t0);
			const near = neighbours(s);
			return choicePanel({
				label: `Choices for the line at ${at}`,
				lines: [near.prev && { pos: 'before', label: 'Before', text: near.prev.text }, near.next && { pos: 'after', label: 'After', text: near.next.text }].filter(Boolean),
				current: { text: s.text, label: 'Now' },
				options: picks,
				reason: g.reason || g.why,
				lang: 'en',
				onPick: use,
				onKeep: async () => {
					const after = nextLook(s);
					keep(s);
					goTo(after);
				},
				onType: () => startEdit(s),
				onClose: () => closeChoices(s),
				// Only the suggestion (A, when it is one of the choices) can go everywhere; B and C are this line.
				extra: offer && picks[0] === sug ? h('label', { class: 'check' }, every, h('span', { text: `If I pick A, also look at the other ${n - 1} ${n === 2 ? 'place' : 'places'} with “${diff.find}”` })) : null,
			});
		}
		const opts = (g.options || []).filter((o) => typeof o === 'string' && o.trim() && o.trim() !== sug && o.trim() !== s.text.trim()).slice(0, 2);
		return h(
			'div',
			{ class: 'fix-panel', role: 'group', 'aria-label': `Fix the line at ${fmt(s.start - t0)}` },
			sug
				? h('div', { class: 'q' }, diff ? ['Did they say ', h('span', { text: `“${shown}”` }), '?'] : ['A better version might be: ', h('span', { text: `“${shown}”` })])
				: h('div', { class: 'q', text: `We weren't sure about: ${(g.words || []).join(', ') || 'this line'}` }),
			g.why ? h('div', { class: 'why', text: g.why }) : null,
			h(
				'div',
				{ class: 'row' },
				sug ? h('button', { type: 'button', class: 'btn', onclick: () => use(sug) }, diff ? `Use “${shown}”` : 'Use this') : null,
				opts.map((o) => h('button', { type: 'button', class: 'btn', onclick: () => use(o.trim()), title: o }, 'Use: ' + (o.length > 40 ? o.slice(0, 38) + '…' : o))),
				h('button', { type: 'button', class: 'btn', onclick: () => startEdit(s) }, 'Type it'),
				h('button', { type: 'button', class: 'btn ghost', onclick: () => keep(s) }, sug ? 'Keep as it is' : 'Looks fine'),
			),
			offer ? h('label', { class: 'check' }, every, h('span', { text: `Also look at the other ${n - 1} ${n === 2 ? 'place' : 'places'} with “${diff.find}”` })) : null,
		);
	}

	// "Change it everywhere" (0.5.2): never in one click. The Worker counts the places and shows three;
	// the person presses "Change all n"; only a name or a church word may go on the word list.
	const dialog = h('dialog', { class: 'everywhere', 'aria-labelledby': 'ev-title' });
	async function previewEverywhere(find, replace) {
		let pv;
		try {
			pv = await api('POST', `/jobs/${id}/replace`, { find, replace, preview: true });
		} catch (e) {
			toast(say(e), true);
			return false;
		}
		if (!pv.count) {
			toast(`No line has “${find}” as a whole word.`, true);
			return false;
		}
		return new Promise((resolve) => {
			const done = (v) => (dialog.close(), resolve(v));
			const rememberBox = h('input', { type: 'checkbox' });
			const go = h('button', { type: 'button', class: 'btn solid' }, `Change all ${pv.count}`);
			go.addEventListener('click', async () => {
				go.disabled = true;
				done(await applyEverywhere(find, replace, pv.count, rememberBox.checked));
			});
			const tooMany = pv.count > MAX_EVERYWHERE;
			dialog.replaceChildren(
				...[
				h('h2', { id: 'ev-title', text: `Change “${find}” to “${replace}” in ${pv.count} ${pv.count === 1 ? 'place' : 'places'}?` }),
				!pv.name_like
					? h('p', { class: 'warnline', text: `“${find}” is ordinary English. Changing it everywhere usually changes lines that were right. Look at the lines below first.` })
					: tooMany
						? h('p', { class: 'warnline', text: `That is a lot of places for a name. Look at the lines below first.` })
						: null,
				h('p', { class: 'sub', text: pv.lines > 3 ? `Three of the ${pv.lines} lines:` : 'The lines:' }),
				h(
					'ul',
					{ class: 'ev-sample' },
					pv.sample.map((x) => h('li', {}, h('span', { class: 'muted', text: fmt(x.start - t0) + '  ' }), h('s', { text: x.before }), h('br'), h('span', { text: x.after }))),
				),
				pv.name_like ? h('label', { class: 'check' }, rememberBox, h('span', { text: 'Also add it to the church word list (for names and church words)' })) : null,
				h('p', { class: 'hint', text: 'You can undo it afterwards from “Fixed everywhere”.' }),
				h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'btn ghost', onclick: () => done(false) }, 'Cancel')),
				].filter(Boolean),
			);
			dialog.onclose = () => resolve(false);
			dialog.showModal();
		});
	}

	async function applyEverywhere(find, replace, confirm, remember) {
		try {
			const r = await api('POST', `/jobs/${id}/replace`, { find, replace, remember, confirm });
			sentences = (await loadSentences(id)).sentences;
			await loadFixes();
			drawList();
			toast(r.conflicts?.length ? `Changed ${r.applied.length} lines. ${r.conflicts.length} had just been edited by someone else and were left alone.` : `Changed “${find}” to “${replace}” in ${r.applied.length} ${r.applied.length === 1 ? 'line' : 'lines'}.`);
			return true;
		} catch (e) {
			toast(say(e), true);
			if (e.code === 'locked') ctx.refresh().catch(() => {});
			return false;
		}
	}

	async function loadFixes() {
		try {
			fixes = (await api('GET', `/jobs/${id}/replaces`)).replaces || [];
		} catch {
			fixes = [];
		}
		drawFixes();
	}

	async function undoFix(f, btn) {
		btn.disabled = true;
		try {
			const r = await api('POST', `/jobs/${id}/replaces/${encodeURIComponent(f.op)}/undo`, {});
			const left = r.changed_since || [];
			undoNotes.set(f.op, left.length ? `Put back ${r.restored.length}. ${left.length} changed since were left as they are: ${left.map((x) => (x.start != null ? fmt(x.start - t0) : x.sid)).join(', ')}.` : `Put back ${r.restored.length} ${r.restored.length === 1 ? 'line' : 'lines'}.`);
			sentences = (await loadSentences(id)).sentences;
			await loadFixes();
			drawList();
		} catch (e) {
			btn.disabled = false;
			toast(say(e), true);
		}
	}

	function playLine(s) {
		bump(s);
		player.play(s.start, s.end + 0.3, s.sid);
	}
	const offPlayer = player.on((tag, problem) => {
		const prev = playing;
		playing = tag;
		for (const sid of [prev, tag]) if (sid && rows.has(sid) && editing !== sid) redraw(sid);
		if (problem) toast(problem, true);
	});

	// ---- toolbar and sidebar
	const checkedLbl = h('span');
	const ofLbl = h('span', { class: 'muted' });
	const checkedBar = h('div', { class: 'bar', 'aria-hidden': 'true' }, h('span'));
	const allLbl = h('span');
	const lookLbl = h('span');
	const mk = (val, label) => {
		const inp = h('input', { type: 'radio', name: 'show', value: val, checked: filter === val || undefined });
		inp.addEventListener('change', () => {
			filter = val;
			drawList();
		});
		return [h('label', {}, inp, label), inp];
	};
	const aiLbl = h('span');
	const unsureLbl = h('span');
	const [allLab, allIn] = mk('all', allLbl);
	const [lookLab, lookIn] = mk('look', lookLbl);
	const [aiLab] = mk('ai', aiLbl);
	const [unsureLab] = mk('unsure', unsureLbl);
	function drawCounts() {
		const ls = lines();
		allLbl.textContent = `All ${ls.length} lines`;
		const k = looks().length;
		lookLbl.replaceChildren('Needs a look', h('span', { class: 'num-chip', text: String(k) }));
		aiLbl.textContent = `Fixed by AI (${ls.filter(aiFixed).length})`;
		unsureLbl.textContent = `All unsure words (${ls.filter(unsure).length})`;
	}
	const findIn = h('input', { type: 'search', id: 'find', placeholder: 'Find a word', autocomplete: 'off' });
	findIn.addEventListener('input', () => {
		query = findIn.value;
		drawList();
	});
	const replaceBox = h('div');
	function drawReplace() {
		const q = query.trim();
		const n = q ? countWord(q) : 0;
		if (!q || !n) return replaceBox.replaceChildren();
		const to = h('input', { type: 'text', id: 'repl', autocomplete: 'off', 'aria-label': 'Change it to' });
		const btn = h('button', { type: 'button', class: 'btn', onclick: async () => {
			const v = to.value.trim();
			if (!v || v === q) return void to.focus();
			btn.disabled = true;
			if (await previewEverywhere(q, v)) (findIn.value = ''), (query = ''), drawList();
			btn.disabled = false;
		} }, 'Change it everywhere…');
		replaceBox.replaceChildren(h('div', { class: 'replace-row' }, h('label', { class: 'field', for: 'repl' }, `Change “${q}” (found ${n} ${n === 1 ? 'time' : 'times'}) to`, to), btn));
	}
	const fixesBox = h('div');
	function drawFixes() {
		const what = (f) => (f.find ? [h('span', { text: f.find }), h('span', { 'aria-label': 'changed to', text: '→' }), h('b', { text: f.replace })] : [h('span', { text: `${f.lines} lines changed at once` })]);
		fixesBox.replaceChildren(
			fixes.length
				? h(
						'ul',
						{ class: 'fixes' },
						fixes.map((f) => {
							const btn = h('button', { type: 'button', class: 'link', onclick: () => undoFix(f, btn) }, 'Undo');
							return h(
								'li',
								{},
								...what(f),
								h('span', { class: 'n', text: `${f.lines} ${f.lines === 1 ? 'line' : 'lines'}` }),
								f.undone_at ? h('span', { class: 'n', text: 'undone' }) : btn,
								undoNotes.has(f.op) ? h('p', { class: 'hint', text: undoNotes.get(f.op) }) : null,
							);
						}),
					)
				: h('p', { class: 'hint', text: 'Nothing yet. When you change a name everywhere, it shows up here, with Undo.' }),
		);
	}
	// "Run the AI check again": back to the AI with the rules of 0.5.1. A confirm line, not a dialog.
	const again = h('div', { class: 'again' });
	function drawAgain(asking, problem) {
		if (!asking) {
			return again.replaceChildren(h('button', { type: 'button', class: 'link', onclick: () => drawAgain(true) }, 'Run the AI check again'), problem ? h('p', { class: 'warnline', role: 'alert', text: problem }) : '');
		}
		const go = h('button', { type: 'button', class: 'btn small solid' }, 'Run it again');
		go.addEventListener('click', async () => {
			go.disabled = true;
			try {
				ctx.setJob((await api('POST', `/jobs/${id}/recheck`, {})).job);
			} catch (e) {
				drawAgain(false, say(e));
				if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
			}
		});
		again.replaceChildren(
			h('p', { class: 'hint', text: 'The AI reads the sermon again and decides the unsure words afresh. Lines you changed stay as they are; its open questions are replaced. A few minutes.' }),
			h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'btn small ghost', onclick: () => drawAgain(false) }, 'Cancel')),
		);
	}
	drawAgain(false);
	const err = h('p', { class: 'warnline', role: 'alert' });
	const next = h('button', { type: 'button', class: 'btn primary' }, 'Next: languages and style', icon('arrow', 18));
	next.addEventListener('click', async () => {
		next.disabled = true;
		err.textContent = '';
		try {
			ctx.setJob((await api('POST', `/jobs/${id}/advance`, { from: 'english' })).job);
		} catch (e) {
			next.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
		}
	});

	const outside = sentences.length - lines().length;
	root.replaceChildren(
		h(
			'section',
			{ class: 'row', style: { justifyContent: 'space-between', alignItems: 'flex-end', gap: '24px' } },
			h('div', { class: 'intro' }, h('h1', { text: 'Check the English' }), h('p', { text: "The translation can only be as good as this. Click any line to fix it, and play a line to hear it. The AI has already fixed what it was sure of; “Needs a look” is only where the meaning depends on it." })),
			h('div', { class: 'checked', 'aria-label': 'Progress' }, h('div', { class: 'lbl' }, checkedLbl, ofLbl), checkedBar),
		),
		h(
			'div',
			{ class: 'cols' },
			h(
				'section',
				{ class: 'main', 'aria-label': 'Transcript' },
				h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Transcript tools' }, h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Show' }, allLab, lookLab), h('label', { class: 'find' }, h('span', { class: 'sr', text: 'Find in transcript' }), findIn)),
				h('div', { class: 'seg seg-minor', role: 'radiogroup', 'aria-label': 'Also show' }, aiLab, unsureLab),
				replaceBox,
				outside ? h('p', { class: 'hint', text: `${outside} lines before and after the sermon are left out.` }) : null,
				list,
			),
			h(
				'aside',
				{ style: { position: 'sticky', top: '24px' } },
				h('section', { class: 'well', 'aria-labelledby': 'ev' }, h('h2', { id: 'ev', text: 'Fixed everywhere' }), fixesBox),
				err,
				next,
				h('p', { class: 'hint', text: "You can move on before you finish: lines you haven't checked are translated as they are." }),
				again,
			),
		),
	);
	root.append(dialog);
	drawFixes();
	loadFixes();
	drawChecked();
	// Start on the short list when there is one.
	if (looks().length) {
		filter = 'look';
		lookIn.checked = true;
		allIn.checked = false;
	}
	drawList();
	return {
		destroy() {
			offPlayer();
			player.destroy();
			seen.disconnect();
			clearTimeout(saveTimer);
			localStorage.setItem(`hb-checked:${id}`, JSON.stringify(checkedTo));
		},
	};
}
