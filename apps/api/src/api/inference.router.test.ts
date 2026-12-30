// Named-model routing through /v1/inference, driven over HTTP against fake
// Morph, Zen and OpenRouter upstreams. No database: the caller is an admin
// (no spend gate) and config is never loaded, so the meter records nothing.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';
import { __setConfigValueForTest, configValidationError, inferenceErgoFallbackEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { __resetBreakersForTest } from '../inferenceBreaker';
import { costMicros, inferenceModel, tokenCounts, upstreamRequest, upstreamSession } from '../inferenceModels';

type Hit = { upstream: string; headers: Headers; body: any };
let hits: Hit[] = [];
// Per upstream: what to answer next. 'ok' serves; a number answers that status;
// 'frame429' answers 200 with an error as the first SSE data frame.
let plan: Record<string, 'ok' | number | 'frame429' | 'hang' | 'split' | 'pause'> = {};
const servers: ReturnType<typeof Bun.serve>[] = [];
const usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 400 } };

function fakeUpstream(name: string) {
  const server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    hits.push({ upstream: name, headers: req.headers, body });
    const mode = plan[`${name}:${body.model}`] ?? plan[name] ?? 'ok';
    if (mode === 'hang') { await Bun.sleep(1_000); return new Response('late', { headers: { 'content-type': 'text/event-stream' } }); }
    if (typeof mode === 'number') return Response.json({ error: { message: `${name} says ${mode}`, code: mode, metadata: { provider_name: 'SomeHost' } } }, { status: mode });
    if (mode === 'frame429') {
      return new Response(`: keepalive\n\ndata: ${JSON.stringify({ error: { message: 'busy', code: 429 } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    }
    // Every upstream adds usage fields of its own: a cost, account flags, a
    // block named after itself, extra detail keys. None may reach the caller.
    const vendorUsage = { ...usage, opencode: { cost: 0.01, tier: 'zen' }, upstream_inference_cost: 0.02,
      prompt_tokens_details: { ...usage.prompt_tokens_details, upstream_cache: 'hit' },
      completion_tokens_details: { reasoning_tokens: 50, opencode_reasoning: 'x' } };
    const upstreamUsage = name === 'openrouter' ? { ...vendorUsage, cost: 0.123, is_byok: false } : vendorUsage;
    // What real upstreams add: their own ids, fingerprints, provider fields,
    // native finish reasons, and (OpenRouter) a processing comment.
    const tag = { id: `gen-${name}-1`, system_fingerprint: `fp_${name}`, provider: 'SomeHost' };
    if (!body.stream) {
      return Response.json({ ...tag, model: body.model, choices: [{ message: { content: 'hi' }, native_finish_reason: 'stop' }], usage: upstreamUsage });
    }
    const frames = [
      ...(name === 'openrouter' ? [': OPENROUTER PROCESSING\n\n'] : []),
      `data: ${JSON.stringify({ ...tag, model: body.model, choices: [{ delta: { content: 'hi' } }] })}\n\n`,
      `data: ${JSON.stringify({ ...tag, model: body.model, choices: [], usage: upstreamUsage })}\n\n`,
      'data: [DONE]\n\n',
    ];
    if (mode === 'pause') {
      // A reasoning model that sends its first frame, then nothing while it thinks (Bedrock's Ergo).
      const [head, ...rest] = frames;
      return new Response(new ReadableStream({ async start(c) {
        c.enqueue(new TextEncoder().encode(head));
        await Bun.sleep(250);
        c.enqueue(new TextEncoder().encode(rest.join('')));
        c.close();
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (mode === 'split') {
      // Real upstreams split events across TCP chunks: send 7 bytes at a time.
      const bytes = new TextEncoder().encode(frames.join(''));
      return new Response(new ReadableStream({ async start(c) {
        for (let i = 0; i < bytes.length; i += 7) { c.enqueue(bytes.slice(i, i + 7)); await Bun.sleep(1); }
        c.close();
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  servers.push(server);
  process.env[`PT_INFERENCE_${name.toUpperCase()}_URL`] = `http://127.0.0.1:${server.port}`;
  process.env[`PT_INFERENCE_${name.toUpperCase()}_API_KEY`] = `${name}-key`;
}

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_test', userId: 'u1', role: 'admin' }); await next(); })
  .route('/v1/inference', inferenceRoute);

const chat = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  app.request('/v1/inference/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi', reasoning: 'prior' }], reasoning: { effort: 'high' }, ...body }),
  });

