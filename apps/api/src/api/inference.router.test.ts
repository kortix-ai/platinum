// Named-model routing through /v1/inference, driven over HTTP against fake
// Morph, Zen and OpenRouter upstreams. No database: the caller is an admin
// (no spend gate) and config is never loaded, so the meter records nothing.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';

type Hit = { upstream: string; headers: Headers; body: any };
let hits: Hit[] = [];
// Per upstream: what to answer next. 'ok' serves; a number answers that status;
// 'frame429' answers 200 with an error as the first SSE data frame.
let plan: Record<string, 'ok' | number | 'frame429' | 'hang' | 'split'> = {};
const servers: ReturnType<typeof Bun.serve>[] = [];
const usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 400 } };

function fakeUpstream(name: string) {
  const server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    hits.push({ upstream: name, headers: req.headers, body });
    const mode = plan[name] ?? 'ok';
    if (mode === 'hang') { await Bun.sleep(1_000); return new Response('late', { headers: { 'content-type': 'text/event-stream' } }); }
    if (typeof mode === 'number') return Response.json({ error: { message: `${name} says ${mode}`, code: mode } }, { status: mode });
    if (mode === 'frame429') {
      return new Response(`: keepalive\n\ndata: ${JSON.stringify({ error: { message: 'busy', code: 429 } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    }
    const upstreamUsage = name === 'openrouter' ? { ...usage, cost: 0.123, is_byok: false } : usage;
    if (!body.stream) {
      return Response.json({ id: 'x', model: body.model, provider: 'SomeHost', choices: [{ message: { content: 'hi' } }], usage: upstreamUsage });
    }
    const frames = [
      `data: ${JSON.stringify({ model: body.model, provider: 'SomeHost', choices: [{ delta: { content: 'hi' } }] })}\n\n`,
      `data: ${JSON.stringify({ model: body.model, choices: [], usage: upstreamUsage })}\n\n`,
      'data: [DONE]\n\n',
    ];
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
beforeEach(() => { hits = []; plan = {}; });

// deepseek-v4.1-flash at µ$/1M 150_000 in, 3_000 cached, 600_000 out:
// 600 uncached + 400 cached + 200 out = (600*0.15 + 400*0.003 + 200*0.6) / 1e6 USD.
const DEEPSEEK_COST = (600 * 0.15 + 400 * 0.003 + 200 * 0.6) / 1e6;

test('the first upstream (Morph) serves under its own model id; the caller sees the public id and Platinum price', async () => {
  const res = await chat({ model: 'deepseek-v4.1-flash' });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits.map((h) => h.upstream)).toEqual(['morph']);
  expect(hits[0]!.body.model).toBe('morph-dsv41flash-1017');
  expect(hits[0]!.headers.get('authorization')).toBe('Bearer morph-key');
  expect(j.model).toBe('deepseek-v4.1-flash');
  expect(j.provider).toBeUndefined();
  expect(j.usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('Morph 429 fails over to Zen with a strict OpenAI body and the caller session', async () => {
  plan.morph = 429;
  const res = await chat({ model: 'deepseek-v4.1-flash' }, { 'x-platinum-session': 'ses_1' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen']);
  const zen = hits[1]!;
  expect(zen.body.model).toBe('deepseek-v4.1-flash');
  expect(zen.body.reasoning).toBeUndefined();
  expect(zen.body.reasoning_effort).toBe('high');
  expect(zen.body.messages[0].reasoning_content).toBe('prior');
  expect(zen.headers.get('x-opencode-session')).toBe('ses_1');
  expect(((await res.json()) as any).usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('GLM reaches OpenRouter last, confined to the cleared ZDR pool; OpenRouter cost is replaced by Platinum price', async () => {
  plan.morph = 503; plan.zen = 402;
  const res = await chat({ model: 'glm-5.3-flash' });
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.upstream)).toEqual(['morph', 'zen', 'openrouter']);
  const or = hits[2]!;
  expect(or.body.model).toBe('z-ai/glm-5.3-flash');
  expect(or.body.provider.zdr).toBe(true);
  expect(or.body.provider.data_collection).toBe('deny');
  const today = new Date().toISOString().slice(0, 10);
  expect(or.body.provider.only).toEqual(today >= '2026-11-24'
    ? ['fireworks', 'deepinfra/fp4', 'together', 'parasail/fp4', 'modal/nvfp4'] : ['fireworks']);
  const j = await res.json() as any;
  expect(j.usage.cost).toBeCloseTo((600 * 0.1 + 400 * 0.02 + 200 * 0.35) / 1e6, 12);
  expect(j.usage.is_byok).toBeUndefined();
});

test('every upstream failing returns the last status in the OpenAI error shape', async () => {
  plan.morph = 503; plan.zen = 429; plan.openrouter = 429;
  const res = await chat({ model: 'glm-5.3-flash' });
  expect(res.status).toBe(429);
  const j = await res.json() as any;
  expect(j.error.type).toBe('rate_limit_error');
  expect(j.error.message).toBe('openrouter says 429');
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
  expect(frames).toEqual([
    `data: ${JSON.stringify({ model: 'deepseek-v4.1-flash', choices: [{ delta: { content: 'hi' } }] })}`,
    'data: [DONE]',
  ]);
});

test('a stream that asked for usage gets it, priced by Platinum', async () => {
  const res = await chat({ model: 'deepseek-v4.1-flash', stream: true, stream_options: { include_usage: true } });
  const usageFrame = (await res.text()).split('\n\n').find((f) => f.includes('"usage"'))!;
  const j = JSON.parse(usageFrame.slice('data: '.length));
  expect(j.model).toBe('deepseek-v4.1-flash');
  expect(j.usage.cost).toBeCloseTo(DEEPSEEK_COST, 12);
});

test('/models lists the named models with limits and USD-per-1M prices', async () => {
  const res = await app.request('/v1/inference/models');
  const j = await res.json() as any;
  const ds = j.data.find((m: any) => m.id === 'deepseek-v4.1-flash');
  expect(ds).toMatchObject({ object: 'model', owned_by: 'platinum', context_length: 1_000_000, max_output_tokens: 65_536,
    pricing: { input: 0.15, cached_input: 0.003, output: 0.6 },
    modalities: { input: ['text', 'image'], output: ['text'] }, capabilities: { tools: true, reasoning: true },
    reasoning_efforts: ['none', 'low', 'high', 'max'], zdr: true, data_collection: 'deny' });
  expect(j.data.map((m: any) => m.id).slice(-2)).toEqual(['deepseek-v4.1-flash', 'glm-5.3-flash']);
  expect(j.data.map((m: any) => m.id)).toContain('glm-5.3-flash');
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

test('/models answers within the box timeout when the GPU box never responds', async () => {
  const hung = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  process.env.PT_INFERENCE_UPSTREAM_URL = `http://127.0.0.1:${hung.port}`;
  try {
    const t0 = Date.now();
    const res = await app.request('/v1/inference/models');
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(5_000);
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

test('an org without the inference override cannot reach the named models (no free vendor inference)', async () => {
  const member = new Hono<{ Variables: { auth: any } }>()
    .use('*', async (c, next) => { c.set('auth', { orgId: 'org_other', userId: 'u2', role: 'org' }); await next(); })
    .route('/v1/inference', inferenceRoute);
  const res = await member.request('/v1/inference/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  expect(res.status).toBe(403);
  expect(((await res.json()) as any).error.code).toBe('inference_not_enabled');
  expect(hits).toEqual([]);
  const models = await (await member.request('/v1/inference/models')).json() as any;
  expect(models.data.map((m: any) => m.id)).not.toContain('deepseek-v4.1-flash');
});
