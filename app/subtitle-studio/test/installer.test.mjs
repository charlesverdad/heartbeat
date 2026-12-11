// The runner bundle and install.command: built into a temp folder, checked, and dry-run in a
// temp HOME so nothing on this machine is touched.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = new URL('..', import.meta.url).pathname;
const out = mkdtempSync(join(tmpdir(), 'bundle-'));
let version;

before(() => {
	const r = spawnSync('bash', [join(ROOT, 'scripts/build-runner-bundle.sh'), '--out', out, '--base', 'https://runner.example'], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	version = /VERSION = "([0-9.]+)"/.exec(readFileSync(join(ROOT, 'runner/daemon.py'), 'utf8'))[1];
});

const sh = (args, opts = {}) => spawnSync('bash', args, { encoding: 'utf8', ...opts });

test('the bundle has the runner, the modules it imports, a VERSION and a matching sha256', () => {
	const gz = readFileSync(join(out, 'runner.tar.gz'));
	const sha = createHash('sha256').update(gz).digest('hex');
	assert.equal(readFileSync(join(out, 'runner.tar.gz.sha256'), 'utf8').split(/\s+/)[0], sha);
	assert.equal(readFileSync(join(out, 'VERSION'), 'utf8').trim(), version);
	const list = spawnSync('tar', ['-tzf', join(out, 'runner.tar.gz')], { encoding: 'utf8' }).stdout.split('\n');
	for (const f of ['VERSION', 'requirements.txt', 'app/subtitle-studio/runner/daemon.py', 'app/subtitle-studio/runner/stages.py', 'app/subtitle-studio/runner/localfiles.py', 'youtube/zh_subs/service.py', 'youtube/zh_subs/provider.py', 'youtube/zh_subs/fetch_fonts.py']) {
		assert.ok(list.includes('./' + f), f);
	}
	for (const bad of ['test_runner.py', 'launchd.plist', 'test_pipeline.py', '.pyc', 'fonts/', '.env']) assert.ok(!list.some((l) => l.includes(bad)), bad);
});

test('every module the bundle imports is in it: a fresh unpack imports cleanly', () => {
	const dir = mkdtempSync(join(tmpdir(), 'unpack-'));
	assert.equal(spawnSync('tar', ['-xzf', join(out, 'runner.tar.gz'), '-C', dir]).status, 0);
	const code = "import sys; sys.path[:0] = ['app/subtitle-studio/runner', 'youtube/zh_subs', 'youtube/captions']; import stages, daemon, client, redact, localfiles, service, provider, build_bilingual, bilingual_ass, qa_bilingual, asr_suspects, to_traditional; print(daemon.VERSION)";
	const r = spawnSync('python3', ['-I', '-c', code], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), version);
});

test('install.command is one file with the version, the address and the checksum filled in, and the archive appended', () => {
	const text = readFileSync(join(out, 'install.command'), 'latin1');
	assert.match(text, new RegExp(`^VERSION="${version}"$`, 'm'));
	assert.match(text, /^BASE_URL='https:\/\/runner.example'$/m);
	const sha = readFileSync(join(out, 'runner.tar.gz.sha256'), 'utf8').split(/\s+/)[0];
	assert.match(text, new RegExp(`^ARCHIVE_SHA256="${sha}"$`, 'm'));
	assert.equal(text.split('\n').filter((l) => l === '__ARCHIVE__').length, 1);
	// the appended base64 decodes to exactly the tarball
	const payload = Buffer.from(text.split('\n__ARCHIVE__\n')[1].replace(/\s+/g, ''), 'base64');
	assert.ok(payload.equals(readFileSync(join(out, 'runner.tar.gz'))));
	// the script part has no secret-looking content
	assert.ok(!/AZURE_OPENAI_KEY|ANTHROPIC_API_KEY|sk-[A-Za-z0-9]{20}/.test(text.split('__ARCHIVE__')[0]));
});

test('bash parses it, and shellcheck is clean when it is installed', () => {
	assert.equal(sh(['-n', join(out, 'install.command')]).status, 0);
	const has = spawnSync('shellcheck', ['--version']);
	if (has.status !== 0) return;
	const r = spawnSync('shellcheck', [join(ROOT, 'runner/install.command.in'), join(ROOT, 'scripts/build-runner-bundle.sh')], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stdout);
});

function dryRun(args, home) {
	return sh([join(out, 'install.command'), ...args], { env: { ...process.env, HOME: home }, input: '' });
}

