// Translation through the Worker, so the church computer holds no Azure key.
//
// The runner posts the chat request its provider would have sent to Azure OpenAI. The Worker
// checks it against a whitelist, adds its own model and key, forwards it, and charges the
// response's token usage to the job's budget (jobs.tokens_used, the same total the runner's
// /usage call reads). The runner's own budget check stays as a pre-check; this one is the
// authority. See DESIGN.md "Translation through the Worker".

import { HttpError, json, readJson } from './util.mjs';
import * as S from './store.mjs';
import * as L from './limits.mjs';

export const MAX_COMPLETION_TOKENS = 16_000;
export const MAX_MESSAGES_BYTES = 200 * 1024;
export const MAX_MESSAGES = 40;
export const DEFAULT_DEPLOYMENT = 'gpt-6.2-astra';
/** Only when AZURE_OPENAI_API_VERSION is set: the old dated URL. Unset (the default), the v1 GA API is used. */
export const API_VERSION = '2024-10-21';
const ROLES = new Set(['system', 'user', 'assistant']);
/** Paid calls happen in these stages only. */
const STAGES = ['resolving', 'translating'];

// Azure is asked to stream, so a long answer is no longer one silent wait (the 110 s total that cut the
// resolver off). What ends a call now: no bytes for IDLE_MS once it is writing, THINK_MS before the first
// words (a reasoning model is silent while it thinks), and TOTAL_MS whatever happens.
export const IDLE_MS = 60_000;
export const THINK_MS = 180_000;
export const TOTAL_MS = 10 * 60_000;
/** How often the runner hears that a streamed call is alive, even while the model is still thinking. */
export const KEEPALIVE_MS = 10_000;

/**
 * The call kinds a runner may name, and what each fixes upstream. The runner picks a kind, never a value:
 * the resolver's checks are simple, so it thinks little (decided by Charles 2026-12-13); translation keeps
 * the model's default. `reasoning_effort` is the chat-completions name (low is the lowest gpt-6.x takes).
 */
// Fixed per call kind (0.5.2): the resolver only judges words (low); translation needs some thought (medium).
export const KINDS = { resolve: { reasoning_effort: 'low' }, names: { reasoning_effort: 'medium' }, translate: { reasoning_effort: 'medium' } };

const bad = (m) => new HttpError(400, `llm request: ${m}`, 'bad_llm_request');

/**
 * The request fields a runner may set. Anything else (model, tools, functions, stream, n,
 * logit_bias, user, temperature ...) is refused, not ignored: a field that is not on the list
 * is never forwarded. Returns the body to send upstream, minus the model (the URL names it).
 */
export function validateChat(b) {
	if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('body');
	for (const k of Object.keys(b)) {
		if (!['epoch', 'messages', 'response_format', 'max_completion_tokens', 'kind'].includes(k)) throw bad(`field "${k}" is not allowed`);
	}
	if (!Array.isArray(b.messages) || b.messages.length < 1 || b.messages.length > MAX_MESSAGES) throw bad(`messages: 1 to ${MAX_MESSAGES}`);
	let bytes = 0;
	const enc = new TextEncoder();
	const messages = b.messages.map((m) => {
		if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('message');
		for (const k of Object.keys(m)) if (k !== 'role' && k !== 'content') throw bad(`message field "${k}" is not allowed`);
		if (!ROLES.has(m.role)) throw bad('message role');
		if (typeof m.content !== 'string') throw bad('message content must be text');
		bytes += enc.encode(m.content).length;
		return { role: m.role, content: m.content };
	});
	if (bytes > MAX_MESSAGES_BYTES) throw new HttpError(413, `llm request: messages are over ${MAX_MESSAGES_BYTES / 1024} KB`, 'bad_llm_request');
	const max = b.max_completion_tokens ?? MAX_COMPLETION_TOKENS;
	if (!Number.isInteger(max) || max < 1 || max > MAX_COMPLETION_TOKENS) throw bad(`max_completion_tokens: 1 to ${MAX_COMPLETION_TOKENS}`);
	const out = { messages, max_completion_tokens: max };
	if (b.response_format !== undefined) {
		const rf = b.response_format;
		if (!rf || typeof rf !== 'object' || Object.keys(rf).length !== 1 || !['text', 'json_object'].includes(rf.type)) throw bad('response_format: {"type":"text"} or {"type":"json_object"}');
		out.response_format = { type: rf.type };
	}
	if (b.kind !== undefined) {
		if (typeof b.kind !== 'string' || !Object.hasOwn(KINDS, b.kind)) throw bad(`kind: ${Object.keys(KINDS).join(' or ')}`);
		Object.assign(out, KINDS[b.kind]);
	}
	return { out, inputBytes: bytes };
}

