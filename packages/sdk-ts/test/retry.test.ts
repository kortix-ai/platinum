// Which failed requests the client sends again, and how long it waits.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ConflictError, Platinum, PlatinumError, RateLimitError, ServerError } from '../src/index.js';
import { COMMIT_TRACKED_ROUTES, CREATE_POST_ROUTES, REFUSED_BEFORE_CREATE, isCreatePost, retryRuntime } from '../src/retry.js';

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

// A create's 503 (isCreatePost): sent again only when the server said nothing was made. Every 503 carries a
// code; some follow the save, and a create sent again after one of them made a second sandbox or browser.
describe('create POSTs and 503', () => {
  const saved503 = (code: string) => () => json(503, { code, error: 'committed, then failed to answer', sandbox_id: 'sbx_1' });
  const made = (s: { bodies: string[] }) => s.bodies.length;
  const made_ = made;

  test.each([
    ['sandboxes.create({ expose }) answered 503 tcp_ports_exhausted (created without its exposures)', 'tcp_ports_exhausted',
      (c: Platinum) => c.sandboxes.create({ template: 't', expose: [{ port: 22, protocol: 'tcp' }] } as never)],
    ['sandboxes.create answered 503 unavailable (a lost COMMIT ack, the sandbox committed)', 'unavailable',
      (c: Platinum) => c.sandboxes.create({ template: 't' })],
    ['browsers.create answered 503 browser_not_ready (the browser is kept)', 'browser_not_ready',
      (c: Platinum) => c.browsers.create()],
    ['a code the API does not list as refused-before-create', 'no_capacity',
      (c: Platinum) => c.sandboxes.create({ template: 't' })],
  ])('%s: sent once', async (_n, code, call) => {
    const s = server([saved503(code)]);
    const out = await call(client(s.fetch)).then((v) => v, (e) => e);
    expect(out).toBeInstanceOf(PlatinumError);
    expect([(out as PlatinumError).status, (out as PlatinumError).code]).toEqual([503, code]);
    expect(made(s)).toBe(1);
    expect(slept).toEqual([]);
  });

  test.each([...REFUSED_BEFORE_CREATE])('a create refused with 503 %s (nothing made) is sent again', async (code) => {
    const s = server([() => json(503, { code, error: 'refused' }), () => json(201, { id: 'sbx_1', state: 'running', host_id: 'h' })]);
    const sbx = await client(s.fetch).sandboxes.create({ template: 't' });
    expect(sbx.id).toBe('sbx_1');
    expect(made(s)).toBe(2);
  });

  test.each([
    ['sandboxes.create', (c: Platinum) => c.sandboxes.create({ template: 't' }), { id: 'sbx_1', state: 'running', host_id: 'h' }],
    ['browsers.create', (c: Platinum) => c.browsers.create(), { id: 'brw_1', status: 'running' }],
  ] as const)('%s: a database failure before its COMMIT (503 unavailable, retryable: true) is sent again and succeeds', async (_n, call, made) => {
    const before = () => json(503, { code: 'unavailable', error: 'database connection reset, retry (before the create was saved)', retryable: true }, { 'should-retry': 'true' });
    const s = server([before, () => json(201, made)]);
    const out = await call(client(s.fetch)) as { id: string };
    expect(out.id).toBe(made.id);
    expect(made_(s)).toBe(2);
  });

  test('a create route the API does not track yet keeps the old rule: volumes.create answered 503 unavailable is sent again', async () => {
    const s = server([() => json(503, { code: 'unavailable', error: 'database connection reset, retry' }), () => json(201, { id: 'vol_1', name: 'v' })]);
    await client(s.fetch).volumes.create('v');
    expect(made_(s)).toBe(2);
  });

  test('a create 503 the server marks retryable (Should-Retry: true) is sent again', async () => {
    const s = server([() => json(503, { code: 'unavailable', error: 'x' }, { 'should-retry': 'true' }), () => json(201, { id: 'brw_1', status: 'running' })]);
    await client(s.fetch).browsers.create();
    expect(made(s)).toBe(2);
  });

  test('a POST that makes nothing keeps the old rule: an exec answered 503 unavailable is sent again', async () => {
    const s = server([() => json(503, { code: 'unavailable', error: 'x' }), () => json(200, { result: { stdout: '', exit_code: 0 } })]);
    await client(s.fetch).request('POST', '/v1/sandboxes/sbx_1/exec', { cmd: ['true'] });
    expect(made(s)).toBe(2);
  });

  test('isCreatePost: the routes that make something, and nothing else', () => {
    for (const p of ['/v1/sandboxes', '/v1/sandboxes/', '/v1/sandboxes/from-snapshot', '/v1/sandboxes/sbx_1/fork', '/v1/sandboxes/sbx_1/clone',
      '/v1/sandboxes/sbx_1/snapshot', '/v1/sandboxes/sbx_1/backup', '/v1/sandboxes/sbx_1/keys', '/v1/browsers', '/v1/browsers/profiles',
      '/v1/browsers/signing-keys', '/v1/volumes', '/v1/volumes/vol_1/fork', '/v1/templates', '/v1/templates/from-spec', '/v1/webhooks',
      '/v1/secrets', '/v1/workers/w/versions', '/v1/sandboxes?wait_for_state=running']) {
      expect([p, isCreatePost('POST', p)]).toEqual([p, true]);
    }
    for (const [m, p] of [['POST', '/v1/sandboxes/sbx_1/exec'], ['POST', '/v1/browsers/brw_1/pause'], ['POST', '/v1/sandboxes/sbx_1/restore'],
      ['POST', '/v1/volumes/vol_1/commit'], ['GET', '/v1/sandboxes'], ['PATCH', '/v1/sandboxes/sbx_1'], ['POST', '/v1/regions']]) {
      expect([m, p, isCreatePost(m, p)]).toEqual([m, p, false]);
    }
  });

  // One policy in two SDKs: the Python one's lists, read from its source, are these.
  const py = () => readFileSync(new URL('../../sdk-py/platinum/_retry.py', import.meta.url), 'utf8');
  const pyStrings = (block: string) => [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);

  test("the Python SDK keeps the same REFUSED_BEFORE_CREATE (platinum/_retry.py)", () => {
    const m = /REFUSED_BEFORE_CREATE[^=]*=\s*frozenset\(\{([^}]*)\}\)/.exec(py());
    expect(m).not.toBeNull();
    expect(pyStrings(m![1]).sort()).toEqual([...REFUSED_BEFORE_CREATE].sort());
  });

  test('the Python SDK keeps the same create routes and the same commit-tracked creates, in order', () => {
    const routes = /\nCREATE_POST_ROUTES = \[([\s\S]*?)\n\]/.exec(py());
    const tracked = /\nCOMMIT_TRACKED_ROUTES = \[([^\]]*)\]/.exec(py());
    expect(routes).not.toBeNull();
    expect(tracked).not.toBeNull();
    expect(pyStrings(routes![1])).toEqual([...CREATE_POST_ROUTES]);
    expect(pyStrings(tracked![1])).toEqual([...COMMIT_TRACKED_ROUTES]);
  });
});
