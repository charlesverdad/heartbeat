// Replay a night's caption lines through correction variants (prompt × model) and write a side-by-side report.
//
//   AZURE_OPENAI_KEY=… AZURE_OPENAI_ENDPOINT=… node test/bench/replay.mjs <sessions-dir> <date> [variant…]
//
// Input (local, never committed: they name people): <date>-sydney.json from the room recorder (what the screens
// showed) and <date>-lines.json from GET /api/lines (Azure's raw English for corrected lines). A line's "heard"
// text is the raw Azure English where the log has it, else what was shown (short lines were never corrected).
// Output: <date>-bench.json and <date>-bench.md next to the input.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildMessages, parseCorrection } from '../../src/correct.mjs';
import { VARIANTS } from './variants.mjs';

const [dir, date, ...only] = process.argv.slice(2);
if (!dir || !date) throw new Error('usage: replay.mjs <sessions-dir> <date> [variant…]');
const env = { key: process.env.AZURE_OPENAI_KEY, endpoint: process.env.AZURE_OPENAI_ENDPOINT };
if (!env.key || !env.endpoint) throw new Error('AZURE_OPENAI_KEY and AZURE_OPENAI_ENDPOINT are required');

const shown = JSON.parse(readFileSync(join(dir, `${date}-sydney.json`), 'utf8')).cues;
const lines = existsSync(join(dir, `${date}-lines.json`)) ? JSON.parse(readFileSync(join(dir, `${date}-lines.json`), 'utf8')).lines : [];

// A corrected line may have been split into parts, each shown as its own cue: match a log line to the run of cues
// whose English it produced.
const items = [];
for (let i = 0; i < shown.length; ) {
	const line = lines.find((l) => l.parts?.length && l.parts[0].en === shown[i].en);
	if (line) {
		items.push({ at: shown[i].at, heard: line.asrEn, live: { en: line.en, vi: line.tr?.vi }, raw: true });
		i += line.parts.length;
	} else {
		items.push({ at: shown[i].at, heard: shown[i].en, live: { en: shown[i].en, vi: shown[i].tr?.vi }, raw: false });
		i += 1;
	}
}

const stats = { throttled: 0, cached: 0, prompt: 0 };
async function call(model, messages) {
	const body = { messages, response_format: { type: 'json_object' } };
	if (model.startsWith('gpt-5')) Object.assign(body, { reasoning_effort: 'none', max_completion_tokens: 1500 });
	else Object.assign(body, { temperature: 0, max_tokens: 1500 });
	for (let attempt = 0; ; attempt++) {
		const t0 = performance.now(); // per attempt: a rate-limit wait is not the model's latency
		const res = await fetch(`${env.endpoint.replace(/\/$/, '')}/openai/deployments/${encodeURIComponent(model)}/chat/completions?api-version=2025-04-01-preview`, {
			method: 'POST',
			headers: { 'api-key': env.key, 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(20000),
		});
		if (res.status === 429 && attempt < 5) {
			stats.throttled += 1;
			await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
			continue;
		}
		if (!res.ok) throw new Error(`Azure OpenAI ${res.status}: ${(await res.text()).slice(0, 200)}`);
		const j = await res.json();
		stats.cached += j.usage?.prompt_tokens_details?.cached_tokens || 0;
		stats.prompt += j.usage?.prompt_tokens || 0;
		return { content: j.choices?.[0]?.message?.content || '', ms: Math.round(performance.now() - t0) };
	}
}

const prevFile = join(dir, `${date}-bench.json`);
const results = existsSync(prevFile) ? JSON.parse(readFileSync(prevFile, 'utf8')).results || {} : {};
for (const v of VARIANTS.filter((v) => !only.length || only.includes(v.name))) {
	const out = [];
	// Variants can merge fragments into the next line first (what the console would show), so each works on its own units.
	const units = v.units ? v.units(items) : items.map((it) => ({ heard: it.heard, from: [it] }));
	const done = [];
	for (const u of units) {
		const ctx = { en: u.heard, prev: done.slice(-(v.prevCount || 2)), targets: ['vi'], passage: '', names: v.names, notes: v.notes };
		const short = !(v.correctShort ? u.heard.trim() : u.heard.trim().split(/\s+/).length >= 3);
		if (short) {
			out.push({ heard: u.heard, skipped: true, en: u.heard, vi: u.from.map((f) => f.live.vi).join(' ') });
			done.push(u.heard);
			continue;
		}
		try {
			let parsed, ms;
			if (v.run) ({ parsed, ms } = await v.run(ctx, (messages) => call(v.model, messages)));
			else {
				const { messages, langs } = (v.build || buildMessages)(ctx);
				const r = await call(v.model, messages);
				ms = r.ms;
				parsed = (v.parse || parseCorrection)(r.content, langs, u.heard);
			}
			out.push({ heard: u.heard, ms, en: parsed?.en ?? null, vi: parsed?.tr?.vi ?? null, drop: parsed?.drop || false, parts: parsed?.parts?.map((p) => p.en) });
			done.push(parsed?.en || u.heard);
		} catch (e) {
			out.push({ heard: u.heard, error: String(e.message || e) });
			done.push(u.heard);
		}
		process.stdout.write('.');
	}
	results[v.name] = out;
	const ms = out.filter((o) => o.ms).map((o) => o.ms).sort((a, b) => a - b);
	console.log(`\n${v.name}: throttled ${stats.throttled}×, prompt tokens ${stats.prompt} (${Math.round((100 * stats.cached) / (stats.prompt || 1))}% cached)`);
	Object.assign(stats, { throttled: 0, cached: 0, prompt: 0 });
	console.log(`${v.name}: ${out.length} units, ${out.filter((o) => o.en === null && !o.skipped).length} unusable, median ${ms[ms.length >> 1]} ms, p90 ${ms[Math.floor(ms.length * 0.9)]} ms`);
}

writeFileSync(join(dir, `${date}-bench.json`), JSON.stringify({ items, results }, null, 1));
const md = [`# Correction bench ${date}`, '', `${items.length} lines (${items.filter((i) => i.raw).length} with Azure's raw English).`, ''];
for (const [name, out] of Object.entries(results)) {
	const ms = out.filter((o) => o.ms).map((o) => o.ms).sort((a, b) => a - b);
	md.push(`- **${name}**: ${out.length} units, median ${ms[ms.length >> 1] ?? '–'} ms, p90 ${ms[Math.floor(ms.length * 0.9)] ?? '–'} ms, dropped ${out.filter((o) => o.drop).length}`);
}
md.push('');
for (const [name, out] of Object.entries(results)) {
	md.push(`## ${name}`, '');
	for (const o of out) md.push(`- heard: ${o.heard}`, `  - en: ${o.drop ? '(dropped) ' : ''}${o.en ?? o.error ?? '(unusable)'}`, `  - vi: ${o.vi ?? ''}`);
	md.push('');
}
writeFileSync(join(dir, `${date}-bench.md`), md.join('\n'));
console.log(`wrote ${date}-bench.json and ${date}-bench.md`);
