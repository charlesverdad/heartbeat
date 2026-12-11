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
export const API_VERSION = '2024-10-21';
const ROLES = new Set(['system', 'user', 'assistant']);
/** Paid calls happen in these stages only. */
const STAGES = ['resolving', 'translating'];
const UPSTREAM_MS = 110_000;

const bad = (m) => new HttpError(400, `llm request: ${m}`, 'bad_llm_request');

/**
 * The request fields a runner may set. Anything else (model, tools, functions, stream, n,
 * logit_bias, user, temperature ...) is refused, not ignored: a field that is not on the list
 * is never forwarded. Returns the body to send upstream, minus the model (the URL names it).
 */
export function validateChat(b) {
	if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('body');
	for (const k of Object.keys(b)) {
		if (!['epoch', 'messages', 'response_format', 'max_completion_tokens'].includes(k)) throw bad(`field "${k}" is not allowed`);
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
	const ver = String(env.AZURE_OPENAI_API_VERSION || API_VERSION);
	if (!/^[0-9a-z-]{4,30}$/.test(ver)) throw new HttpError(503, 'translation api version', 'llm_unconfigured');
	return { url: `${base.origin}/openai/deployments/${dep}/chat/completions?api-version=${ver}`, key };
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
export async function chat(request, env, runner, id, now = Date.now()) {
	const b = await readJson(request, 400_000);
	const job = await S.fenced(env.DB, id, runner.name, b.epoch);
	if (!STAGES.includes(job.state)) throw new HttpError(409, `job is in ${job.state}: no AI calls now`, 'wrong_stage');
	const { out, inputBytes } = validateChat(b);
	const budget = L.limit(env, 'JOB_TOKEN_BUDGET');
	const { url, key } = upstreamUrl(env);
	const worst = estimatePromptTokens(inputBytes, out.messages.length) + out.max_completion_tokens;
	const r = await S.reserveLlm(env.DB, job, worst, budget, now);
	if (r.refused === 'stale') throw S.staleEpoch();
	if (r.refused === 'busy') throw new HttpError(429, 'two AI calls are already running for this video: wait for one to finish', 'llm_busy');
	if (r.refused === 'budget') {
		throw new HttpError(402, `This video has used up its AI budget (${r.used.toLocaleString('en-US')} of ${budget.toLocaleString('en-US')} tokens, counting calls still running), so no more translating or checking is done for it. An admin can raise JOB_TOKEN_BUDGET if more is wanted.`, 'budget_exceeded');
	}
	const settle = (tokens) => S.settleLlm(env.DB, job.id, r.id, tokens);
	let res, text;
	try {
		res = await (env.LLM_FETCH || fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', 'api-key': key }, body: JSON.stringify(out), signal: AbortSignal.timeout(UPSTREAM_MS) });
		text = await res.text();
	} catch (e) {
		// Timeout or a dropped body: Azure may still have run (and billed) it. Charge the full reservation.
		console.error('llm upstream', e?.name || 'error'); // never the request, never the key
		await settle(worst);
		throw new HttpError(503, 'the AI service did not answer in time: try again', 'llm_upstream');
	}
	if (!res.ok) {
		console.error('llm upstream status', res.status, redact(text, key));
		await settle(0); // an error status is not billed
		const s = res.status === 429 ? 429 : res.status >= 500 ? 502 : 400;
		throw new HttpError(s, `AI service error ${res.status}`, 'llm_upstream');
	}
	let obj;
	try {
		obj = JSON.parse(text);
	} catch {
		await settle(worst);
		throw new HttpError(502, 'the AI service sent something unreadable', 'llm_upstream');
	}
	const choice = obj?.choices?.[0];
	const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
	const pt = Number(obj?.usage?.prompt_tokens);
	const ct = Number(obj?.usage?.completion_tokens);
	// A reply with no usage still costs: charge an estimate rather than let it through free.
	const prompt = Number.isFinite(pt) && pt >= 0 ? Math.floor(pt) : Math.ceil(inputBytes / 3);
	const completion = Number.isFinite(ct) && ct >= 0 ? Math.floor(ct) : Math.ceil(content.length / 2);
	const used = await settle(prompt + completion);
	// Charged. If the lease was lost meanwhile the runner no longer owns this answer.
	await S.fenced(env.DB, id, runner.name, b.epoch);
	return json({
		choices: [{ message: { role: 'assistant', content }, finish_reason: choice?.finish_reason ?? null }],
		usage: { prompt_tokens: prompt, completion_tokens: completion },
		budget: { used, budget, remaining: Math.max(0, budget - used) },
	});
}
