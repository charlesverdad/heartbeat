// The barista's Menu sheet: tap what has run out, switch drinks on and off, change a drink or add one.
// Everything goes through menustore.js; station.js re-renders the drink grid when the menu changes.

import { STOCK, STOCK_GROUPS, GROUPS, ICONS, TONES, NEEDABLE, LIMITS, byId, viewMenu } from './menu.js';
import { drinkIcon, esc, toast, replay } from './common.js';

const $ = (id) => document.getElementById(id);

const MILK_MODES = [
	{ id: 'required', label: 'With milk' },
	{ id: 'optional', label: 'Milk optional' },
	{ id: false, label: 'No milk' },
];
const FLAGS = [
	{ key: 'sizes', label: 'Regular & large' },
	{ key: 'strength', label: 'Strength & decaf' },
	{ key: 'iced', label: 'Can be iced' },
	{ key: 'cold', label: 'Always cold' },
	{ key: 'tea', label: 'Choice of tea' },
];
const ICON_NAMES = { cup: 'Cup', glass: 'Glass', small: 'Small cup', mug: 'Mug', iced: 'Iced glass' };

export function describeDrink(d) {
	const bits = [d.milk === 'required' ? 'Milk' : d.milk === 'optional' ? 'Milk optional' : 'No milk'];
	if (d.sizes) bits.push('Sizes');
	if (d.strength) bits.push('Strength');
	if (d.iced) bits.push('Iced');
	if (d.cold) bits.push('Always cold');
	if (d.tea) bits.push('Tea choice');
	for (const n of d.needs ?? []) bits.push(`Needs ${byId(STOCK, n).label.toLowerCase()}`);
	return bits.join(' · ');
}

