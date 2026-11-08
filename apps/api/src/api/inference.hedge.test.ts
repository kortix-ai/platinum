// Hedged failover (PT_INFERENCE_HEDGE_MS) on streamed named-model requests,
// driven over HTTP against fake Morph and Zen upstreams with real short delays.
// No database: the caller is an admin and config is never loaded, so the meter
// records nothing (meterRouted still logs its `[inference] served` line). The
// request record (trail, phases) is captured by mocking its writer.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/inference.hedge.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import type { InferenceRequestRecord } from '../inferenceRequests';

const records: InferenceRequestRecord[] = [];
// Copied before the mock replaces the module: errorClassOf stays the real one.
const real = { ...(await import('../inferenceRequests')) };
mock.module('../inferenceRequests', () => ({
  ...real,
  recordInferenceRequest: (r: InferenceRequestRecord) => { records.push(structuredClone(r)); },
}));
const { inferenceRoute } = await import('./inference');
const { __resetBreakersForTest, breakerRecord, breakerSnapshot, breakerState } = await import('../inferenceBreaker');
const { __resetCapacityForTest, capacitySnapshot } = await import('../inferenceModels');

const M = 'deepseek-v4.1-flash';
const HEDGE = 250;

// Per upstream: `after` ms before the response headers, then `status` (an
// error) or a stream whose first `data:` frame comes `firstFrameAfter` ms
// after an immediate SSE comment.
type Plan = { after?: number; status?: number; firstFrameAfter?: number };
let plan: Record<string, Plan> = {};
let hits: string[] = [];
// Upstream requests whose connection closed before the stream finished.
const aborted = new Set<string>();
// Bumped per test: a late event from an earlier test's request is ignored.
let gen = 0;
const servers: ReturnType<typeof Bun.serve>[] = [];
const usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 };

function fake(name: string) {
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response('ok');
    const body = await req.json() as any;
    const g = gen;
    const lost = () => { if (g === gen) aborted.add(name); };
    hits.push(name);
    req.signal.addEventListener('abort', lost, { once: true });
    const p = plan[name] ?? {};
    if (p.after) await Bun.sleep(p.after);
    if (p.status) return Response.json({ error: { message: `${name} says ${p.status}`, code: p.status } }, { status: p.status });
    if (!body.stream) {
      return Response.json({ id: `gen-${name}`, model: body.model, choices: [{ message: { content: `answer-${name}` } }], usage });
    }
    const enc = new TextEncoder();
    const frames = [
      `data: ${JSON.stringify({ id: `gen-${name}`, model: body.model, choices: [{ delta: { content: `answer-${name}` } }] })}\n\n`,
      `data: ${JSON.stringify({ id: `gen-${name}`, model: body.model, choices: [], usage })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    return new Response(new ReadableStream({
      async start(c) {
        // A comment first, so the headers and a first chunk go out at once.
        c.enqueue(enc.encode(': keepalive\n\n'));
        if (p.firstFrameAfter) await Bun.sleep(p.firstFrameAfter);
        try { c.enqueue(enc.encode(frames)); c.close(); } catch { lost(); }
      },
      cancel: lost,
    }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  servers.push(server);
  process.env[`PT_INFERENCE_${name.toUpperCase()}_URL`] = `http://127.0.0.1:${server.port}`;
  process.env[`PT_INFERENCE_${name.toUpperCase()}_API_KEY`] = `${name}-key`;
}

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_hedge', userId: 'u1', role: 'admin' }); await next(); })
  .route('/v1/inference', inferenceRoute);
const chat = (o: { stream?: boolean; signal?: AbortSignal } = {}) => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' }, signal: o.signal,
  body: JSON.stringify({ model: M, stream: o.stream ?? true, messages: [{ role: 'user', content: 'hi' }] }),
});

const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(10);
  return cond();
};
const outcomes = (r: InferenceRequestRecord) => r.trail.map(({ upstream, outcome, status, hedge }) => ({ upstream, outcome, status, hedge }));
// What the record writer stores as error_class (inferenceRequests.ts).
const errorClass = (r: InferenceRequestRecord) => r.errorClass ?? real.errorClassOf(r.trail, r.status);
const inFlight = (u: string) => capacitySnapshot().find((l) => l.upstream === u)?.inFlight ?? 0;
const breaker = (u: string) => breakerSnapshot().breakers.find((b) => b.upstream === u);

let logs: string[] = [];
let logSpy: { mockRestore(): void } | null = null;
const hedgeLines = () => logs.filter((l) => l.includes(' hedge: '));
const servedLines = () => logs.filter((l) => l.startsWith('[inference] served '));

