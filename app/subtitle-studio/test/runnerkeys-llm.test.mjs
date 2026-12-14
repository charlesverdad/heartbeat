// Runner keys made on the website, the Worker-side LLM proxy, local recordings and receipts,
// the installer downloads, and two upload/expiry fixes from the security check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/worker.mjs';
import { sha256hex, HttpError } from '../src/util.mjs';
import { DAY_MS } from '../src/limits.mjs';
import { MAX_COMPLETION_TOKENS, KINDS } from '../src/llm.mjs';
import { env as makeEnv, ORIGIN } from './fakes.mjs';
import { LLM_MAX_INFLIGHT } from '../src/store.mjs';

const SECRET = 'test-secret-abcdefghijklmnop';
const LOCAL = 'local-0123456789abcdef0123456789abcdef';

async function setup(vars = {}) {
	const env = makeEnv({ MIN_RUNNER_VERSION: '0.4.0', ...vars });
	await env.DB.prepare('INSERT INTO runners (name, token_hash) VALUES (?, ?)').bind('mini', await sha256hex(SECRET)).run();
	let clock = 1_000_000_000_000;
	const call = async (method, path, body, { runner, token, headers = {}, origin = ORIGIN } = {}) => {
		const h = { ...headers };
		if (runner) h.authorization = `Bearer ${token || 'mini.' + SECRET}`;
		else if (method !== 'GET' && origin) h.origin = origin;
		if (body !== undefined) h['content-type'] = 'application/json';
		const req = new Request(ORIGIN + '/video' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		try {
			const res = await route(req, env, {}, clock);
			const text = await res.text();
			return { status: res.status, headers: res.headers, body: text ? (/\bjson\b/.test(res.headers.get('content-type') || '') && !/ndjson/.test(res.headers.get('content-type')) ? JSON.parse(text) : text) : null };
		} catch (e) {
			if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
			throw e;
		}
	};
	return { env, call, tick: (ms) => (clock += ms), now: () => clock };
}

// ------------------------------------------------------------ runner keys

test('create key: the token is shown once, only its hash is stored, and it works as a runner key', async () => {
	const { env, call } = await setup();
	const r = await call('POST', '/api/runners', { name: 'church-mini' });
	assert.equal(r.status, 201);
	const { name, token } = r.body;
	assert.equal(name, 'church-mini');
	const m = /^church-mini\.([A-Za-z0-9_-]{43})$/.exec(token);
	assert.ok(m, 'name.secret with 32 random bytes as base64url');
	const row = await env.DB.prepare('SELECT * FROM runners WHERE name = ?').bind('church-mini').first();
	assert.equal(row.token_hash, await sha256hex(m[1]));
	assert.ok(!JSON.stringify(row).includes(m[1]), 'the secret itself is not stored');
	assert.equal(row.created_by, 'dev@localhost');
	// It authenticates as a runner.
	assert.equal((await call('GET', '/api/runner/self', undefined, { runner: true, token })).status, 200);
	// Listing never shows the token or its hash.
	const list = await call('GET', '/api/runners');
	const mine = list.body.runners.find((x) => x.name === 'church-mini');
	assert.ok(mine && !('token_hash' in mine) && !JSON.stringify(list.body).includes(m[1]));
	// Two keys differ.
	const r2 = await call('POST', '/api/runners', { name: 'second' });
	assert.notEqual(r2.body.token.split('.')[1], m[1]);
});

test('create key: names are validated and unique among active keys', async () => {
	const { call } = await setup();
	for (const bad of ['', 'Has Space', '../x', 'a'.repeat(41), '-lead']) assert.equal((await call('POST', '/api/runners', { name: bad })).status, 400, bad);
	assert.equal((await call('POST', '/api/runners', { name: 'mini' })).body.code, 'name_taken');
	assert.equal((await call('POST', '/api/runners', {})).status, 201, 'default name');
});

test('create key: at most 5 active, revoking frees a slot, and a revoked name can be used again', async () => {
	const { env, call } = await setup();
	for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/api/runners', { name: `r${i}` })).status, 201); // mini + 4 = 5
	const over = await call('POST', '/api/runners', { name: 'r9' });
	assert.equal(over.status, 409);
	assert.equal(over.body.code, 'runner_limit');
	assert.equal((await call('DELETE', '/api/runners/r0')).status, 200);
	const again = await call('POST', '/api/runners', { name: 'r0' });
	assert.equal(again.status, 201);
	// The old token is dead, the new one lives.
	assert.equal((await call('POST', '/api/runners', { name: 'r8' })).body.code, 'runner_limit');
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM runners WHERE revoked = 0').first()).n, 5);
});

test('revoke: the key stops working at once; unknown names are 404', async () => {
	const { call } = await setup();
	const { token } = (await call('POST', '/api/runners', { name: 'temp' })).body;
	assert.equal((await call('GET', '/api/runner/self', undefined, { runner: true, token })).status, 200);
	assert.equal((await call('DELETE', '/api/runners/temp')).status, 200);
	assert.equal((await call('GET', '/api/runner/self', undefined, { runner: true, token })).status, 401);
	assert.equal((await call('DELETE', '/api/runners/temp')).status, 404);
	assert.equal((await call('DELETE', '/api/runners/nobody')).status, 404);
	assert.equal((await call('GET', '/api/runners')).body.runners.some((x) => x.name === 'temp'), false);
});

test('runner key endpoints need our Origin, and the runner area never takes them', async () => {
	const { env, call } = await setup();
	assert.equal((await call('POST', '/api/runners', { name: 'x' }, { origin: 'https://evil.example' })).status, 403);
	assert.equal((await call('POST', '/api/runners', { name: 'x' }, { origin: null })).status, 403);
	assert.equal((await call('DELETE', '/api/runners/mini', undefined, { origin: 'https://evil.example' })).status, 403);
	assert.equal((await env.DB.prepare('SELECT revoked FROM runners WHERE name = ?').bind('mini').first()).revoked, 0);
	// Under the runner area a page-user request is refused (no JWT path there).
	const r = await call('POST', '/api/runner/runners', { name: 'x' });
	assert.equal(r.status, 401);
});

test('the list says who is online, out of date, and what the minimum version is', async () => {
	const { env, call, now } = await setup();
	await env.DB.prepare('UPDATE runners SET version = ?, last_seen = ? WHERE name = ?').bind('0.3.0', now() - 1000, 'mini').run();
	const l = (await call('GET', '/api/runners')).body;
	assert.equal(l.min_version, '0.4.0');
	assert.equal(l.max_runners, 5);
	const mini = l.runners.find((x) => x.name === 'mini');
	assert.equal(mini.online, true);
	assert.equal(mini.outdated, true);
	await env.DB.prepare('UPDATE runners SET version = ? WHERE name = ?').bind('0.4.0', 'mini').run();
	assert.equal((await call('GET', '/api/runners')).body.runners.find((x) => x.name === 'mini').outdated, false);
});

// ------------------------------------------------------------ LLM proxy

async function translating(call, env, state = 'translating') {
	const id = (await call('POST', '/api/jobs', { source: { kind: 'youtube', id: 'abcdefghijk' }, title: 'S' })).body.job.id;
	await env.DB.prepare('UPDATE jobs SET state = ?, runner = ?, epoch = 3, lease_until = ? WHERE id = ?').bind(state, 'mini', 9e15, id).run();
	return id;
}

function fakeUpstream(reply = {}) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, init, body: JSON.parse(init.body) });
		const status = reply.status ?? 200;
		return new Response(JSON.stringify(reply.body ?? { choices: [{ message: { content: '{"translations":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status });
	};
	fn.calls = calls;
	return fn;
}

const chatBody = (extra = {}) => ({ epoch: 3, messages: [{ role: 'system', content: 'brief' }, { role: 'user', content: 'hello' }], ...extra });
const llmEnv = (up, extra = {}) => ({ AZURE_OPENAI_KEY: 'sekret-key-123', AZURE_OPENAI_ENDPOINT: 'https://oai.example.openai.azure.com/', LLM_FETCH: up, ...extra });

test('llm: forwards with the Worker\'s own key and deployment, charges usage, answers in Azure shape', async () => {
	const up = fakeUpstream();
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ response_format: { type: 'json_object' } }), { runner: true });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.choices[0].message.content, '{"translations":[]}');
	assert.deepEqual(r.body.usage, { prompt_tokens: 100, completion_tokens: 50 });
	assert.equal(r.body.budget.used, 150);
	assert.equal(r.body.budget.remaining, 600_000 - 150);
	const c = up.calls[0];
	// The v1 GA API, the Worker's deployment as the model, and always streamed with usage in the last chunk.
	assert.equal(c.url, 'https://oai.example.openai.azure.com/openai/v1/chat/completions');
	assert.equal(c.init.headers['api-key'], 'sekret-key-123');
	assert.deepEqual(c.body, { model: 'gpt-6.2-astra', messages: chatBody().messages, max_completion_tokens: MAX_COMPLETION_TOKENS, response_format: { type: 'json_object' }, stream: true, stream_options: { include_usage: true } });
	// The same total the runner's usage call reads.
	assert.equal((await call('POST', `/api/runner/jobs/${id}/usage`, { epoch: 3, tokens: 0 }, { runner: true })).body.used, 150);
	// The key is never in the answer.
	assert.ok(!JSON.stringify(r.body).includes('sekret'));
});