function upstreamUrl(env) {
	const key = env.AZURE_OPENAI_KEY;
	if (!key) throw new HttpError(503, 'translation is not set up on the website (no AI key)', 'llm_unconfigured');
	let base;
	try {
		base = new URL(String(env.AZURE_OPENAI_ENDPOINT || ''));
	} catch {
		throw new HttpError(503, 'translation is not set up on the website (no AI endpoint)', 'llm_unconfigured');
	}
	// https only, except a loopback address (a fake upstream in local testing: the deployed Worker
	// cannot reach anybody's loopback, so this opens nothing in production).
	const loopback = ['localhost', '127.0.0.1'].includes(base.hostname);
	if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || base.username || base.password) throw new HttpError(503, 'translation endpoint must be https', 'llm_unconfigured');
	const dep = String(env.AZURE_OPENAI_DEPLOYMENT || DEFAULT_DEPLOYMENT);
	if (!/^[A-Za-z0-9._-]{1,64}$/.test(dep)) throw new HttpError(503, 'translation deployment name', 'llm_unconfigured');
	if (!env.AZURE_OPENAI_API_VERSION) return { url: `${base.origin}/openai/v1/chat/completions`, key, model: dep };
	const ver = String(env.AZURE_OPENAI_API_VERSION);
	if (!/^[0-9a-z-]{4,30}$/.test(ver)) throw new HttpError(503, 'translation api version', 'llm_unconfigured');
	return { url: `${base.origin}/openai/deployments/${dep}/chat/completions?api-version=${ver}`, key, model: null };
}

/** A conservative token count for a prompt: UTF-8 bytes / 2 (English is ~4 bytes a token, CJK ~1.5) plus a little per message. */
export const estimatePromptTokens = (inputBytes, messages) => Math.ceil(inputBytes / 2) + 8 * messages;

/** Upstream text for the server log only: no key, one short line. */
function redact(text, key) {
	let t = String(text).slice(0, 300).replace(/[\r\n]+/g, ' ');
	if (key) t = t.split(key).join('[key]');
	return t.replace(/[A-Za-z0-9_-]{24,}/g, '[x]');
}

/**
 * POST /api/runner/jobs/:id/llm  {epoch, messages, max_completion_tokens?, response_format?}
 *
 * Spend is reserved before the call and settled after it (DESIGN.md "Security review"): the worst case
 * (estimated prompt + max_completion_tokens) is taken from the budget in one guarded INSERT, at most two
 * calls run per job, and whatever the upstream did is charged to the job id alone (not the epoch), so a
 * runner that lost its lease mid-call still pays for it (and gets 409 back).
 */
export async function chat(request, env, runner, id, now = Date.now(), ctx = null) {
	const b = await readJson(request, 400_000);
	const job = await S.fenced(env.DB, id, runner.name, b.epoch);
	const { answer, abort } = await begin(env, job, b, now);
	return reply(request, answer, abort, ctx);
}

/**
 * One AI call for a job whose holder (a runner, or the server itself in 0.6) is `job.runner` at
 * `job.epoch`: checks the request, reserves the worst case against the budget, and starts the
 * upstream call. Returns { answer(onTokens) }, which reads and charges the reply. Errors before
 * the upstream answers are HttpErrors (402 budget, 429 busy, 503/502 upstream, 409 stale).
 */
