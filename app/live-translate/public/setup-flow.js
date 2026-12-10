// The operator's guided setup: room, where captions go, languages, audio, today's details.
// It adds no controls of its own for settings: the existing elements are reused. Big cards forward clicks to the real
// room select and language checkboxes, and the audio and "today" blocks are moved into the flow while it is open and
// put back where they came from when it closes, so every id and handler in operator.js keeps working.
import { DESTS, normalizeDest, sectionsFor } from '/setup.mjs';

const DEST_INFO = {
	phones: ['Phones in the room', 'People scan a QR code or open a link and read along on their own phone.'],
	projector: ['Projector (FreeShow)', 'Captions on the big screen through a FreeShow overlay link.'],
	livestream: ['Livestream', 'Captions burned into the stream picture, through the same overlay link in your stream software.'],
	zoom: ['Zoom', "Captions inside a Zoom meeting: paste Zoom's caption link, and/or share the camera page."],
};
const DEST_LABEL = { phones: 'Phones', projector: 'Projector (FreeShow)', livestream: 'Livestream', zoom: 'Zoom' };
const NATIVE = { vi: 'Tiếng Việt', fa: 'فارسی', 'zh-Hant': '繁體中文' };
const STEPS = ['room', 'dest', 'lang', 'audio', 'today', 'done'];
const DEFAULT_DEST = ['phones', 'projector'];
const SECTION_OF = { phones: 'sec-phones', projector: 'sec-freeshow', livestream: 'sec-freeshow', zoom: 'sec-zoom' };

