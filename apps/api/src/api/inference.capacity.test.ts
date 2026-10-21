// Capacity-first routing: our own GPUs (PT_INFERENCE_SELF_UPSTREAMS) take
// requests while they have a free slot; the overflow starts at the vendor
// chain; every request keeps the vendors as fallback. Driven over HTTP against
// fake boxes and a fake Morph. No database (admin caller, config unloaded).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';
import { __resetBreakersForTest } from '../inferenceBreaker';
import { __resetCapacityForTest, capacitySnapshot, INFERENCE_MODELS, routeOrder } from '../inferenceModels';

type Hit = { server: string; model: string };
let hits: Hit[] = [];
let gate: Promise<void> = Promise.resolve();
let failSelf = 0;
const servers: Record<string, ReturnType<typeof Bun.serve>> = {};
const usage = { prompt_tokens: 10, completion_tokens: 5 };

function fake(name: string) {
  servers[name] = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    hits.push({ server: name, model: body.model });
    if (name.startsWith('gpu') && failSelf) return Response.json({ error: { message: 'gpu down', code: failSelf } }, { status: failSelf });
    if (!body.stream) return Response.json({ id: 'x', model: body.model, choices: [{ message: { content: 'hi' } }], usage });
    const held = gate;
    return new Response(new ReadableStream({ async start(c) {
      const enc = new TextEncoder();
      c.enqueue(enc.encode(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'hi' } }] })}\n\n`));
      await held;
      c.enqueue(enc.encode(`data: ${JSON.stringify({ model: body.model, choices: [], usage })}\n\ndata: [DONE]\n\n`));
      c.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  } });
}

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_test', userId: 'u1', role: 'admin' }); await next(); })
  .route('/v1/inference', inferenceRoute);

const chat = (session: string, stream = false) => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-platinum-session': session },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream, messages: [{ role: 'user', content: 'hi' }] }),
});

const selfConfig = (boxes: Array<{ name: string; capacity: number }>) => JSON.stringify(boxes.map((b) => ({
  name: b.name, url: `http://127.0.0.1:${servers[b.name]!.port}/v1`, key: 'k', capacity: b.capacity,
  models: { 'deepseek-v4.1-flash': 'ds-local' }, cost: { 'deepseek-v4.1-flash': { input: 0.02, output: 0.08 } },
})));

beforeAll(() => {
  for (const n of ['gpu-a', 'gpu-b', 'morph']) fake(n);
  process.env.PT_INFERENCE_MORPH_URL = `http://127.0.0.1:${servers.morph!.port}`;
  process.env.PT_INFERENCE_MORPH_API_KEY = 'morph-key';
});
afterAll(() => {
  for (const s of Object.values(servers)) s.stop(true);
  for (const k of ['PT_INFERENCE_MORPH_URL', 'PT_INFERENCE_MORPH_API_KEY', 'PT_INFERENCE_SELF_UPSTREAMS']) delete process.env[k];
});
beforeEach(() => {
  __resetBreakersForTest();
  hits = []; failSelf = 0; gate = Promise.resolve();
  delete process.env.PT_INFERENCE_SELF_UPSTREAMS;
  __resetCapacityForTest();
});

test('with no own GPU configured the route is exactly the vendor chain', async () => {
  const model = INFERENCE_MODELS.find((m) => m.id === 'deepseek-v4.1-flash')!;
  expect(routeOrder(model, 's1')).toEqual([...model.chain]);
  expect((await chat('s1')).status).toBe(200);
  expect(hits.map((h) => h.server)).toEqual(['morph']);
});

test('our GPU is filled first, up to its capacity; the overflow starts at the vendor chain', async () => {
  process.env.PT_INFERENCE_SELF_UPSTREAMS = selfConfig([{ name: 'gpu-a', capacity: 2 }]);
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  // Two streams hold both GPU slots open.
  const held = [await chat('s1', true), await chat('s2', true)];
  expect(hits.map((h) => [h.server, h.model])).toEqual([['gpu-a', 'ds-local'], ['gpu-a', 'ds-local']]);
  expect(capacitySnapshot().find((l) => l.upstream === 'self:gpu-a')).toMatchObject({ inFlight: 2, peak: 2, capacity: 2 });
  // The third request spills to Morph.
  expect((await chat('s3')).status).toBe(200);
  expect(hits.at(-1)?.server).toBe('morph');
  // The GPU frees up when the streams end; the next request goes back to it.
  open();
  await Promise.all(held.map((r) => r.text()));
  expect(capacitySnapshot().find((l) => l.upstream === 'self:gpu-a')?.inFlight).toBe(0);
  expect((await chat('s4')).status).toBe(200);
  expect(hits.at(-1)?.server).toBe('gpu-a');
});

test('a failing GPU falls back to the vendor chain and frees its slot', async () => {
  process.env.PT_INFERENCE_SELF_UPSTREAMS = selfConfig([{ name: 'gpu-a', capacity: 4 }]);
  failSelf = 503;
  const res = await chat('s1');
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.server)).toEqual(['gpu-a', 'morph']);
  expect(capacitySnapshot().find((l) => l.upstream === 'self:gpu-a')?.inFlight).toBe(0);
  // The caller never learns which upstream served it.
  expect(await res.text()).not.toMatch(/gpu|self|morph/i);
});

test('a conversation keeps landing on the same GPU; conversations spread across GPUs', async () => {
  process.env.PT_INFERENCE_SELF_UPSTREAMS = selfConfig([{ name: 'gpu-a', capacity: 100 }, { name: 'gpu-b', capacity: 100 }]);
  for (let i = 0; i < 3; i++) await chat('conversation-1');
  const first = hits.map((h) => h.server);
  expect(new Set(first).size).toBe(1);
  hits = [];
  for (let i = 0; i < 40; i++) await chat(`conversation-${i}`);
  const counts = hits.reduce((m, h) => ({ ...m, [h.server]: (m[h.server] ?? 0) + 1 }), {} as Record<string, number>);
  expect(counts['gpu-a']).toBeGreaterThan(5);
  expect(counts['gpu-b']).toBeGreaterThan(5);
  expect(counts.morph).toBeUndefined();
});

test('a full preferred GPU sends the conversation to the other GPU before any vendor', async () => {
  process.env.PT_INFERENCE_SELF_UPSTREAMS = selfConfig([{ name: 'gpu-a', capacity: 1 }, { name: 'gpu-b', capacity: 1 }]);
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  const a = await chat('x', true);
  const b = await chat('x', true);
  expect(new Set(hits.map((h) => h.server))).toEqual(new Set(['gpu-a', 'gpu-b']));
  await chat('x');
  expect(hits.at(-1)?.server).toBe('morph');
  open();
  await Promise.all([a.text(), b.text()]);
});

test('a malformed PT_INFERENCE_SELF_UPSTREAMS serves nothing from our GPUs, never breaks the route', async () => {
  process.env.PT_INFERENCE_SELF_UPSTREAMS = '{not json';
  expect((await chat('s1')).status).toBe(200);
  expect(hits.map((h) => h.server)).toEqual(['morph']);
});