test('llm: the deployment is a Worker var', async () => {
	const up = fakeUpstream();
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up, { AZURE_OPENAI_DEPLOYMENT: 'other-model' }));
	const id = await translating(call, env, 'resolving');
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).status, 200);
	assert.equal(up.calls[0].body.model, 'other-model');
	// A dated api-version, when set, uses the old per-deployment URL.
	env.AZURE_OPENAI_API_VERSION = '2025-04-01-preview';
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).status, 200);
	assert.equal(up.calls[1].url, 'https://oai.example.openai.azure.com/openai/deployments/other-model/chat/completions?api-version=2025-04-01-preview');
	assert.equal(up.calls[1].body.model, undefined);
});

test('llm: fenced by job, runner and epoch, and only in resolving or translating', async () => {
	const up = fakeUpstream();
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ epoch: 2 }), { runner: true })).status, 409, 'wrong epoch');
	await env.DB.prepare(`INSERT INTO runners (name, token_hash) VALUES ('mac2', ?)`).bind(await sha256hex(SECRET + 'x')).run();
	const other = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true, token: 'mac2.' + SECRET + 'x' });
	assert.equal(other.status, 409, 'another runner');
	assert.equal((await call('POST', `/api/runner/jobs/${'0'.repeat(32)}/llm`, chatBody(), { runner: true })).status, 404);
	await env.DB.prepare(`UPDATE jobs SET state = 'rendering' WHERE id = ?`).bind(id).run();
	const wrong = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.equal(wrong.status, 409);
	assert.equal(wrong.body.code, 'wrong_stage');
	assert.equal(up.calls.length, 0, 'nothing reached the upstream');
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody())).status, 401, 'no token');
});

