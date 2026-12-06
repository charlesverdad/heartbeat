// The choices for one drink (size, milk, strength, sugar, extra hot, note), shared by the iPad and the phone.
// mountOptions(el, onChange) returns { show(draft), draft() }; the draft is a plain item for menu.js.

import { DRINKS, MILKS, SIZES, STRENGTHS, TEAS, SUGARS, LIMITS, byId } from './menu.js';
import { esc } from './common.js';

export function defaults(drinkId) {
	const drink = byId(DRINKS, drinkId);
	const item = { drink: drink.id, sugar: 0 };
	if (drink.sizes) item.size = 'regular';
	if (drink.milk === 'required') item.milk = 'full';
	if (drink.strength) item.strength = 'regular';
	if (drink.tea) item.tea = TEAS[0].id;
	return item;
}

// Item as stored: no empty note, no false extraHot.
export function tidy(item) {
	const out = { ...item, note: (item.note ?? '').trim() };
	if (!out.note) delete out.note;
	if (!out.extraHot) delete out.extraHot;
	if (!out.milk) delete out.milk;
	delete out.done;
	return out;
}

const seg = (key, options, current, dot) =>
	`<div class="choices" role="radiogroup">${options
		.map(
			(o) =>
				`<button type="button" class="choice" role="radio" data-key="${key}" data-val="${esc(o.id)}" aria-checked="${String(o.id) === String(current ?? '')}">${dot && o.id ? `<span class="milk-dot milk-${o.id}"></span>` : ''}${esc(o.label)}</button>`,
		)
		.join('')}</div>`;

export function mountOptions(el, onChange = () => {}) {
	let draft = null;

	function render() {
		const drink = byId(DRINKS, draft.drink);
		const rows = [];
		const row = (label, html, cls = '') => rows.push(`<div class="opt ${cls}"><span class="opt-label">${label}</span>${html}</div>`);
		if (drink.tea) row('Tea', seg('tea', TEAS, draft.tea));
		if (drink.sizes) row('Size', seg('size', SIZES, draft.size));
		if (drink.milk) row('Milk', seg('milk', drink.milk === 'optional' ? [{ id: '', label: 'No milk' }, ...MILKS] : MILKS, draft.milk, true));
		if (drink.strength) row('Strength', seg('strength', STRENGTHS, draft.strength));
		row(
			'Sugar',
			`${seg('sugar', SUGARS.map((n) => ({ id: n, label: n ? String(n) : 'None' })), draft.sugar)}
			<button type="button" class="choice hot" data-key="extraHot" aria-pressed="${!!draft.extraHot}">Extra hot</button>`,
		);
		row('Note', `<input class="note-input" type="text" maxlength="${LIMITS.note}" placeholder="Anything else? e.g. half a sugar, in a mug" value="${esc(draft.note ?? '')}" enterkeyhint="done">`);
		el.innerHTML = rows.join('');
	}

	el.addEventListener('click', (e) => {
		const btn = e.target.closest('[data-key]');
		if (!btn || !draft) return;
		const key = btn.dataset.key;
		if (key === 'extraHot') {
			draft.extraHot = !draft.extraHot;
			btn.setAttribute('aria-pressed', String(draft.extraHot));
		} else {
			draft[key] = key === 'sugar' ? Number(btn.dataset.val) : btn.dataset.val || undefined;
			for (const b of btn.parentElement.querySelectorAll('[data-key]')) b.setAttribute('aria-checked', String(b === btn));
		}
		onChange(draft);
	});
	el.addEventListener('input', (e) => {
		if (e.target.classList.contains('note-input') && draft) {
			draft.note = e.target.value;
			onChange(draft);
		}
	});

	return {
		show(item) {
			draft = item ? { ...item } : null;
			if (draft) render();
			else el.innerHTML = '';
		},
		draft: () => draft,
	};
}
