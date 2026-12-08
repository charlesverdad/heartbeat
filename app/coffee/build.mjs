// Copy public/ to dist/ and stamp sw.js with a content hash and the list of files to cache offline.
// Node built-ins only, so CI needs no npm install.
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = new URL('./public/', import.meta.url).pathname;
const OUT = new URL('./dist/', import.meta.url).pathname;
const SKIP = /(^|\/)(_headers|sw\.js)$|\.(LICENSE|txt)$/; // served, but not cached offline

const files = [];
(function walk(dir) {
	for (const name of readdirSync(dir).sort()) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p);
		else files.push(relative(SRC, p));
	}
})(SRC);

const hash = createHash('sha256');
for (const f of files) hash.update(f).update(readFileSync(join(SRC, f)));
const version = hash.digest('hex').slice(0, 12);

// Pages serves index.html at / and order.html at /order (and redirects the .html forms), so cache the clean URLs.
const precache = files
	.filter((f) => !SKIP.test(f))
	.map((f) => (f === 'index.html' ? '/' : f.endsWith('.html') ? `/${f.slice(0, -5)}` : `/${f}`));

rmSync(OUT, { recursive: true, force: true });
cpSync(SRC, OUT, { recursive: true });
const sw = readFileSync(join(SRC, 'sw.js'), 'utf8').replace('__VERSION__', version).replace('__PRECACHE__', JSON.stringify(precache, null, '\t'));
writeFileSync(join(OUT, 'sw.js'), sw);
console.log(`dist/ built: ${files.length} files, ${precache.length} cached offline, version ${version}`);