test('llm: the budget is reserved up front and settled from the response usage', async () => {
	const up = fakeUpstream({ body: { choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 600, completion_tokens: 500 } } });
	// Each call reserves est(prompt) + max_completion_tokens = 7 + 1500 here, so 2200 admits two calls.
	const { env, call } = await setup({ JOB_TOKEN_BUDGET: '3300' });
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const go = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1500 }), { runner: true });
	assert.equal((await go()).body.budget.used, 1100);
	assert.equal((await go()).body.budget.used, 2200);
	const third = await go(); // 2200 + 1507 > 3300
	assert.equal(third.status, 402);
	assert.equal(third.body.code, 'budget_exceeded');
	assert.equal(up.calls.length, 2);
	assert.equal((await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used, 2200);
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0, 'every reservation settled');
});

test('llm: a reply without usage is charged an estimate, not given free', async () => {
	const up = fakeUpstream({ body: { choices: [{ message: { content: 'abcdef' } }] } });
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.ok(r.body.budget.used > 0);
});

test('llm: only whitelisted fields, capped sizes, no tools, model never set by the runner', async () => {
	const up = fakeUpstream();
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const post = (b) => call('POST', `/api/runner/jobs/${id}/llm`, b, { runner: true });
	for (const extra of [{ model: 'gpt-expensive' }, { tools: [{ type: 'function' }] }, { functions: [] }, { tool_choice: 'auto' }, { stream: true }, { n: 5 }, { temperature: 2 }, { user: 'x' }, { logit_bias: {} }]) {
		const r = await post(chatBody(extra));
		assert.equal(r.status, 400, JSON.stringify(extra));
		assert.equal(r.body.code, 'bad_llm_request');
	}
	assert.equal((await post(chatBody({ max_completion_tokens: MAX_COMPLETION_TOKENS + 1 }))).status, 400);
	assert.equal((await post(chatBody({ max_completion_tokens: 0 }))).status, 400);
	assert.equal((await post(chatBody({ max_completion_tokens: 1.5 }))).status, 400);
	assert.equal((await post(chatBody({ max_completion_tokens: MAX_COMPLETION_TOKENS }))).status, 200);
	assert.equal((await post({ epoch: 3, messages: [] })).status, 400);
	assert.equal((await post({ epoch: 3 })).status, 400);
	assert.equal((await post({ epoch: 3, messages: [{ role: 'tool', content: 'x' }] })).status, 400);
	assert.equal((await post({ epoch: 3, messages: [{ role: 'user', content: [{ type: 'image_url' }] }] })).status, 400);
	assert.equal((await post({ epoch: 3, messages: [{ role: 'user', content: 'x', tool_calls: [] }] })).status, 400);
	assert.equal((await post({ epoch: 3, messages: Array.from({ length: 41 }, () => ({ role: 'user', content: 'x' })) })).status, 400);
	assert.equal((await post(chatBody({ response_format: { type: 'json_schema', json_schema: {} } }))).status, 400);
	assert.equal((await post(chatBody({ response_format: { type: 'json_object', extra: 1 } }))).status, 400);
	const big = await post({ epoch: 3, messages: [{ role: 'user', content: 'a'.repeat(200 * 1024 + 1) }] });
	assert.equal(big.status, 413);
	const ok = await post({ epoch: 3, messages: [{ role: 'user', content: 'a'.repeat(200 * 1024) }] });
	assert.equal(ok.status, 200, 'exactly 200 KB is fine');
	// Everything that passed carried only whitelisted fields, and never a model.
	for (const c of up.calls) assert.deepEqual(Object.keys(c.body).filter((k) => !['model', 'messages', 'max_completion_tokens', 'response_format', 'stream', 'stream_options'].includes(k)), []);
	for (const c of up.calls) assert.equal(c.body.model, 'gpt-6.2-astra', 'the model is always the Worker\'s own');
	// A call kind is a name, never a value: the Worker fixes what it means.
	assert.equal((await post(chatBody({ kind: 'resolve' }))).status, 200);
	assert.equal(up.calls.at(-1).body.reasoning_effort, KINDS.resolve.reasoning_effort);
	assert.equal(up.calls.at(-1).body.reasoning_effort, 'low');
	assert.equal((await post(chatBody({ kind: 'translate' }))).status, 200);
	assert.equal(up.calls.at(-1).body.reasoning_effort, 'medium');
	assert.equal((await post(chatBody({ kind: 'high' }))).status, 400);
	assert.equal((await post(chatBody({ reasoning_effort: 'high' }))).status, 400);
	assert.equal((await post(chatBody({ stream: false }))).status, 400);
	assert.equal((await post(chatBody({ kind: 'toString' }))).status, 400);
});