test('--dry-run in a temp HOME: explains every step, changes nothing', () => {
	const home = mkdtempSync(join(tmpdir(), 'home-'));
	const r = dryRun(['--dry-run', '--yes'], home);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	for (const s of ['dry run', 'The runner inside this file is intact', 'Homebrew', 'python@3.12', 'ffmpeg', 'yt-dlp', 'would ask for the runner key', 'would write', 'launchctl bootstrap', 'would download mlx-community', 'Where does the streaming computer save', 'Where should the finished videos', 'nothing was changed']) {
		assert.ok(r.stdout.includes(s), `missing "${s}" in:\n${r.stdout}`);
	}
	// Homebrew's own read-only queries may make ~/Library/Caches; the installer makes nothing.
	assert.ok(readdirSync(home).every((f) => f === 'Library'), readdirSync(home).join());
	for (const p of ['.heartbeat-subtitles', 'Movies', 'Library/LaunchAgents', 'Library/Logs', 'Library/Application Support']) assert.ok(!existsSync(join(home, p)), p);
});

test('--dry-run --uninstall changes nothing either', () => {
	const home = mkdtempSync(join(tmpdir(), 'home-'));
	const r = dryRun(['--dry-run', '--uninstall', '--yes'], home);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /never touches your recordings/);
	assert.deepEqual(readdirSync(home), []);
});

test('a damaged installer is refused before anything happens', () => {
	const home = mkdtempSync(join(tmpdir(), 'home-'));
	const text = readFileSync(join(out, 'install.command'), 'latin1');
	const broken = join(mkdtempSync(join(tmpdir(), 'broken-')), 'install.command');
	writeFileSync(broken, text.replace(/^ARCHIVE_SHA256="[0-9a-f]{64}"/m, `ARCHIVE_SHA256="${'0'.repeat(64)}"`), 'latin1');
	const r = sh([broken, '--dry-run', '--yes'], { env: { ...process.env, HOME: home }, input: '' });
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /does not match its checksum/);
	assert.deepEqual(readdirSync(home), []);
});

test('the unbuilt template refuses to run, and unknown options are refused', () => {
	const r = sh([join(ROOT, 'runner/install.command.in'), '--dry-run']);
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /has not been built/);
	assert.notEqual(dryRun(['--bogus'], tmpdir()).status, 0);
});

test('the launch agent file carries settings only: the worker provider, no keys, no secrets', () => {
	const home = mkdtempSync(join(tmpdir(), 'home-'));
	const r = dryRun(['--print-plist'], home);
	assert.equal(r.status, 0, r.stderr);
	const xml = r.stdout;
	assert.match(xml, /<key>Label<\/key><string>au\.com\.heartbeatchurch\.subtitles-runner<\/string>/);
	assert.match(xml, /<key>SUBS_PROVIDER<\/key><string>worker<\/string>/);
	assert.match(xml, new RegExp(`<key>SUBS_DELIVER_TO</key><string>local:${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/Movies/Subtitled Sermons</string>`));
	assert.match(xml, /<string>--base<\/string><string>https:\/\/runner\.example<\/string>/);
	assert.match(xml, /<string>--name<\/string><string>church-mini<\/string>/);
	assert.ok(xml.includes('/.heartbeat-subtitles/venv/bin/python3') && xml.includes('/runner/daemon.py'));
	assert.ok(!/AZURE|ANTHROPIC|TOKEN|PASSWORD|Bearer|api[-_]?key|<key>[A-Z_]*(KEY|SECRET)/i.test(xml.replace('no secrets here: the runner reads its key from the keychain', '')), 'no secret names or values');
	const lint = spawnSync('plutil', ['-lint', '-'], { input: xml, encoding: 'utf8' });
	if (lint.error?.code !== 'ENOENT') assert.equal(lint.status, 0, lint.stdout + lint.stderr);
	assert.deepEqual(readdirSync(home), []);
});

test('the key is read silently and handed to the keychain on stdin, never in arguments', () => {
	const text = readFileSync(join(ROOT, 'runner/install.command.in'), 'utf8');
	assert.match(text, /read -r -s key/);
	assert.match(text, /\| security -i/);
	assert.ok(!/security (add|set)-generic-password[^\n]*-w/.test(text), 'no add-generic-password with -w in argv');
	assert.ok(!/echo[^\n]*\$key|printf '%s\\n' "\$key"/.test(text), 'the key is never printed');
	assert.match(text, /-H @-/, 'curl takes the Authorization header from stdin');
});

// ------------------------------------------------------------ security review: --base, install and uninstall folders