beforeAll(() => { for (const n of ['morph', 'zen', 'openrouter']) fakeUpstream(n); });
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const n of ['MORPH', 'ZEN', 'OPENROUTER']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
});
beforeEach(() => { hits = []; plan = {}; __resetBreakersForTest(); });
afterEach(() => { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); __setConfigValueForTest(K.INFERENCE_ERGO_FALLBACK, undefined); });

// deepseek-v4.1-flash at µ$/1M 300_000 in, 6_000 cached, 1_200_000 out:
// 600 uncached + 400 cached + 200 out = (600*0.3 + 400*0.006 + 200*1.2) / 1e6 USD.
const DEEPSEEK_COST = (600 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1e6;

test('the first upstream (Morph) serves under its own model id; the caller sees the public id and Platinum price', async () => {
  const res = await chat({ model: 'deepseek-v4.1-flash' });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits.map((h) => h.upstream)).toEqual(['morph']);
  expect(hits[0]!.body.model).toBe('morph-dsv41flash-1214');
  expect(hits[0]!.headers.get('authorization')).toBe('Bearer morph-key');
  expect(j.model).toBe('deepseek-v4.1-flash');
  expect(j.provider).toBeUndefined();
  expect(j.usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('Morph 429 fails over to Zen with a strict OpenAI body and a server-derived session', async () => {
  plan.morph = 429;
  const res = await chat({ model: 'deepseek-v4.1-flash' }, { 'x-platinum-session': 'ses_1' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  const zen = hits[1]!;
  expect(zen.body.model).toBe('deepseek-v4.1-flash');
  expect(zen.body.reasoning).toBeUndefined();
  expect(zen.body.reasoning_effort).toBe('high');
  expect(zen.body.messages[0].reasoning_content).toBe('prior');
  // The tenant-supplied session is NOT forwarded verbatim: it is derived
  // server-side (HMAC, org-namespaced) so a tenant cannot name another org's
  // upstream prompt-cache key. The derived value is deterministic for this
  // (org, client session).
  const upstreamSessionHeader = zen.headers.get('x-opencode-session');
  expect(upstreamSessionHeader).not.toBe('ses_1');
  expect(upstreamSessionHeader).toBe(upstreamSession('org_test', 'ses_1'));
  expect(((await res.json()) as any).usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('the upstream session is per-(org, client session): stable within an org, disjoint across orgs', () => {
  // Same org + same client session → identical upstream key (prompt-cache
  // locality is preserved). Different org, SAME client session → a different
  // key, so a tenant setting another org's x-platinum-session cannot collide
  // with it on the shared upstream account.
  expect(upstreamSession('org_a', 'conv-1')).toBe(upstreamSession('org_a', 'conv-1'));
  expect(upstreamSession('org_a', 'conv-1')).not.toBe(upstreamSession('org_b', 'conv-1'));
  // Different client sessions within one org are also disjoint.
  expect(upstreamSession('org_a', 'conv-1')).not.toBe(upstreamSession('org_a', 'conv-2'));
  // It is opaque: it never echoes the caller-chosen session string.
  expect(upstreamSession('org_a', 'conv-1')).not.toContain('conv-1');
});

test('GLM tries Zen first, then Morph, then the cleared ZDR OpenRouter pool; OpenRouter cost is replaced by Platinum price', async () => {
  plan.zen = 503; plan.morph = 402;
  const res = await chat({ model: 'glm-5.3-flash' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['zen', 'morph', 'openrouter']);
  const or = hits[2]!;
  expect(or.body.model).toBe('z-ai/glm-5.3-flash');
  expect(or.body.provider.zdr).toBe(true);
  expect(or.body.provider.data_collection).toBe('deny');
  const today = new Date().toISOString().slice(0, 10);
  expect(or.body.provider.only).toEqual(today >= '2026-11-24'
    ? ['fireworks/us', 'together'] : ['fireworks/us']);
  expect(or.body.provider.max_price).toEqual({ prompt: 0.25, completion: 0.8 });
  const j = await res.json() as any;
  expect(j.usage.cost).toBeCloseTo((600 * 0.15 + 400 * 0.03 + 200 * 0.5) / 1e6, 12);
  expect(j.usage.is_byok).toBeUndefined();
});

test('every upstream failing returns the last status in the OpenAI error shape', async () => {
  plan.zen = 503; plan.morph = 429; plan.openrouter = 429;
  const res = await chat({ model: 'glm-5.3-flash' });
  expect(res.status).toBe(429);
  const j = await res.json() as any;
  expect(j.error.type).toBe('rate_limit_error');
  expect(j.error.message).toBe('The model is busy. Retry shortly.');
});

test('a 400 is about the request: it reaches the caller without trying another upstream', async () => {
  plan.morph = 400;
  const res = await chat({ model: 'deepseek-v4.1-flash' });
  expect(res.status).toBe(400);
  expect(hits.map((h) => h.upstream)).toEqual(['morph']);
});

test('an error as the first stream frame fails over; the relayed stream carries the public id and hides the usage chunk it did not ask for', async () => {
  plan.morph = 'frame429';
  const res = await chat({ model: 'deepseek-v4.1-flash', stream: true });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  expect(hits[1]!.body.stream_options).toEqual({ include_usage: true });
  const text = await res.text();
  const frames = text.split('\n\n').filter(Boolean);
  expect(frames).toHaveLength(2);
  const first = JSON.parse(frames[0]!.slice(6));
  expect(first).toMatchObject({ model: 'deepseek-v4.1-flash', choices: [{ delta: { content: 'hi' } }] });
  expect(first.id).toMatch(/^chatcmpl-/);
  expect(frames[1]).toBe('data: [DONE]');
});

test('a stream that asked for usage gets it, priced by Platinum', async () => {
  const res = await chat({ model: 'deepseek-v4.1-flash', stream: true, stream_options: { include_usage: true } });
  const usageFrame = (await res.text()).split('\n\n').find((f) => f.includes('"usage"'))!;
  const j = JSON.parse(usageFrame.slice('data: '.length));
  expect(j.model).toBe('deepseek-v4.1-flash');
  expect(j.usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('usage reaches the caller with only OpenAI keys and Platinum cost, streamed or not', async () => {
  const expected = (u: any) => {
    expect(Object.keys(u).sort()).toEqual(['completion_tokens', 'completion_tokens_details', 'cost', 'prompt_tokens',
      'prompt_tokens_details', 'total_tokens']);
    expect(u.prompt_tokens_details).toEqual({ cached_tokens: 400 });
    expect(u.completion_tokens_details).toEqual({ reasoning_tokens: 50 });
    expect(u.cost).toBeCloseTo(DEEPSEEK_COST, 12);
  };
  plan.morph = 429; // served by Zen, whose usage carries an `opencode` block
  const plain = await chat({ model: 'deepseek-v4.1-flash' });
  const plainText = await plain.text();
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  expect(plainText).not.toMatch(/opencode|upstream_/);
  expected(JSON.parse(plainText).usage);

  hits = [];
  const streamed = await chat({ model: 'deepseek-v4.1-flash', stream: true, stream_options: { include_usage: true } });
  const streamText = await streamed.text();
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  expect(streamText).not.toMatch(/opencode|upstream_/);
  const usageFrame = streamText.split('\n\n').find((f) => f.includes('"usage"'))!;
  expected(JSON.parse(usageFrame.slice('data: '.length)).usage);
});

test('/models lists the named models with limits and USD-per-1M prices', async () => {
  const res = await app.request('/v1/inference/models');
  const j = await res.json() as any;
  const ds = j.data.find((m: any) => m.id === 'deepseek-v4.1-flash');
  expect(ds).toMatchObject({ object: 'model', owned_by: 'platinum', context_length: 1_000_000, max_output_tokens: 65_536,
    pricing: { input: 0.3, cached_input: 0.006, output: 1.2 },
    modalities: { input: ['text', 'image'], output: ['text'] }, capabilities: { tools: true, reasoning: true },
    reasoning_efforts: ['none', 'low', 'high', 'max'], zdr: true, data_collection: 'deny' });
  // The public named models end the public list, DeepSeek first: Kortix up to v0.16.9 takes the first as its default.
  // An admin also sees the private ones (inference.private.test.ts).
  expect(j.data.filter((m: any) => !m.private).map((m: any) => m.id).slice(-3)).toEqual(['deepseek-v4.1-flash', 'ergo-1.0', 'glm-5.3-flash']);
  expect(j.data.map((m: any) => m.id)).toContain('glm-5.3-flash');
});

// ergo-1.0 at µ$/1M 1_500_000 in, 40_000 cached, 3_750_000 out.
const ERGO_COST = (600 * 1.5 + 400 * 0.04 + 200 * 3.75) / 1e6;

test('Amazon Ergo: Morph serves it as morph-ergo; the caller sees the public id and pays one price above Morph', async () => {
  const res = await chat({ model: 'ergo-1.0' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => [h.upstream, h.body.model])).toEqual([['morph', 'morph-ergo']]);
  const j = await res.json() as any;
  expect(j.model).toBe('ergo-1.0');
  expect(j.usage.cost).toBeCloseTo(ERGO_COST, 12);
});

test('a 424 from an upstream is its own dependency failing, not the request: the next upstream serves', async () => {
  plan.morph = 424;
  const res = await chat({ model: 'deepseek-v4.1-flash' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
});

// ── Ergo's second vendor (flags.inference_ergo_fallback) ────────────────────
const grantErgoFallback = () => __setConfigValueForTest(K.ORG_OVERRIDES, { org_test: { inferenceErgoFallback: true } });

test('Ergo fallback: off by default; the flag turns it on; a boolean org override wins either way', () => {
  expect(REGISTRY[K.INFERENCE_ERGO_FALLBACK]?.default).toBe(false);
  expect(inferenceErgoFallbackEnabled('org_a')).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { inferenceErgoFallback: true }, org_b: { inferenceErgoFallback: false } });
  expect(inferenceErgoFallbackEnabled('org_a')).toBe(true);
  expect(inferenceErgoFallbackEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.INFERENCE_ERGO_FALLBACK, true);
  expect(inferenceErgoFallbackEnabled('org_b')).toBe(false);
  expect(inferenceErgoFallbackEnabled('org_c')).toBe(true);
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('inferenceErgoFallback')).toBe(true);
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES]!, { org_a: { inferenceErgoFallback: 'yes' } })).toContain('inferenceErgoFallback must be a boolean');
});

test('Ergo without the grant stays on Morph alone: a 424 is a 503 that names no limit, after one attempt', async () => {
  plan.morph = 424;
  const res = await chat({ model: 'ergo-1.0' });
  expect(res.status).toBe(503);
  expect(((await res.json()) as any).error).toEqual({ message: 'The model is temporarily unavailable. Retry shortly.', type: 'upstream_error', code: 503 });
  expect(hits.map((h) => h.upstream)).toEqual(['morph']);
});

for (const stream of [false, true]) {
  const how = stream ? 'streamed' : 'not streamed';
  test(`Ergo with the grant, ${how}: Morph serves while it is healthy`, async () => {
    grantErgoFallback();
    const res = await chat({ model: 'ergo-1.0', stream });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"model":"ergo-1.0"');
    expect(hits.map((h) => [h.upstream, h.body.model])).toEqual([['morph', 'morph-ergo']]);
  });

  test(`Ergo with the grant, ${how}: Morph's 424 is served by Zen under the public id, at Platinum's price`, async () => {
    grantErgoFallback();
    plan.morph = 424;
    const res = await chat({ model: 'ergo-1.0', stream, max_tokens: 131_072, ...(stream ? { stream_options: { include_usage: true } } : {}) });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(hits.map((h) => [h.upstream, h.body.model])).toEqual([['morph', 'morph-ergo'], ['zen', 'amazon-ergo-1.0']]);
    // The caller's token budget reaches the fallback as it was asked, never cut.
    expect(hits[1]!.body.max_tokens).toBe(131_072);
    expect(text).not.toContain('amazon-ergo');
    const body = stream ? JSON.parse(text.split('\n\n').find((f) => f.includes('"usage"'))!.slice(6)) : JSON.parse(text);
    expect(body.model).toBe('ergo-1.0');
    expect(body.usage.cost).toBeCloseTo(ERGO_COST, 12);
    if (stream) expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  test(`Ergo with the grant, ${how}: both vendors failing is one explicit error after one attempt each`, async () => {
    grantErgoFallback();
    for (const [zen, status, type] of [[424, 503, 'upstream_error'], [429, 429, 'rate_limit_error']] as const) {
      hits = []; plan = { morph: 424, zen };
      const res = await chat({ model: 'ergo-1.0', stream });
      expect(res.status).toBe(status);
      expect(((await res.json()) as any).error).toMatchObject({ type, code: status });
      expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
    }
  });

  test(`Ergo with the grant, ${how}: a request over Zen's token limits is never sent there or cut; the error says which limit`, async () => {
    grantErgoFallback();
    plan.morph = 424;
    // The context limit is checked on the body's bytes, which no tokenizer can exceed: the largest prompt that fits, and one byte more.
    const sized = (bytes: number, unit = 'x') => {
      const body = (content: string) => ({ messages: [{ role: 'user', content }], reasoning: { effort: 'high' }, model: 'ergo-1.0', stream, max_tokens: 1_000 });
      const room = bytes - Buffer.byteLength(JSON.stringify(body('')));
      return body(unit.repeat(Math.floor(room / Buffer.byteLength(unit))) + 'x'.repeat(room % Buffer.byteLength(unit)));
    };
    const max = 1_048_576 - 1_000;
    for (const [body, limit] of [
      [{ max_tokens: 131_073 }, /at most 131072 output tokens and this request asks for 131073/],
      [{ max_completion_tokens: 131_073 }, /at most 131072 output tokens/],
      [sized(max + 1), /at most 1048576 prompt plus output tokens and this request can need up to 1048577/],
      // Token-dense text: at 4 characters a token its 349,000 characters would pass as 87,000 tokens.
      [sized(max + 1, '字'), /at most 1048576 prompt plus output tokens/],
      // No output limit asked for: the vendor's whole output is counted.
      [{ ...sized(max), max_tokens: undefined }, /can need up to 11\d{5}/],
    ] as const) {
      hits = [];
      const res = await chat(Object.assign({ model: 'ergo-1.0', stream }, body));
      expect(res.status).toBe(503);
      const { error } = await res.json() as any;
      expect(error).toMatchObject({ type: 'upstream_error', code: 503 });
      expect(error.message).toMatch(limit);
      expect(error.message).not.toMatch(VENDOR_TRACE);
      expect(hits.map((h) => h.upstream)).toEqual(['morph']);
    }
    for (const unit of ['x', '字']) {
      hits = []; __resetBreakersForTest();
      const body = sized(max, unit);
      expect((await chat(body)).status).toBe(200);
      expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
      expect(hits[1]!.body.messages[0].content).toBe(body.messages[0]!.content);
    }
    // The limits are the fallback's: a healthy Morph gets the same request untouched.
    hits = []; plan = {}; __resetBreakersForTest();
    expect((await chat({ model: 'ergo-1.0', stream, max_tokens: 131_073 })).status).toBe(200);
    expect(hits.map((h) => [h.upstream, h.body.max_tokens])).toEqual([['morph', 131_073]]);
  });
}

test('with a fallback that cannot take the request, Morph is the last upstream: a slow stream is not abandoned', async () => {
  grantErgoFallback();
  process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS = '200';
  try {
    plan.morph = 'hang';
    expect((await chat({ model: 'ergo-1.0', stream: true, max_tokens: 131_073 })).status).toBe(200);
    expect(hits.map((h) => h.upstream)).toEqual(['morph']);
    hits = [];
    expect((await chat({ model: 'ergo-1.0', stream: true })).status).toBe(200);
    expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  } finally {
    delete process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS;
  }
});

test('an agent-shaped Ergo request reaches Zen without the fields Bedrock, whose price Zen charges, refuses', async () => {
  grantErgoFallback();
  plan.morph = 424;
  expect((await chat({ model: 'ergo-1.0', top_k: 20, frequency_penalty: 0.1, parallel_tool_calls: false })).status).toBe(200);
  expect(hits[0]!.body).toMatchObject({ top_k: 20, frequency_penalty: 0.1 });
  for (const f of ['top_k', 'frequency_penalty', 'parallel_tool_calls', 'reasoning']) expect(hits[1]!.body[f]).toBeUndefined();
  expect(hits[1]!.body.reasoning_effort).toBe('high');
});

test('x-platinum-upstream sends an operator\'s request to that vendor alone, grant or not; an org\'s is ignored', async () => {
  const pin = { 'x-platinum-upstream': 'zen' };
  expect((await chat({ model: 'ergo-1.0' }, pin)).status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['zen']);
  hits = []; plan.zen = 503;
  expect((await chat({ model: 'ergo-1.0' }, pin)).status).toBe(503);
  expect(hits.map((h) => h.upstream)).toEqual(['zen']);
  // `inference: true` lets an org past the paid gate without a database.
  hits = []; plan = {};
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_plain: { inference: true } });
  const org = new Hono<{ Variables: { auth: any } }>()
    .use('*', async (c, next) => { c.set('auth', { orgId: 'org_plain', userId: 'u1', role: 'org' }); await next(); })
    .route('/v1/inference', inferenceRoute);
  const res = await org.request('/v1/inference/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...pin },
    body: JSON.stringify({ model: 'ergo-1.0', messages: [{ role: 'user', content: 'hi' }] }) });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph']);
});

test('Ergo is listed only while a vendor this org may reach has a key', async () => {
  const saved = process.env.PT_INFERENCE_MORPH_API_KEY;
  delete process.env.PT_INFERENCE_MORPH_API_KEY;
  const ids = async () => ((await (await app.request('/v1/inference/models')).json()) as any).data.map((m: any) => m.id);
  try {
    expect(await ids()).not.toContain('ergo-1.0');
    grantErgoFallback();
    expect(await ids()).toContain('ergo-1.0');
  } finally {
    process.env.PT_INFERENCE_MORPH_API_KEY = saved;
  }
});

test('a Bedrock step (wired, in no chain for now) gets only what Bedrock accepts, with the Bedrock API key', () => {
  process.env.PT_INFERENCE_BEDROCK_API_KEY = 'bedrock-key';
  try {
    const step = { upstream: 'bedrock', model: 'us.amazon.ergo-1.0', cost: { input: 1_100_000, cachedInput: 33_000, output: 3_300_000, cacheWrite: 1_375_000 } } as const;
    // Each of these answered 400 on Bedrock (2026-12-02): `none` effort, top_k, a nonzero penalty, parallel_tool_calls without tools.
    const req = upstreamRequest(step, {
      model: 'ergo-1.0', reasoning_effort: 'none', top_k: 20, frequency_penalty: 0.1, presence_penalty: 0.1, parallel_tool_calls: false, reasoning: { effort: 'high' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }], reasoning: 'prior' }],
    }, 's', '2026-12-03')!;
    expect(req.url).toBe('https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1/chat/completions');
    expect(req.headers.authorization).toBe('Bearer bedrock-key');
    expect(req.body.model).toBe('us.amazon.ergo-1.0');
    for (const field of ['reasoning', 'top_k', 'frequency_penalty', 'presence_penalty', 'parallel_tool_calls']) expect(req.body[field]).toBeUndefined();
    // toStrictChat moved reasoning.effort to reasoning_effort ('high'); the explicit 'none' wins first and is dropped.
    expect(req.body.reasoning_effort).toBeUndefined();
    expect(req.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }], reasoning_content: 'prior' }]);
    const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }];
    expect(upstreamRequest(step, { model: 'ergo-1.0', reasoning_effort: 'xhigh', tools, parallel_tool_calls: false, messages: [] }, 's', '2026-12-03')!.body)
      .toMatchObject({ reasoning_effort: 'xhigh', parallel_tool_calls: false });
  } finally {
    delete process.env.PT_INFERENCE_BEDROCK_API_KEY;
  }
});

