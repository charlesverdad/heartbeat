// The choices for one drink (tea, size, milk, strength, sugar, iced / extra hot, note), shared by the iPad and
// the phone. Only the choices the drink offers right now are shown (menu.js viewMenu: what's run out is gone).
// mountOptions(el, onChange) returns { show(item, drink), draft() }; drink is a drink from viewMenu().drinks.

import { SUGARS, LIMITS, fitItem } from './menu.js';
import { esc } from './common.js';

export { defaults } from './menu.js';

// Item as stored: no empty note, no false flags.
export function tidy(item) {
	const out = { ...item, note: (item.note ?? '').trim() };
	if (!out.note) delete out.note;
	if (!out.extraHot) delete out.extraHot;
	if (!out.iced) delete out.iced;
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
	let drink = null;

	function render() {
		const rows = [];
		const row = (label, html, cls = '') => rows.push(`<div class="opt ${cls}"><span class="opt-label">${label}</span>${html}</div>`);
		if (drink.teas.length > 1) row('Tea', seg('tea', drink.teas, draft.tea));
		if (drink.sizes.length > 1) row('Size', seg('size', drink.sizes, draft.size));
		if (drink.milk) row('Milk', seg('milk', drink.milk === 'optional' ? [{ id: '', label: 'No milk' }, ...drink.milks] : drink.milks, draft.milk, true));
		if (drink.strengths.length > 1) row('Strength', seg('strength', drink.strengths, draft.strength));
		row('Sugar', seg('sugar', SUGARS.map((n) => ({ id: n, label: n ? String(n) : 'None' })), draft.sugar));
		if (!drink.cold) {
			const serve = [{ id: 'hot', label: 'Hot' }, { id: 'extra', label: 'Extra hot' }, ...(drink.iced ? [{ id: 'iced', label: 'Iced' }] : [])];
			row('Serve', seg('serve', serve, draft.iced ? 'iced' : draft.extraHot ? 'extra' : 'hot'));
		}
		row('Note', `<input class="note-input" type="text" maxlength="${LIMITS.note}" placeholder="Anything else? e.g. half a sugar, in a mug" value="${esc(draft.note ?? '')}" enterkeyhint="done">`);
		el.innerHTML = rows.join('');
	}

	el.addEventListener('click', (e) => {
		const btn = e.target.closest('[data-key]');
		if (!btn || !draft) return;
		const key = btn.dataset.key;
		if (key === 'serve') {
			draft.extraHot = btn.dataset.val === 'extra';
			draft.iced = btn.dataset.val === 'iced';
		} else draft[key] = key === 'sugar' ? Number(btn.dataset.val) : btn.dataset.val || undefined;
		for (const b of btn.parentElement.querySelectorAll('[data-key]')) b.setAttribute('aria-checked', String(b === btn));
		onChange(draft);
	});
	el.addEventListener('input', (e) => {
		if (e.target.classList.contains('note-input') && draft) {
			draft.note = e.target.value;
			onChange(draft);
		}
	});

	return {
		show(item, forDrink) {
			drink = forDrink ?? null;
			// Something chosen earlier may have run out since (large cups, a tea): show what can be had now.
			draft = item && drink ? fitItem(item, drink) : null;
			if (draft && drink) render();
			else el.innerHTML = '';
		},
		draft: () => draft,
	};
}