test('llm: upstream error statuses map to short messages and charge nothing; the upstream text stays server-side', async () => {
	const { env, call } = await setup();
	const id = await translating(call, env);
	const post = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	const logged = [];
	const realErr = console.error;
	console.error = (...a) => logged.push(a.join(' '));
	try {
		Object.assign(env, llmEnv(fakeUpstream({ status: 429, body: { error: 'slow down' } })));
		const r429 = await post();
		assert.equal(r429.status, 429);
		assert.equal(r429.body.error, 'AI service error 429');
		env.LLM_FETCH = fakeUpstream({ status: 500, body: { error: 'boom' } });
		assert.equal((await post()).status, 502);
		env.LLM_FETCH = fakeUpstream({ status: 400, body: { error: { code: 'content_filter', message: 'deployment gpt-secret-name at sekret-key-123 abcdefghijklmnopqrstuvwxyz0123' } } });
		const f = await post();
		assert.equal(f.status, 400);
		assert.equal(f.body.error, 'AI service error 400');
		const wire = JSON.stringify(f.body);
		assert.ok(!wire.includes('sekret') && !wire.includes('content_filter') && !wire.includes('gpt-secret-name'));
	} finally {
		console.error = realErr;
	}
	const log = logged.join('\n');
	assert.match(log, /content_filter/, 'a snippet is logged');
	assert.ok(!log.includes('sekret-key-123') && !log.includes('abcdefghijklmnopqrstuvwxyz0123'), 'but redacted');
	assert.equal((await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used, 0);
});

test('llm: a timeout, a dropped body or unreadable JSON charges the full reservation', async () => {
	const { env, call } = await setup();
	const id = await translating(call, env);
	const post = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true });
	const worst = Math.ceil(('brief'.length + 'hello'.length) / 2) + 16 + 1000; // bytes/2 + 8 per message + max
	const used = async () => (await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used;
	Object.assign(env, llmEnv(null));
	env.LLM_FETCH = async () => {
		throw new Error('network down with sekret-key-123');
	};
	const n = await post();
	assert.equal(n.status, 503);
	assert.ok(!JSON.stringify(n.body).includes('sekret'));
	assert.equal(await used(), worst, 'timeout');
	env.LLM_FETCH = async () => ({ ok: true, status: 200, text: async () => { throw new Error('reset'); } });
	assert.equal((await post()).status, 503);
	assert.equal(await used(), 2 * worst, 'body read failure');
	env.LLM_FETCH = fakeUpstream({ body: 'not json at all' });
	env.LLM_FETCH = async () => new Response('<html>', { status: 200 });
	assert.equal((await post()).status, 502);
	assert.equal(await used(), 3 * worst, 'parse failure');
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
});

test('llm: parallel calls cannot overshoot the budget: reservations are taken before any upstream call', async () => {
	// Budget fits exactly two reservations of 1007 (the concurrency cap is higher); a third in flight is refused.
	let release;
	const gate = new Promise((r) => (release = r));
	const up = async (url, init) => {
		up.calls.push(1);
		await gate;
		return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 7, completion_tokens: 1000 } }));
	};
	up.calls = [];
	const { env, call } = await setup({ JOB_TOKEN_BUDGET: '2100' });
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const go = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true });
	const all = Promise.all(Array.from({ length: 8 }, go));
	await new Promise((r) => setTimeout(r, 50));
	const mid = (await env.DB.prepare('SELECT COALESCE(SUM(tokens),0) t, COUNT(*) n FROM llm_reservations').first());
	assert.ok(mid.n <= 2 && mid.t <= 2100, `reserved ${mid.n} calls / ${mid.t}`);
	release();
	const rs = await all;
	const ok = rs.filter((r) => r.status === 200).length;
	assert.ok(ok >= 1 && ok <= 2);
	assert.equal(up.calls.length, ok, 'only admitted calls reached the upstream');
	for (const r of rs.filter((r) => r.status !== 200)) assert.ok([402, 429].includes(r.status), r.status);
	const total = (await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used;
	assert.ok(total <= 2100, `charged ${total}`);
	assert.equal(total, ok * 1007);
});