export async function begin(env, job, b, now = Date.now()) {
	if (!job.fence && !STAGES.includes(job.state)) throw new HttpError(409, `job is in ${job.state}: no AI calls now`, 'wrong_stage');
	const { out, inputBytes } = validateChat(b);
	const budget = L.limit(env, 'JOB_TOKEN_BUDGET');
	const { url, key, model } = upstreamUrl(env);
	const worst = estimatePromptTokens(inputBytes, out.messages.length) + out.max_completion_tokens;
	const r = await S.reserveLlm(env.DB, job, worst, budget, now);
	if (r.refused === 'stale') throw S.staleEpoch();
	if (r.refused === 'busy') throw new HttpError(429, 'two AI calls are already running for this video: wait for one to finish', 'llm_busy');
	if (r.refused === 'budget') {
		throw new HttpError(402, `This video has used up its AI budget (${r.used.toLocaleString('en-US')} of ${budget.toLocaleString('en-US')} tokens, counting calls still running), so no more translating or checking is done for it. An admin can raise JOB_TOKEN_BUDGET if more is wanted.`, 'budget_exceeded');
	}
	let settled = false;
	const settle = async (tokens) => {
		if (settled) return null;
		settled = true;
		return S.settleLlm(env.DB, job.id, r.id, tokens);
	};
	const ac = new AbortController();
	const cap = setTimeout(() => ac.abort(new DOMException('total', 'TimeoutError')), TOTAL_MS);
	const upstream = { ...(model ? { model } : {}), ...out, stream: true, stream_options: { include_usage: true } };
	let res;
	try {
		const think = setTimeout(() => ac.abort(new DOMException('think', 'TimeoutError')), THINK_MS);
		try {
			res = await (env.LLM_FETCH || fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', 'api-key': key }, body: JSON.stringify(upstream), signal: ac.signal });
		} finally {
			clearTimeout(think);
		}
	} catch (e) {
		// Timeout or a dropped connection: Azure may still have run (and billed) it. Charge the full reservation.
		clearTimeout(cap);
		console.error('llm upstream', e?.name || 'error'); // never the request, never the key
		await settle(worst);
		throw new HttpError(503, 'the AI service did not answer in time: try again', 'llm_upstream');
	}
	if (!res.ok) {
		clearTimeout(cap);
		let text = '';
		try {
			text = await res.text();
		} catch {}
		console.error('llm upstream status', res.status, redact(text, key));
		await settle(0); // an error status is not billed
		const s = res.status === 429 ? 429 : res.status >= 500 ? 502 : 400;
		throw new HttpError(s, `AI service error ${res.status}`, 'llm_upstream');
	}

	/** Read the answer, charge it, and give the reply in Azure's shape (plus the budget). */
	const answer = async (onTokens) => {
		let got;
		try {
			got = isStream(res) ? await readStream(res, { onTokens, abort: () => ac.abort(), idleMs: env.LLM_IDLE_MS || IDLE_MS, thinkMs: env.LLM_THINK_MS || THINK_MS }) : parseWhole(await res.text());
		} catch (e) {
			ac.abort();
			await settle(worst);
			if (e?.code === 'unreadable') throw new HttpError(502, 'the AI service sent something unreadable', 'llm_upstream');
			console.error('llm upstream read', e?.name || 'error');
			throw new HttpError(503, e?.name === 'TimeoutError' ? 'the AI service stopped answering: try again' : 'the AI reply was cut off: try again', 'llm_upstream');
		} finally {
			clearTimeout(cap);
		}
		const { content, finish, usage } = got;
		const pt = Number(usage?.prompt_tokens);
		const ct = Number(usage?.completion_tokens);
		// A reply with no usage still costs: charge an estimate rather than let it through free.
		const prompt = Number.isFinite(pt) && pt >= 0 ? Math.floor(pt) : Math.ceil(inputBytes / 3);
		const completion = Number.isFinite(ct) && ct >= 0 ? Math.floor(ct) : Math.ceil(content.length / 2);
		const used = await settle(prompt + completion);
		// Charged. If the lease was lost meanwhile the holder no longer owns this answer.
		if (!job.fence) await S.fenced(env.DB, job.id, job.runner, job.epoch);
		return {
			choices: [{ message: { role: 'assistant', content }, finish_reason: finish ?? null }],
			usage: { prompt_tokens: prompt, completion_tokens: completion },
			budget: { used, budget, remaining: Math.max(0, budget - used) },
		};
	};
	return { answer, abort: () => ac.abort() };
}

/** The runner's /llm reply: one JSON body, or (0.5.1+) NDJSON progress lines and the answer. */
async function reply(request, answer, abort, ctx) {

	// A runner from before 0.5.1 wants one JSON reply; a newer one asks for the answer as NDJSON lines:
	// {"progress":{"tokens":N}} while it comes in, then {"done":{…the JSON reply…}} or {"error":{status,code,message}}.
	if (!/application\/x-ndjson/.test(request.headers.get('accept') || '')) return json(await answer(null));
	const { readable, writable } = new TransformStream();
	const w = writable.getWriter();
	const enc = new TextEncoder();
	let gone = false;
	let last = 0;
	let tokens = 0;
	const send = (o) => {
		if (gone) return;
		last = Date.now();
		w.write(enc.encode(JSON.stringify(o) + '\n')).catch(() => {
			gone = true; // the runner went away: stop the model too (the reservation is charged in full)
			abort();
		});
	};
	const alive = setInterval(() => {
		if (Date.now() - last >= KEEPALIVE_MS - 50) send({ progress: { tokens } });
	}, KEEPALIVE_MS);
	const pump = (async () => {
		try {
			const done = await answer((n) => {
				tokens = n;
				if (Date.now() - last >= 1000) send({ progress: { tokens } });
			});
			send({ done });
		} catch (e) {
			send({ error: { status: e?.status || 500, code: e?.code || 'llm_upstream', message: e?.status ? e.message : 'internal error' } });
		} finally {
			clearInterval(alive);
			w.close().catch(() => {});
		}
	})();
	ctx?.waitUntil?.(pump);
	send({ progress: { tokens: 0 } });
	return new Response(readable, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } });
}