test('a served stream whose upstream goes silent gets SSE keepalive comments, then the rest of the answer', async () => {
  process.env.PT_INFERENCE_STREAM_KEEPALIVE_MS = '50';
  try {
    plan.morph = 'pause';
    const res = await chat({ model: 'ergo-1.0', stream: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    const events = text.split('\n\n').filter(Boolean);
    expect(events.filter((e) => e === ': keepalive').length).toBeGreaterThanOrEqual(2);
    expect(events.at(-1)).toBe('data: [DONE]');
    // The usage-only frame is dropped: this caller did not ask for usage.
    expect(events.filter((e) => e.startsWith('data: {')).map((e) => JSON.parse(e.slice(6)).model)).toEqual(['ergo-1.0']);
  } finally {
    delete process.env.PT_INFERENCE_STREAM_KEEPALIVE_MS;
  }
});

test('Amazon Ergo is priced above what Morph charges, so every request earns margin', () => {
  const ergo = inferenceModel('ergo-1.0')!;
  for (const step of ergo.chain) {
    if (step.upstream === 'openrouter' || step.upstream === 'self') throw new Error(`unexpected step ${step.upstream}`);
    for (const k of ['input', 'cachedInput', 'output'] as const) expect(ergo.price[k]).toBeGreaterThan(step.cost[k]);
  }
});

test('an upstream that reports cache writes is costed at its cache-write price: what Bedrock reported for an 18,422-token prompt', () => {
  const bedrockUs = { input: 1_100_000, cachedInput: 33_000, output: 3_300_000, cacheWrite: 1_375_000 };
  const first = tokenCounts({ prompt_tokens: 18_422, completion_tokens: 75, prompt_tokens_details: { cache_write_tokens: 18_418, cached_tokens: 0 } })!;
  expect(first).toEqual({ input: 18_422, cachedInput: 0, output: 75, cacheWrite: 18_418 });
  expect(costMicros(first, bedrockUs)).toBeCloseTo(4 * 1.1 + 18_418 * 1.375 + 75 * 3.3, 6);
  const second = tokenCounts({ prompt_tokens: 18_422, completion_tokens: 47, prompt_tokens_details: { cache_write_tokens: 0, cached_tokens: 18_418 } })!;
  expect(second).toEqual({ input: 4, cachedInput: 18_418, output: 47 });
  expect(costMicros(second, bedrockUs)).toBeCloseTo(4 * 1.1 + 18_418 * 0.033 + 47 * 3.3, 6);
});

test('/models lists Amazon Ergo: 1M context, text only, thinking always on, $1.50 / $0.04 / $3.75', async () => {
  const j = await (await app.request('/v1/inference/models')).json() as any;
  expect(j.data.find((m: any) => m.id === 'ergo-1.0')).toMatchObject({ name: 'Amazon Ergo', owned_by: 'platinum',
    context_length: 1_000_000, max_output_tokens: 131_072, pricing: { input: 1.5, cached_input: 0.04, output: 3.75 },
    modalities: { input: ['text'], output: ['text'] }, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'], zdr: true, data_collection: 'deny' });
});

test('Kimi K3.1 Pro and its abliterated twin are no longer served: a request for one answers as for a model that does not exist', async () => {
  const j = await (await app.request('/v1/inference/models')).json() as any;
  expect(j.data.map((m: any) => m.id)).not.toContain('kimi-k3.1-pro');
  expect(j.data.map((m: any) => m.id)).not.toContain('kimi-k3.1-pro-abliterated');
  const res = await chat({ model: 'kimi-k3.1-pro' });
  expect(res.status).not.toBe(200);
  expect(hits).toEqual([]);
});

test('with no upstream key a named model answers 503 model_unavailable', async () => {
  const saved = ['MORPH', 'ZEN', 'OPENROUTER'].map((n) => [n, process.env[`PT_INFERENCE_${n}_API_KEY`]] as const);
  for (const [n] of saved) delete process.env[`PT_INFERENCE_${n}_API_KEY`];
  try {
    const res = await chat({ model: 'glm-5.3-flash' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe('model_unavailable');
    expect(hits).toEqual([]);
  } finally {
    for (const [n, v] of saved) process.env[`PT_INFERENCE_${n}_API_KEY`] = v;
  }
});

test('a model outside the registry still goes to the self-hosted box', async () => {
  const res = await chat({ model: 'glm53-exl3-4bpw' });
  expect(res.status).toBe(503);
  expect(((await res.json()) as any).code).toBe('not_configured');
  expect(hits).toEqual([]);
});

test('a streamed upstream that sends no headers in time is skipped; the last upstream has no such limit', async () => {
  process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS = '200';
  try {
    plan.morph = 'hang';
    const res = await chat({ model: 'deepseek-v4.1-flash', stream: true });
    expect(res.status).toBe(200);
    expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
    expect(await res.text()).toContain('"model":"deepseek-v4.1-flash"');
  } finally {
    delete process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS;
  }
});

test('/models answers at once when the GPU box never responds', async () => {
  const hung = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  process.env.PT_INFERENCE_UPSTREAM_URL = `http://127.0.0.1:${hung.port}`;
  try {
    const t0 = Date.now();
    const res = await app.request('/v1/inference/models');
    expect(res.status).toBe(200);
    // The box is asked in the background; the request never waits on it.
    expect(Date.now() - t0).toBeLessThan(500);
    expect(((await res.json()) as any).data.map((m: any) => m.id)).toContain('deepseek-v4.1-flash');
  } finally {
    delete process.env.PT_INFERENCE_UPSTREAM_URL;
    hung.stop(true);
  }
}, 10_000);

test('a stream whose events arrive split across many small chunks is relayed whole, to [DONE]', async () => {
  plan.morph = 'split';
  const res = await chat({ model: 'deepseek-v4.1-flash', stream: true, stream_options: { include_usage: true } });
  const frames = (await res.text()).split('\n\n').filter(Boolean);
  expect(frames.at(-1)).toBe('data: [DONE]');
  expect(frames).toHaveLength(3);
  expect(JSON.parse(frames[1]!.slice(6)).usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
}, 5_000);

// Org access (default on, per-org `inference: false`) and always-on charging
// are covered end to end in inference.ga.int.test.ts.

// Nothing a caller receives may name or fingerprint the upstream.
const VENDOR_TRACE = /openrouter|morph|zen|somehost|gen-|fp_|native_finish_reason|"provider"/i;
// Our own response id (inference.ts: `chatcmpl-${ulid().toLowerCase()}`) is 26
// random Crockford base32 characters, which can spell "zen" (all three letters
// are in the alphabet): CI 2026-10-28 failed on chatcmpl-01m61q00eabzen360ega3khvha.
// Mask exactly that shape before the check; an upstream id in any other shape
// (gen-…, a provider's own chatcmpl-…) still fails it.
const OUR_ID = /chatcmpl-[0-9a-hjkmnp-tv-z]{26}(?![0-9A-Za-z])/g;
const callerVisible = (text: string) => text.replace(OUR_ID, 'chatcmpl-OURS');

test('no upstream identity reaches the caller: ids, fingerprints, provider fields, comments, error metadata', async () => {
  for (const [route, setup] of [['zen', {}], ['morph', { zen: 429 }], ['openrouter', { zen: 503, morph: 402 }]] as const) {
    for (const stream of [false, true]) {
      plan = { ...setup } as any;
      __resetBreakersForTest(); // this test is about identity, not the breaker
      const res = await chat({ model: 'glm-5.3-flash', stream, stream_options: stream ? { include_usage: true } : undefined });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(callerVisible(text)).not.toMatch(VENDOR_TRACE);
      expect(text).toContain('chatcmpl-');
      if (stream && route === 'openrouter') expect(text).toContain(': keepalive');
    }
  }
  plan = { zen: 503, morph: 402, openrouter: 403 };
  __resetBreakersForTest();
  const failed = await chat({ model: 'glm-5.3-flash' });
  expect(failed.status).toBe(503);
  expect(callerVisible(await failed.text())).not.toMatch(VENDOR_TRACE);
  plan = { zen: 400 };
  __resetBreakersForTest();
  const bad = await chat({ model: 'glm-5.3-flash' });
  expect(bad.status).toBe(400);
  const badText = await bad.text();
  expect(callerVisible(badText)).not.toMatch(VENDOR_TRACE);
  expect(JSON.parse(badText).error.message).toBe('the provider says 400');
});

test('the vendor-trace check masks only our own id shape', () => {
  expect(callerVisible('{"id":"chatcmpl-01m61q00eabzen360ega3khvha"}')).not.toMatch(VENDOR_TRACE);
  expect(callerVisible('{"id":"gen-1761234567-abc"}')).toMatch(VENDOR_TRACE);
  expect(callerVisible('{"id":"chatcmpl-zen-upstream-id"}')).toMatch(VENDOR_TRACE);
  expect(callerVisible('{"id":"chatcmpl-01m61q00eabzen360ega3khvhaX"}')).toMatch(VENDOR_TRACE);
});

test('a messages array with a null entry or a null content part is a 400 before any upstream, and is recorded uncharged', async () => {
  const bad: unknown[] = [
    [null],
    [{ role: 'user', content: 'hi' }, null],
    ['text'],
    'nope',
    [{ role: 'user', content: [{ type: 'text', text: 'a' }, null] }],
  ];
  for (const messages of bad) {
    const res = await chat({ model: 'glm-5.3-flash', messages });
    expect(res.status).toBe(400);
    const j = await res.json() as any;
    expect(j.error.type).toBe('invalid_request_error');
    expect(j.error.code).toBe('invalid_messages');
  }
  expect(hits.length).toBe(0);
  const ok = await chat({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }] });
  expect(ok.status).toBe(200);
  expect(hits.length).toBe(1);
});

test('DeepSeek V4.1 Flash routes the 1214 checkpoint to Morph and OpenRouter; Zen keeps its default id', () => {
  const chain = inferenceModel('deepseek-v4.1-flash')!.chain;
  const ids = chain.map((s) => [s.upstream, 'model' in s ? s.model : undefined]);
  expect(ids).toEqual([
    ['morph', 'morph-dsv41flash-1214'],
    // Zen listed deepseek-v4.1-flash-1214 but answered "Model is unavailable" on 2026-12-15.
    ['zen', undefined],
    ['openrouter', 'deepseek/deepseek-v4.1-flash-1214'],
  ]);
});