test('llm: at most LLM_MAX_INFLIGHT calls in flight per job, and the cap frees when one finishes', async () => {
	const releases = [];
	const up = async () => {
		await new Promise((r) => releases.push(r));
		return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
	};
	const { env, call } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	const go = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.equal(LLM_MAX_INFLIGHT, 4, '0.5.2: languages and parts in parallel');
	const held = Array.from({ length: LLM_MAX_INFLIGHT }, go);
	await new Promise((r) => setTimeout(r, 50));
	const c = await go();
	assert.equal(c.status, 429);
	assert.equal(c.body.code, 'llm_busy');
	releases.shift()();
	assert.equal((await held[0]).status, 200);
	const d = go();
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(releases.length, LLM_MAX_INFLIGHT, 'a slot was free again');
	releases.forEach((r) => r());
	for (const h of held.slice(1)) assert.equal((await h).status, 200);
	assert.equal((await d).status, 200);
});

test('llm: losing the lease mid-call still charges the usage; the stale runner gets 409', async () => {
	const { env, call } = await setup();
	const id = await translating(call, env);
	Object.assign(env, llmEnv(null));
	env.LLM_FETCH = async () => {
		await env.DB.prepare('UPDATE jobs SET epoch = 4, runner = NULL WHERE id = ?').bind(id).run(); // lease taken over mid-call
		return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 40, completion_tokens: 60 } }));
	};
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.equal(r.status, 409);
	assert.equal(r.body.code, 'stale_epoch');
	assert.equal((await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used, 100, 'charged anyway');
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
	// And a stale runner cannot START a call (fenced at the reservation).
	env.LLM_FETCH = fakeUpstream();
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).status, 409);
	assert.equal(env.LLM_FETCH.calls.length, 0);
});

test('llm: the lease lost between the read and the reservation is refused before any upstream call', async () => {
	const { env, call } = await setup();
	const id = await translating(call, env);
	const up = fakeUpstream();
	Object.assign(env, llmEnv(up));
	const realPrepare = env.DB.prepare.bind(env.DB);
	let flipped = false;
	env.DB.prepare = (sql) => {
		if (!flipped && /INSERT INTO llm_reservations/.test(sql)) {
			flipped = true;
			env.DB._db.exec(`UPDATE jobs SET epoch = 9 WHERE id = '${id}'`);
		}
		return realPrepare(sql);
	};
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).status, 409);
	assert.equal(up.calls.length, 0);
});

test('llm: a reservation left by a crashed Worker expires after 12 minutes (longer than any streamed call), charged at full cost', async () => {
	const up = fakeUpstream();
	const { env, call, tick, now } = await setup();
	Object.assign(env, llmEnv(up));
	const id = await translating(call, env);
	// Leaked reservations fill the cap.
	for (let i = 0; i < LLM_MAX_INFLIGHT; i++) await env.DB.prepare('INSERT INTO llm_reservations (job, tokens, created_at) VALUES (?, ?, ?)').bind(id, 5000, now()).run();
	const go = () => call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.equal((await go()).status, 429);
	tick(11 * 60_000);
	assert.equal((await go()).status, 429, 'not yet');
	tick(61_000);
	const r = await go();
	assert.equal(r.status, 200);
	assert.equal(r.body.budget.used, LLM_MAX_INFLIGHT * 5000 + 150, 'the leaked reservations were charged in full, then this call');
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
});

test('llm: without a key or an https endpoint it says so instead of calling out', async () => {
	const up = fakeUpstream();
	const { env, call } = await setup();
	const id = await translating(call, env);
	Object.assign(env, { LLM_FETCH: up });
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).body.code, 'llm_unconfigured');
	Object.assign(env, llmEnv(up, { AZURE_OPENAI_ENDPOINT: 'http://insecure.example/' }));
	assert.equal((await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true })).status, 503);
	assert.equal(up.calls.length, 0);
});

// ------------------------------------------------------------ local recordings and receipts

test('local recordings: listed by the runner under an opaque id; only a listed one can start a job', async () => {
	const { call } = await setup();
	const put = await call('PUT', '/api/runner/recordings', { items: [{ id: LOCAL, name: 'Sunday.mp4', size: 5, modified: '2026-12-13T01:00:00Z', duration: 60 }, { id: '../../etc/passwd', name: 'x' }, { id: 'driveFileId_0123456789', name: 'D.mp4' }] }, { runner: true });
	assert.equal(put.body.count, 2, 'a path is not an id');
	const list = (await call('GET', '/api/recordings')).body.items;
	assert.deepEqual(list.map((i) => [i.id, i.kind]), [[LOCAL, 'local'], ['driveFileId_0123456789', 'drive']]);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'local', id: LOCAL }, title: 'x' })).status, 201);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'local', id: 'local-' + 'f'.repeat(32) }, title: 'x' })).status, 400, 'not listed');
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'local', id: '/etc/passwd' }, title: 'x' })).status, 400);
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'local', id: 'driveFileId_0123456789' }, title: 'x' })).status, 400, 'a Drive id is not a local id');
	assert.equal((await call('POST', '/api/jobs', { source: { kind: 'drive', id: LOCAL }, title: 'x' })).status, 400, 'a local id is not a Drive id');
});