const isStream = (res) => /text\/event-stream/.test(res.headers?.get?.('content-type') || '');

/** A whole (non-streamed) reply: an upstream or a test double that ignored stream:true. */
function parseWhole(text) {
	let obj;
	try {
		obj = JSON.parse(text);
	} catch {
		throw Object.assign(new Error('unreadable'), { code: 'unreadable' });
	}
	const choice = obj?.choices?.[0];
	return { content: typeof choice?.message?.content === 'string' ? choice.message.content : '', finish: choice?.finish_reason ?? null, usage: obj?.usage ?? null };
}

/**
 * Read Azure's server-sent events: the words as they come, the finish reason, and the usage that
 * stream_options.include_usage sends in the last chunk. Throws a TimeoutError when nothing arrives for
 * IDLE_MS (THINK_MS before the first words) and an Error when the stream ends before the model finished
 * (no finish_reason and no usage: the caller charges the reservation).
 */
export async function readStream(res, { onTokens, idleMs = IDLE_MS, thinkMs = THINK_MS, abort } = {}) {
	const reader = res.body.getReader();
	const dec = new TextDecoder();
	let buf = '';
	let content = '';
	let finish = null;
	let usage = null;
	let tokens = 0;
	let events = 0;
	let unreadable = 0;
	const line = (l) => {
		if (!l.startsWith('data:')) return;
		const d = l.slice(5).trim();
		if (!d || d === '[DONE]') return;
		let o;
		try {
			o = JSON.parse(d);
		} catch {
			unreadable++;
			return;
		}
		events++;
		if (o?.usage && typeof o.usage === 'object') usage = o.usage;
		const ch = o?.choices?.[0];
		if (!ch) return;
		const piece = ch.delta?.content;
		if (typeof piece === 'string' && piece) {
			content += piece;
			tokens++; // one content event is about one token
		}
		if (ch.finish_reason) finish = ch.finish_reason;
	};
	try {
		for (;;) {
			let timer;
			const wait = tokens ? idleMs : thinkMs;
			const r = await Promise.race([
				reader.read(),
				new Promise((_, rej) => {
					timer = setTimeout(() => rej(new DOMException('idle', 'TimeoutError')), wait);
				}),
			]).finally(() => clearTimeout(timer));
			if (r.done) break;
			buf += dec.decode(r.value, { stream: true });
			let i;
			while ((i = buf.indexOf('\n')) >= 0) {
				line(buf.slice(0, i).replace(/\r$/, ''));
				buf = buf.slice(i + 1);
			}
			onTokens?.(tokens);
		}
		buf += dec.decode();
		if (buf) line(buf.replace(/\r$/, ''));
	} catch (e) {
		abort?.();
		reader.cancel().catch(() => {});
		throw e;
	}
	if (!events && unreadable) throw Object.assign(new Error('unreadable'), { code: 'unreadable' });
	if (!finish && !usage) throw new Error('the stream ended before the answer did');
	return { content, finish, usage };
}
