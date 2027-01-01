// Circuit breakers on named-model inference, driven over HTTP against fake
// upstreams (no database: the caller is an admin, nothing is metered).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';
import { __resetBreakersForTest, breakerAllows, breakerRecord, breakerSnapshot, breakerState } from '../inferenceBreaker';

let hits: string[] = [];
let plan: Record<string, number | 'ok' | 'slow'> = {};
const servers: ReturnType<typeof Bun.serve>[] = [];
const usage = { prompt_tokens: 10, completion_tokens: 2 };

function fake(name: string) {
  const server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    hits.push(name);
    const mode = plan[name] ?? 'ok';
    if (typeof mode === 'number') return Response.json({ error: { message: `${name} ${mode}`, code: mode } }, { status: mode });
    if (mode === 'slow') await Bun.sleep(300);
    return Response.json({ id: 'u', model: body.model, choices: [{ message: { content: 'hi' } }], usage });
  } });
  servers.push(server);
  process.env[`PT_INFERENCE_${name.toUpperCase()}_URL`] = `http://127.0.0.1:${server.port}`;
  process.env[`PT_INFERENCE_${name.toUpperCase()}_API_KEY`] = `${name}-key`;
}

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_breaker', userId: 'u1', role: 'admin' }); await next(); })
  .route('/v1/inference', inferenceRoute);
const chat = () => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
});
const M = 'deepseek-v4.1-flash';

beforeAll(() => {
  process.env.PT_INFERENCE_BREAKER_COOLDOWN_MS = '150';
  for (const n of ['morph', 'zen', 'openrouter']) fake(n);
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  delete process.env.PT_INFERENCE_BREAKER_COOLDOWN_MS;
  for (const n of ['MORPH', 'ZEN', 'OPENROUTER']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
});
beforeEach(() => { hits = []; plan = {}; __resetBreakersForTest(); });

test('five consecutive failures open the breaker: the next request goes straight to the next step', async () => {
  plan.morph = 503;
  for (let i = 0; i < 5; i++) expect((await chat()).status).toBe(200);
  expect(hits.filter((h) => h === 'morph')).toHaveLength(5);
  expect(breakerState('morph', M)).toBe('open');
  hits = [];
  expect((await chat()).status).toBe(200);
  expect(hits).toEqual(['zen']);
  const snap = breakerSnapshot();
  expect(snap.breakers.find((b) => b.upstream === 'morph')).toMatchObject({ state: 'open', last_failure: 'status 503' });
  expect(snap.transitions[0]).toMatchObject({ key: `morph|${M}`, from: 'closed', to: 'open' });
});

test('after the cooldown one probe goes to the upstream: success closes the breaker', async () => {
  plan.morph = 503;
  for (let i = 0; i < 5; i++) await chat();
  await Bun.sleep(200);
  plan.morph = 'ok';
  hits = [];
  expect((await chat()).status).toBe(200);
  expect(hits).toEqual(['morph']);
  expect(breakerState('morph', M)).toBe('closed');
});

test('a failed probe re-opens the breaker with a doubled cooldown', async () => {
  plan.morph = 503;
  for (let i = 0; i < 5; i++) await chat();
  await Bun.sleep(200);
  hits = [];
  await chat();
  expect(hits).toEqual(['morph', 'zen']);
  const b = breakerSnapshot().breakers.find((x) => x.upstream === 'morph')!;
  expect(b.state).toBe('open');
  expect(b.cooldown_ms).toBe(300);
  hits = [];
  await chat();
  expect(hits).toEqual(['zen']);
});

test('only one request probes a half-open upstream; concurrent ones skip it', async () => {
  plan.morph = 503;
  for (let i = 0; i < 5; i++) await chat();
  await Bun.sleep(200);
  plan.morph = 'slow';
  hits = [];
  const statuses = await Promise.all([chat(), chat(), chat()]).then((rs) => rs.map((r) => r.status));
  expect(statuses).toEqual([200, 200, 200]);
  expect(hits.filter((h) => h === 'morph')).toHaveLength(1);
  expect(hits.filter((h) => h === 'zen')).toHaveLength(2);
  expect(breakerState('morph', M)).toBe('closed');
});

test('when every step is open the request still tries them all, in order', async () => {
  for (const u of ['morph', 'zen', 'openrouter']) for (let i = 0; i < 5; i++) breakerRecord(u, M, false, 'test');
  expect(['morph', 'zen', 'openrouter'].map((u) => breakerState(u, M))).toEqual(['open', 'open', 'open']);
  plan.morph = 503; plan.zen = 'ok';
  expect((await chat()).status).toBe(200);
  expect(hits).toEqual(['morph', 'zen']);
});

test('request errors (400) never trip the breaker', async () => {
  plan.morph = 400;
  for (let i = 0; i < 12; i++) expect((await chat()).status).toBe(400);
  expect(breakerState('morph', M)).toBe('closed');
  expect(hits.every((h) => h === 'morph')).toBe(true);
});

test('half of at least ten requests in the window failing opens it too', () => {
  for (let i = 0; i < 10; i++) breakerRecord('zen', M, i % 2 === 0, 'status 429');
  expect(breakerState('zen', M)).toBe('open');
  expect(breakerAllows('zen', M)).toBe(false);
});

test('a burst with a few 429s among many successes does not open the breaker', () => {
  for (let i = 0; i < 480; i++) breakerRecord('morph', M, true);
  for (let i = 0; i < 6; i++) breakerRecord('morph', M, false, 'status 429');
  expect(breakerState('morph', M)).toBe('closed');
});

test('a request that was already in flight succeeding after the breaker opened does not close it', () => {
  for (let i = 0; i < 5; i++) breakerRecord('morph', M, false, 'status 503');
  expect(breakerState('morph', M)).toBe('open');
  breakerRecord('morph', M, true);
  expect(breakerState('morph', M)).toBe('open');
});