/** api: { $, settings, save, isRunning }. Returns { apply, open }. */
export function initSetup({ $, settings, save, isRunning }) {
	const root = $('setup');
	const homes = new Map(); // moved element -> the placeholder left where it lived
	let step = 0;
	let dest = [];
	let langNote = '';

	const adopt = (id, slotId, before = null) => {
		const el = $(id);
		if (homes.has(el)) return;
		const mark = document.createComment(id);
		el.replaceWith(mark);
		homes.set(el, mark);
		before ? $(slotId).insertBefore(el, before) : $(slotId).append(el);
	};
	const restoreAll = () => {
		for (const [el, mark] of homes) mark.replaceWith(el);
		homes.clear();
	};

	function card(group, text, small, checked, onclick) {
		const b = document.createElement('button');
		b.type = 'button';
		b.className = 'choice';
		b.setAttribute('role', group === 'radiogroup' ? 'radio' : 'checkbox');
		b.setAttribute('aria-checked', String(checked));
		b.append(text);
		if (small) {
			const s = document.createElement('small');
			s.textContent = small;
			b.append(s);
		}
		b.onclick = onclick;
		return b;
	}

	// ---- applying a saved setup to the console
	function apply() {
		const done = !!normalizeDest(settings.setup?.dest);
		const d = normalizeDest(settings.setup?.dest) || DESTS;
		const sec = sectionsFor(d);
		$('sec-phones').hidden = !sec.phones;
		$('sec-freeshow').hidden = !sec.freeshow;
		$('sec-zoom').hidden = !sec.zoom;
		const projector = d.includes('projector');
		// Zoom alone still needs this section: its look options (lines, size, box) style the camera page too.
		$('fs-title').textContent = projector ? 'FreeShow overlay' : d.includes('livestream') ? 'Livestream overlay' : 'Caption look';
		$('fs-hint').hidden = $('fs-file-row').hidden = $('fs-howto').hidden = !projector;
		$('ls-hint').hidden = !d.includes('livestream');
		// The overlay link is for FreeShow or stream software; for Zoom alone the camera page link is the one to use.
		$('overlay-row').hidden = !projector && !d.includes('livestream');
		// A Zoom link left behind with its section hidden would keep sending captions that nobody can see or stop.
		if (!sec.zoom && settings.zoomUrl) $('zoom-clear').click();
		// Two-way likewise: Start would ask for a Zoom window, with the tick that turns it off out of sight.
		if (!sec.zoom && settings.twoWay) {
			$('two-way').checked = false;
			$('two-way').dispatchEvent(new Event('change'));
		}
		$('cam-look').textContent = $('fs-title').textContent;
		$('setup-open').textContent = done ? 'Set up again' : 'Set up';
		// What setup left out can be added back from the console, without going through setup again.
		const missing = done ? DESTS.filter((k) => !d.includes(k)) : [];
		$('sec-more').hidden = !missing.length;
		$('more-dests').replaceChildren(
			...missing.map((k) => {
				const b = document.createElement('button');
				b.type = 'button';
				b.textContent = `+ ${DEST_LABEL[k]}`;
				b.title = DEST_INFO[k][1];
				b.onclick = () => {
					settings.setup = { ...settings.setup, dest: normalizeDest([...d, k]) };
					save();
					apply();
					$(SECTION_OF[k])?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
				};
				return b;
			}),
		);
	}

	// ---- steps
	function renderRoom() {
		const box = $('room-choices');
		box.replaceChildren(
			...[...$('room').options].map((o) =>
				card('radiogroup', o.textContent, '', o.value === $('room').value, () => {
					$('room').value = o.value;
					$('room').dispatchEvent(new Event('change'));
					renderRoom();
				}),
			),
		);
	}

	function renderDest() {
		$('dest-choices').replaceChildren(
			...DESTS.map((k) =>
				card('group', DEST_INFO[k][0], DEST_INFO[k][1], dest.includes(k), () => {
					dest = dest.includes(k) ? dest.filter((x) => x !== k) : DESTS.filter((x) => x === k || dest.includes(x));
					renderDest();
					buttons();
				}),
			),
		);
		$('setup-zoom-slot').hidden = !dest.includes('zoom');
		$('setup-cam').href = $('cam-link').href;
	}

	function renderLang() {
		const boxes = [...document.querySelectorAll('input[name=target]')];
		$('lang-choices').replaceChildren(
			...boxes.map((cb) => {
				const name = cb.parentElement.textContent.trim();
				return card('group', name, NATIVE[cb.value] || '', cb.checked, () => {
					const want = !cb.checked;
					cb.click(); // the console's own handler enforces "1 to 2"
					langNote = cb.checked !== want ? (want ? 'Three at most.' : 'Keep at least one language.') : '';
					renderLang();
				});
			}),
		);
		$('lang-note').textContent = langNote;
	}

	function renderAudio() {
		$('setup-zoom-audio').hidden = !dest.includes('zoom');
	}

	function renderDone() {
		const rows = [];
		const mic = $('mic').selectedOptions[0]?.textContent;
		const names = $('extra').value.split('\n').filter((s) => s.trim()).length;
		rows.push(['Room', $('room').selectedOptions[0]?.textContent || ''], ['Captions go to', dest.map((d) => DEST_LABEL[d]).join(', ')]);
		if (dest.includes('zoom')) rows.push(['Zoom link', settings.zoomUrl ? 'Pasted' : 'None yet (fine if you share the camera page)']);
		rows.push(
			['Languages', settings.targets.map((t) => document.querySelector(`input[name=target][value="${t}"]`)?.parentElement.textContent.trim() || t).join(', ')],
			['Audio input', mic || 'Not chosen yet'],
			['Passage', $('passage').value.trim() || 'None'],
			['Context and names', `${$('notes').value.trim() ? 'Context given' : 'No context'}, ${names} name${names === 1 ? '' : 's'}`],
		);
		$('setup-summary').replaceChildren(
			...rows.map(([k, v]) => {
				const d = document.createElement('div');
				const dt = document.createElement('dt');
				const dd = document.createElement('dd');
				dt.textContent = k;
				dd.textContent = v;
				d.append(dt, dd);
				return d;
			}),
		);
	}

	function buttons() {
		$('setup-back').disabled = step === 0;
		$('setup-next').textContent = STEPS[step] === 'done' ? 'Open the console' : STEPS[step] === 'today' ? 'Review' : 'Next';
		$('setup-next').disabled = STEPS[step] === 'dest' && !dest.length;
	}

	function show(i) {
		step = Math.max(0, Math.min(STEPS.length - 1, i));
		const name = STEPS[step];
		for (const s of root.querySelectorAll('.step')) s.hidden = s.dataset.step !== name;
		({ room: renderRoom, dest: renderDest, lang: renderLang, audio: renderAudio, done: renderDone })[name]?.();
		$('setup-count').textContent = name === 'done' ? 'All set' : `Step ${step + 1} of ${STEPS.length - 1}`;
		$('stepper').replaceChildren(
			...STEPS.map((_, n) => {
				const li = document.createElement('li');
				li.className = n < step ? 'done' : n === step ? 'here' : '';
				return li;
			}),
		);
		buttons();
		root.scrollTop = 0;
		root.querySelector(`.step[data-step=${name}] h1`)?.focus({ preventScroll: true });
	}

	// ---- open / close
	const page = () => document.querySelectorAll('.topbar, .hero, .layout');
	function open() {
		if (isRunning() || !root.hidden) return;
		dest = normalizeDest(settings.setup?.dest) || normalizeDest([...DEFAULT_DEST, ...(settings.zoomUrl ? ['zoom'] : [])]);
		adopt('mic-block', 'setup-mic-slot');
		adopt('today-block', 'setup-today-slot');
		adopt('zoom-fields', 'setup-zoom-slot');
		const done = !!normalizeDest(settings.setup?.dest);
		$('setup-skip').textContent = done ? 'Cancel' : 'Skip, show everything';
		root.hidden = false;
		for (const n of page()) n.inert = true;
		show(0);
	}

	function close() {
		restoreAll();
		root.hidden = true;
		for (const n of page()) n.inert = false;
		$('setup-open').focus({ preventScroll: true });
	}

	function finish(all = false) {
		settings.setup = { v: 1, dest: all ? [...DESTS] : dest };
		save();
		close();
		apply();
	}

	$('setup-open').onclick = open;
	$('setup-back').onclick = () => show(step - 1);
	$('setup-next').onclick = () => (STEPS[step] === 'done' ? finish() : show(step + 1));
	$('setup-skip').onclick = () => (normalizeDest(settings.setup?.dest) ? close() : finish(true));
	$('setup-pick-share').onclick = () => {
		if ([...$('mic').options].some((o) => o.value === 'share')) {
			$('mic').value = 'share';
			$('mic').dispatchEvent(new Event('change'));
		} else $('mic-note').textContent = 'Allow microphone access first (the ↻ button), then choose Another app or tab.';
	};
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && !root.hidden && normalizeDest(settings.setup?.dest)) close();
	});

	apply();
	return { open, apply };
}