test('the heartbeat reports local delivery and the folders; the pages read them', async () => {
	const { call, env } = await setup();
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0', delivers: ['local', 'r2', 'bogus'], local_dir: '/Users/x/Movies/Subtitled Sermons', recordings_dir: '/Users/x/Movies' }, { runner: true });
	const id = (await call('POST', '/api/jobs', { source: { kind: 'youtube', id: 'abcdefghijk' }, title: 'S' })).body.job.id;
	const j = (await call('GET', `/api/jobs/${id}`)).body;
	assert.deepEqual(j.delivers, ['local', 'r2']);
	assert.equal(j.local_dir, '/Users/x/Movies/Subtitled Sermons');
	assert.equal((await call('GET', '/api/recordings')).body.folder, '/Users/x/Movies');
	void env;
});

test('a local receipt keeps path, size and MD5, fenced like the others', async () => {
	const { env, call } = await setup();
	const id = await translating(call, env, 'delivering');
	const md5 = 'a'.repeat(32);
	const r = await call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: 3, kind: 'local', key: 'Heartbeat-x.mp4', state: 'done', ref: '/Users/x/Movies/Subtitled Sermons/Heartbeat-x.mp4', size: 123, md5 }, { runner: true });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	const d = await env.DB.prepare(`SELECT * FROM deliveries WHERE job = ? AND kind = 'local'`).bind(id).first();
	assert.equal(d.ref, '/Users/x/Movies/Subtitled Sermons/Heartbeat-x.mp4');
	assert.equal(d.size, 123);
	assert.equal(d.md5, md5);
	assert.equal((await call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: 2, kind: 'local', key: 'x', state: 'done' }, { runner: true })).status, 409);
	// A bad md5 is dropped, not stored.
	await call('POST', `/api/runner/jobs/${id}/delivery`, { epoch: 3, kind: 'local', key: 'Heartbeat-x.mp4', state: 'done', size: 'big', md5: 'zz' }, { runner: true });
	const d2 = await env.DB.prepare(`SELECT * FROM deliveries WHERE job = ? AND kind = 'local'`).bind(id).first();
	assert.equal(d2.md5, md5);
});

// ------------------------------------------------------------ installer downloads

