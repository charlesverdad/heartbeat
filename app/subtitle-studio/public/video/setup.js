// Set up the church computer: make a runner key, download the installer, see and revoke keys.
// The key is shown once, in this page only (never stored by the page); the Worker keeps its hash.
import { api, say } from './api.js';
import { h, toast } from './ui.js';

const ago = (ms) => {
	if (!ms) return 'never';
	const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
	if (s < 90) return 'just now';
	if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
	if (s < 86400) return `${Math.round(s / 3600)} hours ago`;
	return `${Math.round(s / 86400)} days ago`;
};

export async function mountSetup(root) {
	// The church word list (names and church words Whisper and the AI are told about). Added from
	// "Change it everywhere" on the English check; removed here (0.5.2).
	const wordsList = h('ul', { class: 'fixes' });
	const wordsWell = h('section', { class: 'well', 'aria-labelledby': 'cw' }, h('h2', { id: 'cw', text: 'Church word list' }), h('p', { class: 'hint', text: 'Names and church words that Whisper and the AI are told about. A wrong one makes every video worse: remove it here.' }), wordsList);
	async function loadWords() {
		let words;
		try {
			words = (await api('GET', '/words')).words || [];
		} catch (e) {
			return wordsList.replaceChildren(h('li', { class: 'hint', text: say(e) }));
		}
		if (!words.length) return wordsList.replaceChildren(h('li', { class: 'hint', text: 'No words yet.' }));
		wordsList.replaceChildren(
			...words.map((w) => {
				const btn = h('button', { type: 'button', class: 'link' }, 'Remove');
				btn.addEventListener('click', async () => {
					if (btn.dataset.sure !== '1') return void ((btn.dataset.sure = '1'), (btn.textContent = 'Remove it?'));
					btn.disabled = true;
					try {
						await api('DELETE', `/words/${w.id}`);
						toast(`Removed “${w.to_text}” from the word list.`);
						loadWords();
					} catch (e) {
						btn.disabled = false;
						toast(say(e), true);
					}
				});
				return h(
					'li',
					{},
					w.from_text ? [h('span', { text: w.from_text }), h('span', { 'aria-label': 'becomes', text: '→' })] : null,
					h('b', { text: w.to_text }),
					h('span', { class: 'n', text: `${w.added_by || ''}, ${ago(w.at)}` }),
					btn,
				);
			}),
		);
	}
	let data = { runners: [], min_version: null, max_runners: 5 };
	let loadError = null;
	let shown = null; // { name, token } until the person leaves or dismisses it
	let timer = null;

	const err = h('p', { class: 'warnline', role: 'alert' });
	const list = h('div', { class: 'view', style: { gap: '12px' } });
	const keyBox = h('div', { class: 'view', style: { gap: '12px' } });
	const nameInput = h('input', { type: 'text', id: 'rname', value: 'church-mini', maxlength: 40, autocomplete: 'off', spellcheck: 'false' });
	const make = h('button', { type: 'button', class: 'btn primary' }, 'Create a runner key');
	// The file is named with its version by the Worker ("Subtitle Studio 0.5.1.dmg"); the page asks for it with a HEAD.
	const dmgLink = h('a', { class: 'btn primary', href: '/video/runner/SubtitleStudio.dmg' }, 'Download Subtitle Studio');
	const dmgName = h('b', { text: 'Subtitle Studio.dmg' });
	fetch('/video/runner/SubtitleStudio.dmg', { method: 'HEAD', credentials: 'same-origin' })
		.then((r) => {
			const v = r.ok && r.headers.get('x-app-version');
			if (v && /^\d+\.\d+\.\d+$/.test(v)) {
				dmgLink.textContent = `Download Subtitle Studio ${v}`;
				dmgName.textContent = `Subtitle Studio ${v}.dmg`;
			}
		})
		.catch(() => {});

	async function load() {
		try {
			data = await api('GET', '/runners');
			loadError = null;
		} catch (e) {
			loadError = say(e);
		}
		drawList();
	}

	function drawList() {
		const rs = data.runners || [];
		const kids = [];
		if (loadError) kids.push(h('div', { class: 'note problem', role: 'alert', text: loadError }));
		if (!rs.length && !loadError) kids.push(h('p', { class: 'hint', text: 'No church computer is set up yet. Make a key below, then run the installer on the computer.' }));
		for (const r of rs) {
			const state = r.online ? (r.low_disk ? 'On, but low on disk' : 'On') : 'Off or not started yet';
			const revoke = h('button', { type: 'button', class: 'btn small ghost' }, 'Revoke');
			revoke.addEventListener('click', async () => {
				if (!confirm(`Revoke “${r.name}”? That computer stops working at once, until you set it up again with a new key.`)) return;
				revoke.disabled = true;
				try {
					await api('DELETE', `/runners/${encodeURIComponent(r.name)}`);
					toast('Revoked.');
					await load();
				} catch (e) {
					revoke.disabled = false;
					err.textContent = say(e);
				}
			});
			kids.push(
				h(
					'div',
					{ class: 'dest' },
					h(
						'div',
						{ class: 'row' },
						h('span', { class: 'dotlive' + (r.online ? '' : ' off') }),
						h('b', { class: 'grow', text: r.name }),
						r.outdated ? h('span', { class: 'badge red', text: 'Out of date' }) : null,
						revoke,
					),
					h('span', { class: 'hint', text: `${state} · last heard ${ago(r.last_seen)}${r.version ? ' · version ' + r.version : ''}` }),
					r.outdated ? h('span', { class: 'hint', text: `This version is older than ${data.min_version}, so it is not given new videos. Download the installer again to update it.` }) : null,
					r.local_dir ? h('span', { class: 'hint', text: `Saves finished videos in ${r.local_dir}` }) : null,
				),
			);
		}
		list.replaceChildren(...kids);
		const full = rs.length >= (data.max_runners || 5);
		make.disabled = full;
		if (full) err.textContent = `There are already ${data.max_runners} church computers. Revoke one you no longer use to make another key.`;
	}

	function drawKey() {
		if (!shown) return keyBox.replaceChildren();
		const field = h('input', { type: 'text', readonly: true, value: shown.token, 'aria-label': 'Your runner key', style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '13px' } });
		field.addEventListener('focus', () => field.select());
		const copy = h('button', { type: 'button', class: 'btn' }, 'Copy key');
		copy.addEventListener('click', async () => {
			try {
				await navigator.clipboard.writeText(shown.token);
				toast('Copied the key.');
			} catch {
				field.select();
				toast('Could not copy. The key is selected: copy it by hand.', true);
			}
		});
		const done = h('button', { type: 'button', class: 'btn ghost' }, 'I have saved it, hide it');
		done.addEventListener('click', () => {
			shown = null;
			drawKey();
		});
		keyBox.replaceChildren(
			h('div', { class: 'note' }, h('div', { class: 'grow' }, h('b', { text: `Key for “${shown.name}”` }), h('span', { text: 'This is the only time it is shown. Copy it now and paste it into the Subtitle Studio app (or the old installer) when it asks. If you lose it, revoke it and make a new one.' }))),
			h('div', { class: 'copyline' }, field, copy),
			h('div', { class: 'row' }, done),
		);
		field.focus();
		field.select();
	}

	make.addEventListener('click', async () => {
		err.textContent = '';
		make.disabled = true;
		try {
			const r = await api('POST', '/runners', { name: nameInput.value.trim() || 'church-mini' });
			shown = { name: r.name, token: r.token };
			drawKey();
			await load();
		} catch (e) {
			err.textContent = say(e);
			make.disabled = false;
		}
	});

	const cmd = 'bash ~/Downloads/install.command';
	const copyCmd = h('button', { type: 'button', class: 'btn small' }, 'Copy');
	copyCmd.addEventListener('click', async () => {
		try {
			await navigator.clipboard.writeText(cmd);
			toast('Copied.');
		} catch {
			toast('Could not copy. Select it and copy by hand.', true);
		}
	});

	root.replaceChildren(
		h(
			'div',
			{ class: 'view' },
			h('section', { class: 'intro' }, h('h1', { text: 'Set up the church computer' }), h('p', { text: 'The church computer is the Mac that does the heavy work: listening to the sermon, burning the subtitles in, and saving the finished video. It needs an Apple silicon Mac that stays on, and a home or office internet line.' })),
			h(
				'div',
				{ class: 'cols' },
				h(
					'div',
					{ class: 'main' },
					h('section', { class: 'panel', 'aria-labelledby': 's1' }, h('h2', { id: 's1', text: '1. Make a key' }), h('p', { class: 'sub', text: 'The key is the computer’s password for this website. Make one for each computer (up to 5).' }), h('div', { class: 'ends' }, h('label', { class: 'field', for: 'rname' }, 'Name for this computer', nameInput), h('div', { class: 'row', style: { alignItems: 'flex-end' } }, make)), keyBox),
					h(
						'section',
						{ class: 'panel', 'aria-labelledby': 's2' },
						h('h2', { id: 's2', text: '2. Install the Subtitle Studio app' }),
						h('p', { class: 'sub', text: 'Do this on the church computer. Everything it needs is inside the app: nothing else is installed.' }),
						h('div', { class: 'row' }, dmgLink),
						h('ol', { class: 'steps-list' },
							h('li', {}, 'Open ', dmgName, ' from the Downloads folder, and drag ', h('b', { text: 'Subtitle Studio' }), ' onto ', h('b', { text: 'Applications' }), '.'),
							h('li', {}, 'Open it from Applications. The first time, macOS says it can’t check the app: click ', h('b', { text: 'Done' }), ', then open ', h('b', { text: 'System Settings › Privacy & Security' }), ', scroll down and click ', h('b', { text: 'Open Anyway' }), ' next to Subtitle Studio. You only do this once.'),
							h('li', {}, 'A captions icon appears in the menu bar at the top of the screen, and it asks for the key: paste the key from step 1 and click Save. (Later: menu › Set runner key….)'),
							h('li', {}, 'From the same menu, choose the ', h('b', { text: 'Recordings folder' }), ' and the ', h('b', { text: 'Finished videos folder' }), ', and tick ', h('b', { text: 'Start at login' }), '.'),
							h('li', {}, 'The menu says “Online, waiting for work” and this page shows the computer as On. While it works, the menu shows how far along the video is; ', h('b', { text: 'Show log…' }), ' shows every step.'),
						),
						h('p', { class: 'hint', text: 'It writes out the English with Whisper on this Mac. The first video downloads the speech models (about 4.5 GB, once) into the app’s folder, and the page shows how far along that is. You can switch to Azure (through this website) under Transcription in the menu. To update: download it again and replace the app in Applications. To remove it: Quit from its menu and move it to the Bin.' }),
						h('details', { class: 'oldway' },
							h('summary', { text: 'The old way: the Terminal installer (install.command)' }),
							h('p', { class: 'sub', text: 'Still works. It installs Homebrew tools and a hidden background service instead of one app.' }),
							h('div', { class: 'row' }, h('a', { class: 'btn', href: '/video/runner/install.command', download: 'install.command' }, 'Download the old installer')),
							h('ol', { class: 'steps-list' },
							h('li', {}, 'Open the Downloads folder and double-click ', h('b', { text: 'install.command' }), '. A Terminal window opens.'),
							h('li', {}, 'If macOS says it can’t be opened because it is from the internet: ', h('b', { text: 'right-click the file, choose Open, then Open again' }), '. You only do this once.'),
							h('li', {}, 'If it says “permission denied” instead, open Terminal and paste this line: ', h('span', { class: 'copyline' }, h('code', { text: cmd }), copyCmd)),
							h('li', {}, 'It explains each step and asks before installing anything. It asks for the key from step 1 (nothing shows as you paste: that is normal), where recordings are, and where finished videos should be saved.'),
							h('li', {}, 'At the end it says “online” and this page shows the computer as On.'),
							),
							h('p', { class: 'hint', text: 'The first run downloads the speech models (a few gigabytes), so allow a while. Running the installer again updates it and keeps the key. To remove everything: run it with --uninstall. Don’t run both the app and the old installer on one computer.' }),
						),
					),
				),
				h(
					'aside',
					{},
					h('section', { class: 'well', 'aria-label': 'Church computers' }, h('h2', { text: 'Church computers' }), list, data.min_version ? h('p', { class: 'hint', text: `Newest required version: ${data.min_version}.` }) : null, err),
					wordsWell,
					h('a', { class: 'btn', href: '#/' }, 'Back to the start'),
				),
			),
		),
	);
	await load();
	loadWords();
	timer = setInterval(() => !document.hidden && load(), 15000);

	return {
		destroy() {
			clearInterval(timer);
			shown = null; // the key leaves the page with the person
			keyBox.replaceChildren();
		},
	};
}
