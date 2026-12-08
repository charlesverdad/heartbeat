// Build: copy public/ to dist/, add the vendored browser libraries, and generate the
// operator vocabulary (src/vocab.json, bundled into the Worker and served only behind Access,
// because it holds congregation members' names).
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
rmSync(dist, { recursive: true, force: true });
cpSync(join(here, 'public'), dist, { recursive: true });
mkdirSync(join(dist, 'vendor'), { recursive: true });
cpSync(
	join(here, 'node_modules/microsoft-cognitiveservices-speech-sdk/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js'),
	join(dist, 'vendor/speech-sdk.min.js'),
);
cpSync(join(here, 'node_modules/qrcode-generator/dist/qrcode.mjs'), join(dist, 'vendor/qrcode.mjs'));

// Phrase list: the sermon pipeline's ASR vocabulary plus live-only extras. Azure allows up to 500.
export function parseVocab(text) {
	return text
		.split('\n')
		.map((l) => l.replace(/#.*/, '').trim())
		.filter(Boolean);
}
// Live extras first: the AI correction only sees the first 120, and they are the names that matter most.
const sources = [join(here, 'vocab-extra.txt'), join(here, '../../youtube/zh_subs/asr_vocab.txt')];
const phrases = [...new Set(sources.filter(existsSync).flatMap((f) => parseVocab(readFileSync(f, 'utf8'))))].slice(0, 500);
const vocabPath = join(here, 'src/vocab.json');
const vocabJson = JSON.stringify({ phrases }, null, '\t') + '\n';
// Only write when it changed: a rewrite makes `wrangler dev` restart the Worker and drop every socket.
if (!existsSync(vocabPath) || readFileSync(vocabPath, 'utf8') !== vocabJson) writeFileSync(vocabPath, vocabJson);
console.log(`built dist/ and src/vocab.json (${phrases.length} phrases)`);