test('the installer and the bundle are served behind sign-in, as downloads that are never cached', async () => {
	const { env, call } = await setup();
	env.ASSETS = {
		fetch: async (req) => {
			const p = new URL(req.url).pathname;
			if (p === '/video/runner/install.command') return new Response('#!/bin/bash\n', { headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=3600' } });
			if (p === '/video/runner/runner.tar.gz') return new Response('gz', { headers: { 'content-type': 'application/gzip' } });
			return new Response('nope', { status: 404 });
		},
	};
	const a = await call('GET', '/runner/install.command');
	assert.equal(a.status, 200);
	assert.equal(a.headers.get('cache-control'), 'no-store');
	assert.match(a.headers.get('content-disposition'), /attachment; filename="install.command"/);
	assert.equal(a.headers.get('x-content-type-options'), 'nosniff');
	const b = await call('GET', '/runner/runner.tar.gz');
	assert.match(b.headers.get('content-disposition'), /runner.tar.gz/);
	assert.equal((await call('GET', '/runner/missing')).status, 404);
	// Without Access it is 401 (DEV_NO_ACCESS off and no JWT).
	delete env.DEV_NO_ACCESS;
	env.ACCESS_TEAM_DOMAIN = 'team.example';
	env.ACCESS_AUD = 'aud';
	assert.equal((await call('GET', '/runner/install.command')).status, 401);
});

test('/api/runner/self tells the installer whether this runner is online', async () => {
	const { call, now } = await setup();
	let s = (await call('GET', '/api/runner/self', undefined, { runner: true })).body;
	assert.equal(s.online, false);
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	s = (await call('GET', '/api/runner/self', undefined, { runner: true })).body;
	assert.equal(s.online, true);
	assert.equal(s.version, '0.4.0');
	assert.equal(s.min_version, '0.4.0');
	assert.equal(s.last_seen, now());
});

// ------------------------------------------------------------ security-check fixes

test('expiry: an R2 failure on one job does not strand its rows or stop the others', async () => {
	const { env, call, tick } = await setup({ MAX_OPEN_JOBS: '1000' });
	const a = await call('POST', '/api/uploads', { name: 'a.mp4', size: 5000, title: 'a' });
	const b = await call('POST', '/api/uploads', { name: 'b.mp4', size: 5000, title: 'b' });
	assert.equal(a.status, 201);
	assert.equal(b.status, 201);
	const realAbort = env.MEDIA.resumeMultipartUpload.bind(env.MEDIA);
	let failed = 0;
	env.MEDIA.resumeMultipartUpload = (key, uploadId) => {
		const up = realAbort(key, uploadId);
		return {
			...up,
			abort: async () => {
				failed++;
				throw new Error('R2 is having a bad day');
			},
		};
	};
	env.MEDIA.delete = async () => {
		throw new Error('R2 delete failed');
	};
	tick(15 * DAY_MS);
	const hb = await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	assert.equal(hb.status, 200);
	assert.ok(failed >= 1);
	for (const j of [a, b]) {
		assert.equal((await call('GET', `/api/jobs/${j.body.job_id}`)).body.job.state, 'failed');
		assert.equal(await env.DB.prepare('SELECT 1 FROM uploads WHERE job = ?').bind(j.body.job_id).first(), null, 'the upload row is gone anyway');
	}
});

test('an upload that is still sending parts is not idle: each part bumps updated_at', async () => {
	const { env, call, tick, now } = await setup();
	const up = await call('POST', '/api/uploads', { name: 'a.mp4', size: 5000, title: 'a' });
	const id = up.body.job_id;
	const before = (await env.DB.prepare('SELECT updated_at FROM jobs WHERE id = ?').bind(id).first()).updated_at;
	tick(13 * DAY_MS);
	const req = new Request(`${ORIGIN}/video/api/uploads/${id}/1`, { method: 'PUT', headers: { origin: ORIGIN, 'content-length': '5000' }, body: new Uint8Array(5000) });
	const res = await route(req, env, {}, now());
	assert.equal(res.status, 200);
	const after = (await env.DB.prepare('SELECT updated_at FROM jobs WHERE id = ?').bind(id).first()).updated_at;
	assert.ok(after > before);
	tick(2 * DAY_MS); // 15 days after the start, 2 after the last part
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'uploading', 'not expired mid-upload');
	tick(13 * DAY_MS);
	await call('POST', '/api/runner/heartbeat', { version: '0.4.0' }, { runner: true });
	assert.equal((await call('GET', `/api/jobs/${id}`)).body.job.state, 'failed', 'still expires once truly abandoned');
});

// ------------------------------------------------------------ streamed replies (0.5.1)

/** An Azure-like server-sent-event upstream. `events` are objects (sent as data: lines), 'wait:ms' pauses, 'cut' ends early. */
function sseUpstream(events, { status = 200 } = {}) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, init, body: JSON.parse(init.body) });
		const enc = new TextEncoder();
		const body = new ReadableStream({
			async start(c) {
				init.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
				for (const e of events) {
					if (init.signal?.aborted) return;
					if (typeof e === 'string' && e.startsWith('wait:')) await new Promise((r) => setTimeout(r, Number(e.slice(5))));
					else if (e === 'cut') return c.close();
					else c.enqueue(enc.encode(typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`));
				}
				c.enqueue(enc.encode('data: [DONE]\n\n'));
				c.close();
			},
		});
		return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
	};
	fn.calls = calls;
	return fn;
}
const delta = (t) => ({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] });
const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
const usageChunk = (p, c) => ({ choices: [], usage: { prompt_tokens: p, completion_tokens: c, completion_tokens_details: { reasoning_tokens: 40 } } });
const ndjson = (text) => text.trim().split('\n').map((l) => JSON.parse(l));
const usedOf = async (env, id) => (await env.DB.prepare('SELECT tokens_used FROM jobs WHERE id = ?').bind(id).first()).tokens_used;

test('llm stream: usage comes from the final chunk, and an old runner still gets one JSON reply', async () => {
	const { env, call } = await setup();
	Object.assign(env, llmEnv(sseUpstream([{ choices: [], prompt_filter_results: [] }, delta('{"fi'), delta('xes":'), delta('[]}'), stop, usageChunk(700, 90)])));
	const id = await translating(call, env, 'resolving');
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ kind: 'resolve' }), { runner: true });
	assert.equal(r.status, 200);
	assert.equal(r.body.choices[0].message.content, '{"fixes":[]}');
	assert.equal(r.body.choices[0].finish_reason, 'stop');
	assert.deepEqual(r.body.usage, { prompt_tokens: 700, completion_tokens: 90 }, 'the real usage (reasoning included), not an estimate');
	assert.equal(await usedOf(env, id), 790);
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
});

test('llm stream: a 0.5.1 runner gets NDJSON progress lines, then the reply', async () => {
	const { env, call } = await setup();
	Object.assign(env, llmEnv(sseUpstream([delta('a'), 'wait:1100', delta('b'), delta('c'), stop, usageChunk(10, 3)])));
	const id = await translating(call, env);
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true, headers: { accept: 'application/x-ndjson' } });
	assert.equal(r.status, 200);
	assert.match(r.headers.get('content-type'), /x-ndjson/);
	const lines = ndjson(r.body);
	assert.deepEqual(lines[0], { progress: { tokens: 0 } });
	assert.ok(lines.some((l) => l.progress?.tokens >= 1), 'tokens so far are reported');
	const done = lines.at(-1).done;
	assert.equal(done.choices[0].message.content, 'abc');
	assert.deepEqual(done.usage, { prompt_tokens: 10, completion_tokens: 3 });
	assert.equal(done.budget.used, 13);
	assert.ok(!r.body.includes('sekret'));
});

test('llm stream: no bytes for the idle time ends the call and charges the full reservation', async () => {
	const { env, call } = await setup();
	Object.assign(env, llmEnv(sseUpstream([delta('a'), 'wait:400', delta('b'), stop, usageChunk(10, 2)]), { LLM_IDLE_MS: 150, LLM_THINK_MS: 150 }));
	const id = await translating(call, env);
	const worst = Math.ceil(('brief'.length + 'hello'.length) / 2) + 16 + 1000;
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true });
	assert.equal(r.status, 503);
	assert.equal(r.body.code, 'llm_upstream');
	assert.equal(await usedOf(env, id), worst);
	// The same through NDJSON: the error is the last line.
	const s = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true, headers: { accept: 'application/x-ndjson' } });
	assert.equal(s.status, 200);
	assert.deepEqual(ndjson(s.body).at(-1).error, { status: 503, code: 'llm_upstream', message: 'the AI service stopped answering: try again' });
	assert.equal(await usedOf(env, id), 2 * worst);
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
});

test('llm stream: a slow first word is thinking, not idle; silence after it is idle', async () => {
	const { env, call } = await setup();
	Object.assign(env, llmEnv(sseUpstream(['wait:300', delta('ok'), stop, usageChunk(5, 1)]), { LLM_IDLE_MS: 150, LLM_THINK_MS: 1000 }));
	const id = await translating(call, env);
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody(), { runner: true });
	assert.equal(r.status, 200);
	assert.equal(r.body.choices[0].message.content, 'ok');
});

test('llm stream: a stream that drops before the end charges the reservation, not the partial usage', async () => {
	const { env, call } = await setup();
	Object.assign(env, llmEnv(sseUpstream([delta('half an ans'), 'cut'])));
	const id = await translating(call, env);
	const worst = Math.ceil(('brief'.length + 'hello'.length) / 2) + 16 + 1000;
	const r = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true });
	assert.equal(r.status, 503);
	assert.match(r.body.error, /cut off/);
	assert.equal(await usedOf(env, id), worst);
	// Finished but no usage chunk (an upstream that ignores include_usage): charged an estimate, not free.
	env.LLM_FETCH = sseUpstream([delta('done'), stop]);
	const ok = await call('POST', `/api/runner/jobs/${id}/llm`, chatBody({ max_completion_tokens: 1000 }), { runner: true });
	assert.equal(ok.status, 200);
	assert.ok(ok.body.usage.prompt_tokens > 0 && ok.body.usage.completion_tokens > 0);
});

test('llm stream: a runner that hangs up mid-answer stops the call and pays the reservation', async () => {
	const { env, call, now } = await setup();
	let aborted = false;
	const up = sseUpstream([delta('a'), 'wait:1100', delta('b'), 'wait:1100', delta('c'), 'wait:1100', delta('d'), stop, usageChunk(10, 4)]);
	Object.assign(env, llmEnv(async (url, init) => {
		init.signal.addEventListener('abort', () => (aborted = true));
		return up(url, init);
	}));
	const id = await translating(call, env);
	const worst = Math.ceil(('brief'.length + 'hello'.length) / 2) + 16 + 1000;
	const req = new Request(ORIGIN + `/video/api/runner/jobs/${id}/llm`, { method: 'POST', headers: { authorization: `Bearer mini.${SECRET}`, 'content-type': 'application/json', accept: 'application/x-ndjson' }, body: JSON.stringify(chatBody({ max_completion_tokens: 1000 })) });
	let pump;
	const res = await route(req, env, { waitUntil: (p) => (pump = p) }, now());
	const reader = res.body.getReader();
	await reader.read(); // the first progress line
	await reader.cancel(); // the runner hangs up
	await pump;
	assert.ok(aborted, 'the model is stopped');
	assert.equal(await usedOf(env, id), worst);
	assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM llm_reservations').first()).n, 0);
});

test('llm stream: hanging up is charged in full (readStream aborts the upstream)', async () => {
	const { readStream } = await import('../src/llm.mjs');
	const enc = new TextEncoder();
	let cancelled = false;
	const body = new ReadableStream({
		start(c) {
			c.enqueue(enc.encode(`data: ${JSON.stringify(delta('a'))}\n\n`));
		},
		cancel() {
			cancelled = true;
		},
	});
	let aborted = false;
	await assert.rejects(readStream(new Response(body), { idleMs: 50, thinkMs: 50, abort: () => (aborted = true) }), { name: 'TimeoutError' });
	assert.ok(aborted && cancelled, 'the upstream is told to stop');
});