export function mountMenuEditor(menuStore) {
	// ---------- The Menu sheet ----------
	function render() {
		const menu = menuStore.get();
		const view = viewMenu(menu);
		const out = new Set(menu.out);
		$('stock').innerHTML = STOCK_GROUPS.map(
			(g) => `<div class="stock-group"><span class="opt-label">${g.label}</span><div class="choices">${STOCK.filter((s) => s.group === g.id)
				.map(
					(s) =>
						`<button type="button" class="choice stock-chip" data-stock="${s.id}" aria-pressed="${out.has(s.id)}">${s.milk ? `<span class="milk-dot milk-${s.milk}"></span>` : ''}${esc(s.short)}</button>`,
				)
				.join('')}</div></div>`,
		).join('');
		const effects = [];
		if (view.hidden.length) effects.push(`Hidden: ${view.hidden.map((h) => `${h.drink.label} (no ${h.why.join(', ')})`).join(', ')}.`);
		const gone = STOCK.filter((s) => out.has(s.id) && !NEEDABLE.includes(s.id)); // choices taken away, not whole drinks
		if (gone.length) effects.push(`Not offered: ${gone.map((s) => s.label.toLowerCase()).join(', ')}.`);
		$('stockEffect').textContent = effects.join(' ') || 'Everything is in stock.';
		$('stockEffect').classList.toggle('none', !effects.length);

		$('menuDrinks').innerHTML = menu.drinks
			.map((d, i) => {
				const hidden = view.hidden.find((h) => h.drink.id === d.id);
				const note = !d.on ? 'Off the menu' : hidden ? `Hidden: no ${hidden.why.join(', ')}` : describeDrink(d);
				return `<li class="${d.on && !hidden ? '' : 'off'}" style="--i:${i}">
					<button type="button" class="md-main" data-edit="${d.id}">${drinkIcon(d, 44)}<span><b>${esc(d.label)}</b><small>${esc(note)}</small></span></button>
					<span class="md-move">
						<button type="button" data-move="${d.id}" data-by="-1" aria-label="Move ${esc(d.label)} up" ${i === 0 ? 'disabled' : ''}>↑</button>
						<button type="button" data-move="${d.id}" data-by="1" aria-label="Move ${esc(d.label)} down" ${i === menu.drinks.length - 1 ? 'disabled' : ''}>↓</button>
					</span>
					<button type="button" class="mini-sw" role="switch" aria-checked="${d.on}" data-on="${d.id}" aria-label="${esc(d.label)} on the menu"></button>
				</li>`;
			})
			.join('');
		const missing = menuStore.missingDefaults();
		$('restoreBox').innerHTML = missing.length ? `Put back: ${missing.map((d) => `<button type="button" class="link" data-restore="${d.id}">${esc(d.label)}</button>`).join(' ')}` : '';
	}
	menuStore.subscribe(() => $('menuDialog').open && render());

	$('stock').addEventListener('click', (e) => {
		const b = e.target.closest('[data-stock]');
		if (!b) return;
		menuStore.toggleOut(b.dataset.stock);
		const s = byId(STOCK, b.dataset.stock);
		const isOut = menuStore.get().out.includes(s.id);
		replay($('stock').querySelector(`[data-stock="${s.id}"]`), 'flip');
		toast(isOut ? `Out of ${s.label.toLowerCase()}` : `${s.label} is back`);
	});
	$('menuDrinks').addEventListener('click', (e) => {
		const on = e.target.closest('[data-on]');
		if (on) return menuStore.toggleOn(on.dataset.on);
		const mv = e.target.closest('[data-move]');
		if (mv) return menuStore.move(mv.dataset.move, Number(mv.dataset.by));
		const ed = e.target.closest('[data-edit]');
		if (ed) openDrink(byId(menuStore.get().drinks, ed.dataset.edit));
	});
	$('restoreBox').addEventListener('click', (e) => {
		const id = e.target.closest('[data-restore]')?.dataset.restore;
		if (!id) return;
		if (menuStore.full()) return toast(`The menu holds up to ${LIMITS.drinks} drinks. Remove one first.`);
		menuStore.restoreDefault(id);
	});
	$('addDrink').addEventListener('click', () => (menuStore.full() ? toast(`The menu holds up to ${LIMITS.drinks} drinks. Remove one first.`) : openDrink(null)));
	$('resetMenu').addEventListener('click', () => {
		const before = menuStore.get();
		menuStore.reset();
		toast('The standard menu is back, everything in stock', { action: 'Undo', onAction: () => menuStore.replace(before) });
	});

	// ---------- One drink ----------
	let draft = null;
	let editingId = null;
	const BLANK = { label: '', group: 'coffee', icon: 'cup', tone: TONES[0], milk: 'required', sizes: true, strength: true, iced: false, tea: false, needs: [], on: true };

	function openDrink(drink) {
		editingId = drink?.id ?? null;
		draft = drink ? { ...drink, needs: [...drink.needs] } : { ...BLANK, needs: [] };
		$('drinkTitle').textContent = drink ? drink.label : 'New drink';
		const rm = $('drinkRemove');
		rm.hidden = !drink;
		rm.textContent = drink?.custom ? 'Delete this drink' : 'Remove from the menu';
		renderDrink();
		$('drinkDialog').showModal();
		if (!drink) setTimeout(() => $('drinkEdit').querySelector('#drinkName')?.focus(), 50);
	}

	const chips = (key, options, current) =>
		`<div class="choices" role="radiogroup">${options
			.map((o) => `<button type="button" class="choice" role="radio" data-set="${key}" data-val="${esc(String(o.id))}" aria-checked="${o.id === current}">${o.html ?? esc(o.label)}</button>`)
			.join('')}</div>`;

	function renderDrink() {
		const preview = { ...draft, label: draft.label || 'New drink' };
		$('drinkEdit').innerHTML = `
			<div class="opt"><span class="opt-label">Name</span><input id="drinkName" class="note-input" maxlength="24" placeholder="e.g. Dirty Chai" value="${esc(draft.label)}" autocapitalize="words" spellcheck="false"></div>
			<div class="opt"><span class="opt-label">Looks</span><div class="choices icons" role="radiogroup">${ICONS.map(
				(ic) => `<button type="button" class="icon-pick" role="radio" data-set="icon" data-val="${ic}" aria-checked="${draft.icon === ic}" aria-label="${ICON_NAMES[ic]}">${drinkIcon({ ...preview, icon: ic }, 48)}</button>`,
			).join('')}</div></div>
			<div class="opt"><span class="opt-label">Colour</span><div class="choices swatches" role="radiogroup">${TONES.map(
				(t) => `<button type="button" class="swatch" role="radio" data-set="tone" data-val="${t}" aria-checked="${draft.tone === t}" style="--c:${t}" aria-label="Colour ${t}"></button>`,
			).join('')}</div></div>
			<div class="opt"><span class="opt-label">Section</span>${chips('group', GROUPS, draft.group)}</div>
			<div class="opt"><span class="opt-label">Milk</span>${chips('milk', MILK_MODES, draft.milk)}</div>
			<div class="opt"><span class="opt-label">Choices</span><div class="choices">${FLAGS.map(
				(f) => `<button type="button" class="choice" data-flag="${f.key}" aria-pressed="${!!draft[f.key]}">${f.label}</button>`,
			).join('')}</div></div>
			<div class="opt"><span class="opt-label">Made with</span><div class="choices">${NEEDABLE.map(
				(n) => `<button type="button" class="choice" data-need="${n}" aria-pressed="${draft.needs.includes(n)}">${esc(byId(STOCK, n).label)}</button>`,
			).join('')}</div></div>
			<p class="drink-hint">“Made with” hides the drink when that runs out. Milk, tea, ice, decaf and large cups take away just that choice.</p>`;
		renderPreview();
	}
	function renderPreview() {
		const preview = { ...draft, label: draft.label || 'New drink' };
		$('drinkPreview').innerHTML = drinkIcon(preview, 64);
		$('drinkSummary').textContent = describeDrink(draft);
		for (const b of $('drinkEdit').querySelectorAll('.icon-pick')) b.innerHTML = drinkIcon({ ...preview, icon: b.dataset.val }, 48);
	}

	$('drinkEdit').addEventListener('click', (e) => {
		const set = e.target.closest('[data-set]');
		if (set) {
			const key = set.dataset.set;
			const v = set.dataset.val;
			draft[key] = key === 'milk' ? (v === 'false' ? false : v) : v;
			for (const b of set.parentElement.querySelectorAll('[data-set]')) b.setAttribute('aria-checked', String(b === set));
			replay(set, 'picked');
			return renderPreview();
		}
		const flag = e.target.closest('[data-flag]');
		if (flag) {
			const key = flag.dataset.flag;
			draft[key] = !draft[key];
			// Iced (a choice) and always cold (no choice) can't both be on.
			const other = { iced: 'cold', cold: 'iced' }[key];
			if (other && draft[key]) draft[other] = false;
			for (const b of flag.parentElement.querySelectorAll('[data-flag]')) b.setAttribute('aria-pressed', String(!!draft[b.dataset.flag]));
			return renderPreview();
		}
		const need = e.target.closest('[data-need]');
		if (need) {
			const n = need.dataset.need;
			draft.needs = draft.needs.includes(n) ? draft.needs.filter((x) => x !== n) : [...draft.needs, n];
			need.setAttribute('aria-pressed', String(draft.needs.includes(n)));
			renderPreview();
		}
	});
	$('drinkEdit').addEventListener('input', (e) => {
		if (e.target.id !== 'drinkName') return;
		draft.label = e.target.value;
		$('drinkTitle').textContent = draft.label.trim() || (editingId ? 'Untitled' : 'New drink');
	});
	$('drinkForm').addEventListener('submit', (e) => {
		e.preventDefault();
		if (!draft.label.trim()) {
			replay($('drinkName'), 'shake');
			return $('drinkName').focus();
		}
		const saved = menuStore.saveDrink({ ...draft, id: editingId ?? undefined });
		if (!saved) return toast('That drink couldn’t be saved.');
		$('drinkDialog').close();
		toast(editingId ? `${saved.label} saved` : `${saved.label} is on the menu`);
	});
	$('drinkRemove').addEventListener('click', () => {
		if (!editingId) return;
		const before = menuStore.get();
		const label = draft.label || 'Drink';
		menuStore.removeDrink(editingId);
		$('drinkDialog').close();
		toast(`${label} removed`, { action: 'Undo', onAction: () => menuStore.replace(before) });
	});

	return {
		open() {
			render();
			$('menuDialog').showModal();
		},
	};
}