test('--base is validated: a shell, sed or XML metacharacter never reaches the installer', () => {
	const build = (base) => spawnSync('bash', [join(ROOT, 'scripts/build-runner-bundle.sh'), '--out', mkdtempSync(join(tmpdir(), 'badbase-')), '--base', base], { encoding: 'utf8' });
	for (const bad of ['https://x.example"; touch /tmp/pwned; echo "', "https://x.example'$(id)'", 'https://x.example/$(id)', 'https://x.example/a b', 'https://x.example|&', 'https://x.example\\n', 'https://user:pw@x.example', 'https://x.example/../etc', 'http://evil.example', 'ftp://x.example', 'x.example', '']) {
		const r = build(bad);
		assert.equal(r.status, 2, `${JSON.stringify(bad)}: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /refusing --base/);
	}
	for (const good of ['https://live.example.org', 'https://live.example.org:8443/video', 'http://127.0.0.1:8795', 'http://localhost']) {
		const dir = mkdtempSync(join(tmpdir(), 'goodbase-'));
		const r = spawnSync('bash', [join(ROOT, 'scripts/build-runner-bundle.sh'), '--out', dir, '--base', good], { encoding: 'utf8' });
		assert.equal(r.status, 0, `${good}: ${r.stderr}`);
		assert.ok(readFileSync(join(dir, 'install.command'), 'latin1').includes(`\nBASE_URL='${good}'\n`));
		assert.equal(sh(['-n', join(dir, 'install.command')]).status, 0);
	}
});

function homeWithSettings(settings) {
	const home = mkdtempSync(join(tmpdir(), 'home-'));
	mkdirSync(join(home, '.heartbeat-subtitles'));
	writeFileSync(join(home, '.heartbeat-subtitles', 'settings'), Object.entries(settings).map(([k, v]) => `${k}=${typeof v === 'function' ? v(home) : v}`).join('\n') + '\n');
	return home;
}

test('install: a recordings or output folder inside, equal to, or holding the runner folders is refused', () => {
	const cases = {
		'recordings = the install folder': { RECORDINGS: (h) => `${h}/.heartbeat-subtitles` },
		'output inside the install folder': { OUTPUT: (h) => `${h}/.heartbeat-subtitles/videos` },
		'output inside the work folder': { OUTPUT: (h) => `${h}/Library/Application Support/heartbeat-subtitles/out` },
		'recordings that hold the install folder': { RECORDINGS: (h) => h },
	};
	for (const [what, set] of Object.entries(cases)) {
		const home = homeWithSettings(set);
		const r = dryRun(['--dry-run', '--yes'], home);
		assert.notEqual(r.status, 0, what + r.stdout);
		assert.match(r.stderr, /runner's own folder/, what);
	}
	// A link into the install folder is caught too (the real path is compared).
	const home = homeWithSettings({});
	symlinkSync(join(home, '.heartbeat-subtitles'), join(home, 'Videos'));
	writeFileSync(join(home, '.heartbeat-subtitles', 'settings'), `RECORDINGS=${home}/Videos\n`);
	assert.notEqual(dryRun(['--dry-run', '--yes'], home).status, 0, 'symlink');
	// Ordinary folders still pass.
	const ok = homeWithSettings({ RECORDINGS: (h) => `${h}/Movies`, OUTPUT: (h) => `${h}/Movies/Subtitled Sermons` });
	const r = dryRun(['--dry-run', '--yes'], ok);
	assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('uninstall: refuses to delete a tree that is, or holds, the recordings or output folder', () => {
	const yes = 'y\n'.repeat(8);
	const run = (home) => sh([join(out, 'install.command'), '--dry-run', '--uninstall'], { env: { ...process.env, HOME: home }, input: yes });
	// Settings from an older install that pointed the output into the install folder.
	let home = homeWithSettings({ OUTPUT: (h) => `${h}/.heartbeat-subtitles/videos` });
	let r = run(home);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.ok(!r.stdout.includes('would delete ' + join(home, '.heartbeat-subtitles')), r.stdout);
	assert.match(r.stdout, /Not deleting .*\.heartbeat-subtitles: it is, or holds, your folder/);
	// The recordings folder is the install folder itself.
	home = homeWithSettings({ RECORDINGS: (h) => `${h}/.heartbeat-subtitles` });
	r = run(home);
	assert.match(r.stdout, /Not deleting/);
	assert.ok(!r.stdout.includes('would delete ' + join(home, '.heartbeat-subtitles')), r.stdout);
	// A link spelling: the output reaches the work folder through a symlink.
	home = homeWithSettings({});
	mkdirSync(join(home, 'Library/Application Support/heartbeat-subtitles/out'), { recursive: true });
	symlinkSync(join(home, 'Library/Application Support/heartbeat-subtitles/out'), join(home, 'Movies'));
	writeFileSync(join(home, '.heartbeat-subtitles', 'settings'), `OUTPUT=${home}/Movies\n`);
	r = run(home);
	assert.match(r.stdout, /Not deleting .*heartbeat-subtitles: it is, or holds, your folder/);
	assert.ok(!r.stdout.includes('would delete ' + join(home, 'Library/Application Support/heartbeat-subtitles')), r.stdout);
	// Ordinary settings: both known folders are offered for deletion, nothing refused.
	home = homeWithSettings({ RECORDINGS: (h) => `${h}/Movies`, OUTPUT: (h) => `${h}/Movies/Subtitled Sermons` });
	mkdirSync(join(home, 'Library/Application Support/heartbeat-subtitles'), { recursive: true });
	r = run(home);
	assert.ok(r.stdout.includes('would delete ' + join(home, '.heartbeat-subtitles')), r.stdout);
	assert.ok(r.stdout.includes('would delete ' + join(home, 'Library/Application Support/heartbeat-subtitles')), r.stdout);
	assert.ok(!/Not deleting/.test(r.stdout));
});