// Everything this file sets, restored afterwards. OpenRouter and own GPUs are
// unset: the DeepSeek chain is exactly Morph → Zen whatever the date.
const ENV = ['PT_INFERENCE_HEDGE_MS', 'PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS', 'PT_INFERENCE_SELF_UPSTREAMS',
  ...['MORPH', 'ZEN', 'OPENROUTER'].flatMap((n) => [`PT_INFERENCE_${n}_URL`, `PT_INFERENCE_${n}_API_KEY`])];
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  fake('morph'); fake('zen');
  // Warm the client's connections, so the first test's timing is like the rest.
  await Promise.all(servers.map((s) => fetch(`http://127.0.0.1:${s.port}/`).then((r) => r.text())));
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
beforeEach(() => {
  gen += 1;
  hits = []; plan = {}; records.length = 0; aborted.clear(); logs = [];
  __resetBreakersForTest();
  __resetCapacityForTest();
  process.env.PT_INFERENCE_HEDGE_MS = String(HEDGE);
  logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => { logSpy?.mockRestore(); logSpy = null; });

test('hedge off (unset or 0): a slow first step is waited for, exactly the sequential chain', async () => {
  for (const value of [undefined, '0']) {
    if (value === undefined) delete process.env.PT_INFERENCE_HEDGE_MS;
    else process.env.PT_INFERENCE_HEDGE_MS = value;
    hits = []; records.length = 0; logs = [];
    plan.morph = { firstFrameAfter: 2 * HEDGE };
    const res = await chat();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('answer-morph');
    expect(hits).toEqual(['morph']);
    expect(hedgeLines()).toEqual([]);
    expect(records).toHaveLength(1);
    expect(outcomes(records[0]!)).toEqual([{ upstream: 'morph', outcome: 'served', status: undefined, hedge: undefined }]);
    expect(records[0]!.trail[0]).not.toHaveProperty('hedge');
    expect(records[0]!.phases?.hedged).toBeUndefined();
  }
});

test('a first step with no first frame by the deadline gets the next step beside it: the hedge wins, the loser is aborted and not billed', async () => {
  plan.morph = { firstFrameAfter: 3 * HEDGE };
  const res = await chat();
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(hits).toEqual(['morph', 'zen']);
  expect(text).toContain('answer-zen');
  expect(text).not.toContain('answer-morph');
  expect(text).toContain(`"model":"${M}"`);

  const lines = hedgeLines();
  expect(lines).toHaveLength(1);
  const m = /^\[inference\] deepseek-v4\.1-flash hedge: started zen after (\d+) ms \(no first frame from morph\)$/.exec(lines[0]!);
  expect(m).not.toBeNull();
  expect(Number(m![1])).toBeGreaterThanOrEqual(HEDGE - 10);

  // Only the winner is metered and recorded as the server.
  expect(servedLines()).toHaveLength(1);
  expect(servedLines()[0]).toContain('upstream=zen');
  expect(records).toHaveLength(1);
  const r = records[0]!;
  expect(r).toMatchObject({ status: 'served', httpStatus: 200, upstream: 'zen', inputTokens: 1000, outputTokens: 200, estimated: false });
  expect(outcomes(r)).toEqual([
    { upstream: 'morph', outcome: 'hedge_lost', status: undefined, hedge: undefined },
    { upstream: 'zen', outcome: 'served', status: undefined, hedge: true },
  ]);
  expect(r.phases?.hedged).toBe(true);
  expect(typeof r.phases?.upstreamHeaders).toBe('number');
  expect(Number(r.phases?.ttft)).toBeGreaterThanOrEqual(HEDGE - 10);

  // A hedge loser is not a fault: its breaker saw no outcome; the winner's saw a success.
  expect(breaker('morph')).toMatchObject({ state: 'closed', window_requests: 0, consecutive_failures: 0 });
  expect(breaker('zen')).toMatchObject({ state: 'closed', window_requests: 1, window_failures: 0 });
  // The loser's slot is free and its upstream connection was closed.
  expect(inFlight('morph')).toBe(0);
  expect(inFlight('zen')).toBe(0);
  expect(await until(() => aborted.has('morph'))).toBe(true);
});

test('a first step that answers before the deadline starts no hedge: the next step is never called', async () => {
  const res = await chat();
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('answer-morph');
  await Bun.sleep(2 * HEDGE);
  expect(hits).toEqual(['morph']);
  expect(hedgeLines()).toEqual([]);
  expect(records).toHaveLength(1);
  expect(outcomes(records[0]!)).toEqual([{ upstream: 'morph', outcome: 'served', status: undefined, hedge: undefined }]);
  expect(records[0]!.phases?.hedged).toBeUndefined();
});

test('a hedge that fails (500) leaves the first step running: it answers later and wins', async () => {
  plan.morph = { firstFrameAfter: 3 * HEDGE };
  plan.zen = { status: 500 };
  const res = await chat();
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('answer-morph');
  expect(hits).toEqual(['morph', 'zen']);
  expect(hedgeLines()).toHaveLength(1);
  expect(servedLines()).toHaveLength(1);
  expect(servedLines()[0]).toContain('upstream=morph');
  const r = records[0]!;
  expect(records).toHaveLength(1);
  expect(r).toMatchObject({ status: 'served', upstream: 'morph' });
  expect(outcomes(r)).toEqual([
    { upstream: 'zen', outcome: 'status', status: 500, hedge: true },
    { upstream: 'morph', outcome: 'served', status: undefined, hedge: undefined },
  ]);
  // The hedge's failure is a real failure; the first step's answer a success.
  expect(breaker('zen')).toMatchObject({ window_failures: 1, last_failure: 'status 500' });
  expect(breaker('morph')).toMatchObject({ window_requests: 1, window_failures: 0 });
  expect(inFlight('morph')).toBe(0);
  expect(inFlight('zen')).toBe(0);
});

test('every step failing gives the caller the same error as the sequential chain, whatever order they failed in', async () => {
  // Morph fails after the hedge started; Zen (the hedge) fails first.
  plan.morph = { after: 2 * HEDGE, status: 503 };
  plan.zen = { status: 429 };
  const run = async () => {
    hits = []; records.length = 0;
    __resetBreakersForTest();
    const res = await chat();
    return { status: res.status, body: await res.json() as any, record: records.at(-1)!, hits: [...hits] };
  };
  delete process.env.PT_INFERENCE_HEDGE_MS;
  const off = await run();
  process.env.PT_INFERENCE_HEDGE_MS = String(HEDGE);
  const on = await run();

  expect(off.status).toBe(429);
  expect(off.body).toEqual({ error: { message: 'The model is busy. Retry shortly.', type: 'rate_limit_error', code: 429 } });
  expect(on.status).toBe(off.status);
  expect(on.body).toEqual(off.body);
  expect(off.hits).toEqual(['morph', 'zen']);
  expect(on.hits).toEqual(['morph', 'zen']);
  for (const r of [off.record, on.record]) expect(r).toMatchObject({ status: 'failed', httpStatus: 429, upstream: null });
  expect(errorClass(on.record)).toBe(errorClass(off.record));
  expect(errorClass(on.record)).toBe('rate_limited');
  expect(outcomes(on.record)).toEqual([
    { upstream: 'zen', outcome: 'status', status: 429, hedge: true },
    { upstream: 'morph', outcome: 'status', status: 503, hedge: undefined },
  ]);
  expect(on.record.phases?.hedged).toBe(true);
  expect(off.record.phases?.hedged).toBeUndefined();
});

test('a client abort during a hedge aborts both attempts and answers 499, as without a hedge', async () => {
  plan.morph = { after: 2_000 };
  plan.zen = { after: 2_000 };
  const ctl = new AbortController();
  const t0 = Date.now();
  const pending = chat({ signal: ctl.signal });
  expect(await until(() => hits.length === 2, 1_500)).toBe(true);
  expect(hits).toEqual(['morph', 'zen']);
  ctl.abort();
  const res = await pending;
  expect(res.status).toBe(499);
  expect(await res.json()).toEqual({ error: { message: 'client closed request', code: 499 } });
  // Both fetches were aborted, not waited out: neither upstream sends headers before 2 s.
  expect(Date.now() - t0).toBeLessThan(1_500);
  expect(records).toHaveLength(1);
  const r = records[0]!;
  expect(r).toMatchObject({ status: 'aborted', httpStatus: 499, upstream: null });
  expect(errorClass(r)).toBe('client_abort');
  expect(r.trail.map((a) => `${a.upstream}:${a.outcome}`).sort()).toEqual(['morph:unreachable', 'zen:unreachable']);
  expect(r.trail.find((a) => a.upstream === 'zen')?.hedge).toBe(true);
  expect(r.phases?.hedged).toBe(true);
  expect(inFlight('morph')).toBe(0);
  expect(inFlight('zen')).toBe(0);
  // The client leaving says nothing about either upstream.
  expect(breaker('morph')?.window_requests).toBe(0);
  expect(breaker('zen')?.window_requests).toBe(0);
  expect(servedLines()).toEqual([]);
});

test('a hedge respects the breakers: an open next step is skipped, as the sequential loop skips it', async () => {
  for (let i = 0; i < 5; i++) breakerRecord('zen', M, false, 'test');
  expect(breakerState('zen', M)).toBe('open');
  plan.morph = { firstFrameAfter: 2 * HEDGE };
  const res = await chat();
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('answer-morph');
  expect(hits).toEqual(['morph']);
  expect(hedgeLines()).toEqual([]);
  expect(outcomes(records[0]!)).toEqual([
    { upstream: 'zen', outcome: 'skipped_open', status: undefined, hedge: undefined },
    { upstream: 'morph', outcome: 'served', status: undefined, hedge: undefined },
  ]);
});

test('a non-streamed request never hedges', async () => {
  plan.morph = { after: 2 * HEDGE };
  const res = await chat({ stream: false });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).choices[0].message.content).toBe('answer-morph');
  expect(hits).toEqual(['morph']);
  expect(hedgeLines()).toEqual([]);
});
