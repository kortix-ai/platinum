// Which failed requests the client sends again, and how long it waits.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ConflictError, Platinum, PlatinumError, RateLimitError, ServerError } from '../src/index.js';
import { retryRuntime } from '../src/retry.js';

// A fake clock: sleeps advance it at once, and are recorded.
let clock = 0;
let slept: number[] = [];
const real = { ...retryRuntime };
beforeEach(() => {
  clock = 0; slept = [];
  retryRuntime.now = () => clock;
  retryRuntime.random = () => 1;
  retryRuntime.sleep = async (ms) => { slept.push(ms); clock += ms; return true; };
});
afterEach(() => { Object.assign(retryRuntime, real); });

const busy = { error: 'the volume at /data is being pulled', code: 'volume_busy', retryable: true };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fake server answering `answers` in turn (the last one repeats), recording each body. */
function server(answers: Array<() => Response>) {
  const bodies: string[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(init?.body == null ? '' : String(init.body));
    return answers[Math.min(bodies.length - 1, answers.length - 1)]();
  }) as typeof globalThis.fetch;
  return { fetch, bodies };
}
const client = (fetch: typeof globalThis.fetch, extra: object = {}) => new Platinum({ token: 't', apiUrl: 'http://x', fetch, ...extra });

test('a retryable 409 is retried until it succeeds, resending the same body', async () => {
  const s = server([() => json(409, busy), () => json(409, busy), () => json(200, { ok: true })]);
  await client(s.fetch).request('PUT', '/v1/sandboxes/sbx_1/files', undefined, { query: { path: '/data/a' }, rawBody: 'hello' });
  expect(s.bodies).toEqual(['hello', 'hello', 'hello']);
  expect(slept).toEqual([100, 200]); // min(100 ms * 2^n, 10 s) at full jitter
});

test('retryable: false is never retried, even on a 503', async () => {
  const s = server([() => json(503, { code: 'x', retryable: false }), () => json(200, {})]);
  await expect(client(s.fetch).request('GET', '/v1/x')).rejects.toBeInstanceOf(ServerError);
  expect(s.bodies.length).toBe(1);
});

test('a Should-Retry header wins over the body', async () => {
  const s = server([() => json(409, busy, { 'should-retry': 'false' }), () => json(200, {})]);
  await expect(client(s.fetch).request('GET', '/v1/x')).rejects.toBeInstanceOf(ConflictError);
  expect(s.bodies.length).toBe(1);
});

test('a plain 409 is not retried; a 503 without a signal is, on any method', async () => {
  const c = server([() => json(409, { code: 'name_conflict' }), () => json(200, {})]);
  await expect(client(c.fetch).request('POST', '/v1/sandboxes', { name: 'a' })).rejects.toBeInstanceOf(ConflictError);
  expect(c.bodies.length).toBe(1);

  const u = server([() => json(503, { code: 'unavailable' }), () => json(200, { ok: true })]);
  expect(await client(u.fetch).request('POST', '/v1/x', {})).toEqual({ ok: true });
  expect(u.bodies.length).toBe(2);
});

test('a 502 is retried on GET but not on POST', async () => {
  const p = server([() => json(502, {}), () => json(200, {})]);
  await expect(client(p.fetch).request('POST', '/v1/x', {})).rejects.toBeInstanceOf(ServerError);
  expect(p.bodies.length).toBe(1);
  const g = server([() => json(502, {}), () => json(200, {})]);
  await client(g.fetch).request('GET', '/v1/x');
  expect(g.bodies.length).toBe(2);
});

test('Retry-After is the wait', async () => {
  const s = server([() => json(429, {}, { 'retry-after': '3' }), () => json(200, {})]);
  await client(s.fetch).request('GET', '/v1/x');
  expect(slept).toEqual([3_000]);
});

test('the request timeout cuts the retries short, and the last answer is thrown', async () => {
  const s = server([() => json(429, {}, { 'retry-after': '2' })]);
  await expect(client(s.fetch, { timeoutMs: 5_000 }).request('GET', '/v1/x')).rejects.toBeInstanceOf(RateLimitError);
  expect(slept).toEqual([2_000, 2_000]); // a third 2 s wait would pass the 5 s deadline
  expect(s.bodies.length).toBe(3);
});

test('the attempt limit: retries (default 3) and 0', async () => {
  const s = server([() => json(409, busy)]);
  const err = await client(s.fetch).request('GET', '/v1/x').catch((e) => e);
  expect(err).toBeInstanceOf(ConflictError);
  expect(err.code).toBe('volume_busy');
  expect(s.bodies.length).toBe(4);
  const off = server([() => json(409, busy)]);
  await expect(client(off.fetch, { retries: 0 }).request('GET', '/v1/x')).rejects.toBeInstanceOf(PlatinumError);
  expect(off.bodies.length).toBe(1);
  expect(() => client(off.fetch, { retries: -1 })).toThrow(TypeError);
  expect(() => client(off.fetch, { retries: 1.5 })).toThrow(TypeError);
});

test('a one-shot stream body gets one attempt', async () => {
  const s = server([() => json(409, busy), () => json(200, {})]);
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('x')); c.close(); } });
  await expect(client(s.fetch).request('PUT', '/v1/x', undefined, { rawBody: stream })).rejects.toBeInstanceOf(ConflictError);
  expect(s.bodies.length).toBe(1);
});

test('a connection that never opened is retried on POST; one cut after sending is not', async () => {
  let n = 0;
  const refused = (async () => {
    if (n++ === 0) throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    return json(200, { ok: true });
  }) as unknown as typeof globalThis.fetch;
  expect(await client(refused).request('POST', '/v1/x', {})).toEqual({ ok: true });
  expect(n).toBe(2);

  let m = 0;
  const reset = (async () => { m++; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }) as unknown as typeof globalThis.fetch;
  await expect(client(reset).request('POST', '/v1/x', {})).rejects.toBeInstanceOf(PlatinumError);
  expect(m).toBe(1);
});

test('an abort during the wait stops the retries', async () => {
  retryRuntime.sleep = async () => false; // the signal fired mid-sleep
  const s = server([() => json(409, busy), () => json(200, {})]);
  await expect(client(s.fetch).request('GET', '/v1/x', undefined, { signal: new AbortController().signal })).rejects.toBeInstanceOf(ConflictError);
  expect(s.bodies.length).toBe(1);
});
