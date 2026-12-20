// Step 2: check the English. A sentence list with click-to-edit, "Needs a look" lines with the
// resolver's suggestion, find, "change it everywhere", play a line, and checked-to progress.
import { api, say, loadSentences, textHash, normText } from './api.js';
import { h, icon, fmt, toast } from './ui.js';
import { createPlayer } from './player.js';
import { mayChangeEverywhere, MAX_EVERYWHERE } from './commonwords.js';
import { redoButton } from './rewind.js';
import { notesBox } from './notes.js';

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

/**
 * A candidate line with the words that differ from the current line marked. Words (or single Han
 * characters, which have no spaces) are matched by their longest common run; anything else is "changed".
 * Too long to compare cheaply: shown plain.
 */
export function diffParts(current, candidate, loose = false) {
	const tok = (t) => t.match(/\p{Script=Han}|[^\s\p{Script=Han}]+|\s+/gu) || [];
	const key = loose ? (t) => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '') : (t) => t;
	const a = tok(current).map(key);
	const raw = tok(candidate);
	const b = raw.map(key);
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
		if (i < a.length && a[i] === b[j]) (push(raw[j], false), i++, j++);
		else if (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1]) i++;
		else (push(raw[j], !/^\s*$/.test(b[j])), j++);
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
	let playing = null;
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
	const SHOWN = { look: needsLook, ai: aiFixed };
	const suggestionOf = (s) => {
		const g = s.suggest || {};
		const from = s.base ?? s.text;
		if (typeof g.suggest === 'string' && g.suggest.trim() && g.suggest.trim() !== from.trim()) return g.suggest.trim();
		if (g.to && g.words?.[0]) return from.replace(wordRe(g.words[0]), g.to);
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

	// Lines answered in this visit stay on screen (with the choice lit) until the list is drawn again,
	// so the list doesn't jump under the person's finger.
	const answered = new Set();
	const drafts = new Map(); // sid -> typed text not saved yet
	let leaving = false; // the page is being hidden or closed: saves must outlive it (keepalive)
	const offers = new Map(); // sid -> {find, replace, n}: "change it everywhere" after a pick

	/** The whole-line choices for a line that needs a look: as it is first, then the AI's. */
	function choicesOf(s) {
		const g = s.suggest || {};
		const sug = suggestionOf(s);
		return [sug, ...(g.options || [])].filter((o) => typeof o === 'string').map((o) => o.trim()).filter((o, i, all) => o && o !== s.base.trim() && all.indexOf(o) === i);
	}

	function autosize(ta) {
		ta.style.height = 'auto';
		ta.style.height = `${ta.scrollHeight + 2}px`;
	}

	function row(s) {
		const skip = s.kind !== 'speech';
		const li = h('li', { class: 'line' + (skip ? ' skip' : '') + (playing === s.sid ? ' playing' : ''), 'data-sid': s.sid, 'data-end': s.end });
		const play = h('button', { type: 'button', class: 'play', 'aria-label': `${playing === s.sid ? 'Pause' : 'Play'} ${fmt(s.start - t0)}`, onclick: () => playLine(s) }, icon(playing === s.sid ? 'pause' : 'play'), h('span', { class: 'time', text: fmt(s.start - t0) }));
		const body = h('div', { class: 'body' });

		if (skip) {
			const lbl = s.kind === 'song' ? 'Music' : s.kind === 'dropped' ? 'No subtitle' : 'No speech';
			body.append(h('p', { class: 'skipline' }, h('span', { text: `${lbl}${s.kind === 'dropped' ? ': ' + s.text : ''}` }), h('button', { type: 'button', class: 'link', onclick: () => setKind(s, 'speech') }, 'Add subtitle')));
			li.append(play, body);
			rows.set(s.sid, li);
			return li;
		}

		const ta = h('textarea', { class: 'linebox', rows: 1, spellcheck: 'true', 'aria-label': `The line at ${fmt(s.start - t0)}` });
		ta.value = drafts.get(s.sid) ?? s.text;
		ta.addEventListener('input', () => {
			autosize(ta);
			if (normText(ta.value) !== s.text) drafts.set(s.sid, ta.value);
			else drafts.delete(s.sid);
		});
		ta.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), ta.blur());
			else if (e.key === 'Escape') ((ta.value = s.text), drafts.delete(s.sid), ta.blur());
		});
		ta.addEventListener('blur', () => {
			if (normText(ta.value) !== s.text) commit(s, ta.value);
		});
		requestAnimationFrame(() => autosize(ta));
		body.append(ta);

		const look = needsLook(s) || answered.has(s.sid);
		if (look) {
			const g = s.suggest || {};
			const opts = choicesOf(s);
			if (g.why || g.reason) body.append(h('p', { class: 'why', text: g.why || g.reason }));
			const asHeard = s.text === s.base;
			if (opts.length) {
				body.append(
					h(
						'div',
						{ class: 'opts', role: 'group', 'aria-label': `Other ways to hear the line at ${fmt(s.start - t0)}` },
						opts.map((o) => {
							const on = o === s.text;
							const b = h('button', { type: 'button', 'aria-pressed': String(on), class: 'pick' + (on ? ' on' : '') }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'txt' }, diffParts(s.base, o, true)));
							b.addEventListener('click', () => pick(s, o));
							return b;
						}),
					),
				);
			}
			const keepIt = h('button', { type: 'button', class: 'pick keep' + (asHeard && answered.has(s.sid) ? ' on' : ''), 'aria-pressed': String(asHeard && answered.has(s.sid)) }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'txt', text: 'It’s right as it is' }));
			keepIt.addEventListener('click', () => pick(s, s.base));
			body.append(h('div', { class: 'opts' }, keepIt));
		}
		if (aiFixed(s) && !look) {
			const back = h('button', { type: 'button', class: 'link' }, 'Put back');
			back.addEventListener('click', async () => {
				if (await sendEdit(s, 'en', s.suggest.from)) (drafts.delete(s.sid), bump(s));
				redraw(s.sid);
			});
			body.append(h('p', { class: 'aiwas' }, h('span', { class: 'tag fixed', text: 'AI changed' }), ' heard: ', h('s', { text: s.suggest.from }), ' ', back));
		}
		const off = offers.get(s.sid);
		if (off) {
			const b = h('button', { type: 'button', class: 'btn small' }, `Change “${off.find}” to “${off.replace}” in ${off.n - 1} other ${off.n === 2 ? 'line' : 'lines'} too`);
			b.addEventListener('click', async () => {
				offers.delete(s.sid);
				if (!(await previewEverywhere(off.find, off.replace))) redraw(s.sid);
			});
			body.append(h('p', { class: 'row' }, b));
		}
		if (notes.has(s.sid)) body.append(h('p', { class: 'warnline', role: 'alert', text: notes.get(s.sid) }));
		const drop = h('button', { type: 'button', class: 'link quiet', title: 'No subtitle for this line' }, 'Leave out');
		drop.addEventListener('click', () => setKind(s, 'dropped'));
		li.append(play, body, h('div', { class: 'tags' }, drop));
		rows.set(s.sid, li);
		return li;
	}

	/** Pick one of a line's choices (the first is the line as heard). */
	async function pick(s, text) {
		answered.add(s.sid);
		bump(s);
		const keepAsHeard = () => (dismissed.add(s.sid), localStorage.setItem(`hb-dismissed:${id}`, JSON.stringify([...dismissed])));
		if (text === s.text) return void (drafts.delete(s.sid), text === s.base && keepAsHeard(), redraw(s.sid));
		const before = s.text;
		if (await sendEdit(s, 'en', text)) {
			drafts.delete(s.sid);
			if (text === s.base) keepAsHeard();
			const d = smallDiff(before, text);
			const n = d ? countWord(d.find) : 0;
			if (d && n > 0 && mayChangeEverywhere(d.find, d.replace, n + 1)) offers.set(s.sid, { ...d, n: n + 1 });
			else offers.delete(s.sid);
		}
		redraw(s.sid);
	}

	function redraw(sid) {
		const s = sentences.find((x) => x.sid === sid);
		const old = rows.get(sid);
		if (!s || !old) return;
		if (SHOWN[filter] && !SHOWN[filter](s) && !answered.has(sid)) {
			old.remove();
			seen.unobserve(old);
			rows.delete(sid);
			return drawCounts();
		}
		const act = document.activeElement;
		const focused = old.contains(act) && act.tagName === 'TEXTAREA' ? [act.selectionStart, act.selectionEnd] : null;
		const li = row(s);
		old.replaceWith(li);
		if (focused) {
			const ta = li.querySelector('textarea');
			ta?.focus({ preventScroll: true });
			ta?.setSelectionRange(...focused);
		}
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
		answered.clear();
		offers.clear();
		list.replaceChildren(...ls.map(row));
		if (!ls.length) {
			list.append(h('li', { class: 'hint', style: { padding: '24px 8px' }, text: q ? 'No line has that word.' : filter === 'look' ? 'All done.' : filter === 'ai' ? 'The AI changed nothing.' : 'No lines.' }));
		}
		for (const li of rows.values()) seen.observe(li);
		drawCounts();
		drawReplace();
	}

	/** Save one English line. A line changed by someone else meanwhile is shown, not overwritten. */
	// One save at a time per line: typing then tapping a choice must not race on the same base hash.
	const queue = new Map();
	function sendEdit(s, field, text) {
		const run = (queue.get(s.sid) || Promise.resolve()).then(() => sendEditNow(s, field, text));
		queue.set(s.sid, run.catch(() => {}));
		return run;
	}
	async function sendEditNow(s, field, text) {
		if (field === 'en' && normText(text) === s.text) return true;
		try {
			const r = await api('POST', `/jobs/${id}/edits`, { edits: [{ sid: s.sid, field, text, base_hash: s.hash }] }, { keepalive: leaving });
			if (r.conflicts.length) {
				const cur = r.conflicts[0].current;
				if (cur) Object.assign(s, { text: cur.text ?? s.text, hash: cur.hash ?? s.hash, kind: cur.kind ?? s.kind });
				try {
					const fresh = (await loadSentences(id)).sentences.find((x) => x.sid === s.sid);
					if (fresh) Object.assign(s, fresh);
				} catch {
					// keep what the conflict gave us
				}
				drafts.delete(s.sid);
				notes.set(s.sid, 'Someone else just changed this line. Theirs is shown.');
				return false;
			}
			if (field === 'en') {
				s.text = normText(text);
				s.hash = await textHash(s.text);
			} else {
				s.kind = text;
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
			notes.set(s.sid, 'A line can’t be empty. Use “Leave out” instead.');
			return redraw(s.sid);
		}
		// What the person typed stays in the box (drafts) until a save lands; a failed save keeps it.
		answered.add(s.sid);
		if (t !== s.text && (await sendEdit(s, 'en', t))) {
			if (normText(drafts.get(s.sid) ?? '') === t) drafts.delete(s.sid);
			toast('Saved.');
		}
		bump(s);
		redraw(s.sid);
	}
	async function setKind(s, kind) {
		await sendEdit(s, 'kind', kind);
		redraw(s.sid);
		drawCounts();
	}
	const bump = (s) => {
		if (s.end > checkedTo) ((checkedTo = s.end), drawChecked());
	};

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
		for (const sid of [prev, tag]) if (sid && rows.has(sid) && !rows.get(sid).contains(document.activeElement)) redraw(sid);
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
	const [allLab, allIn] = mk('all', allLbl);
	const [lookLab, lookIn] = mk('look', lookLbl);
	const [aiLab, aiIn] = mk('ai', aiLbl);
	function drawCounts() {
		const ls = lines();
		allLbl.textContent = `All ${ls.length}`;
		const k = looks().length;
		lookLbl.replaceChildren('To check', h('span', { class: 'num-chip', text: String(k) }));
		aiLbl.textContent = `AI changed ${ls.filter(aiFixed).length}`;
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
				: h('p', { class: 'hint', text: 'Nothing yet.' }),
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
			h('p', { class: 'hint', text: 'Lines you changed are kept. A few minutes.' }),
			h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'btn small ghost', onclick: () => drawAgain(false) }, 'Cancel')),
		);
	}
	drawAgain(false);
	const err = h('p', { class: 'warnline', role: 'alert' });
	const next = h('button', { type: 'button', class: 'btn primary' }, 'Next', icon('arrow', 18));
	next.addEventListener('click', async () => {
		next.disabled = true;
		err.textContent = '';
		try {
			await Promise.all([...queue.values()]);
			if (drafts.size) throw new Error('A line could not be saved. Look at the line marked in red.');
			ctx.setJob((await api('POST', `/jobs/${id}/advance`, { from: 'english' })).job);
		} catch (e) {
			next.disabled = false;
			err.textContent = say(e);
			if (e.code === 'wrong_state') ctx.refresh().catch(() => {});
		}
	});

		root.replaceChildren(
		h(
			'section',
			{ class: 'row', style: { justifyContent: 'space-between', alignItems: 'flex-end', gap: '24px' } },
			h('div', { class: 'intro' }, h('h1', { text: 'Check the English' }), h('p', { text: 'Tap ▶ to listen. Tap a line to fix it. Where there are choices, tap the one you hear.' })),
			h('div', { class: 'checked', 'aria-label': 'Progress' }, h('div', { class: 'lbl' }, checkedLbl, ofLbl), checkedBar),
		),
		h(
			'div',
			{ class: 'cols' },
			h(
				'section',
				{ class: 'main', 'aria-label': 'Transcript' },
				h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Transcript tools' }, h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Show' }, lookLab, aiLab, allLab), h('label', { class: 'find' }, h('span', { class: 'sr', text: 'Find in transcript' }), findIn)),
				
				replaceBox,
				list,
			),
			h(
				'aside',
				{ style: { position: 'sticky', top: '24px' } },
				h('section', { class: 'well', 'aria-labelledby': 'ev' }, h('h2', { id: 'ev', text: 'Changed everywhere' }), fixesBox),
				err,
				h('section', { class: 'well' }, notesBox({ job: ctx.job })),
				again,
				h('p', {}, redoButton(ctx, 'english', 'Write out the English again') || ''),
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
	// Blur never fires on a reload, a closed tab or an app switch: save what is typed then.
	const flush = () => {
		const a = document.activeElement;
		if (a?.classList?.contains('linebox')) a.blur();
		for (const [sid, text] of drafts) {
			const s = sentences.find((x) => x.sid === sid);
			if (s && normText(text) && normText(text) !== s.text) commit(s, text);
		}
	};
	const onHide = () => {
		leaving = document.visibilityState === 'hidden';
		if (leaving) flush();
	};
	const onLeave = (e) => {
		leaving = true;
		flush();
		if (drafts.size) e.preventDefault();
	};
	document.addEventListener('visibilitychange', onHide);
	window.addEventListener('beforeunload', onLeave);
	next.addEventListener('click', flush, { capture: true });
	ctx.setNext(next);
	return {
		destroy() {
			flush();
			document.removeEventListener('visibilitychange', onHide);
			window.removeEventListener('beforeunload', onLeave);
			offPlayer();
			player.destroy();
			seen.disconnect();
			clearTimeout(saveTimer);
			localStorage.setItem(`hb-checked:${id}`, JSON.stringify(checkedTo));
		},
	};
}
