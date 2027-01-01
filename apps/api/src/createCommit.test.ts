// A database failure on a tracked create answers 503 `retryable: true` only before
// the create's point of no return (createCommit.ts); after it, and on any route that
// does not track one, the answer is the unmarked 503 it always was.
import { expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';
import { markCreateSent, trackCreateCommit, trackCreatesFromTheStart } from './createCommit';
import { forwardCreateToRegion } from './crossRegionProxy';

const dropped = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:6432'), { code: 'CONNECTION_CLOSED' });
const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

function app(mode: 'before' | 'after' | 'untracked', fail: () => Error) {
  const a = new Hono();
  a.use('*', async (c, next) => { c.set('auth' as never, { role: 'org', orgId: 'org_x' } as never); await next(); });
  a.post('/create', (c) => {
    if (mode !== 'untracked') {
      const commit = trackCreateCommit(c as any);
      if (mode === 'after') commit.sent = true;
    }
    throw fail();
  });
  a.onError(apiOnError);
  return a;
}

for (const [name, fail] of [['a dropped connection', dropped], ['a deadlock that outlived its retries', deadlock]] as const) {
  test(`${name} before the create's COMMIT: 503 unavailable, retryable, Should-Retry: true`, async () => {
    const res = await app('before', fail).request('/create', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('should-retry')).toBe('true');
    const body = await res.json() as any;
    expect(body.code).toBe('unavailable');
    expect(body.retryable).toBe(true);
  });

  test(`${name} once the create may exist: the unmarked 503, no retry signal`, async () => {
    const res = await app('after', fail).request('/create', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('should-retry')).toBeNull();
    const body = await res.json() as any;
    expect(body.code).toBe('unavailable');
    expect(body.retryable).toBeUndefined();
  });

  test(`${name} on a route that tracks no create: answered as before`, async () => {
    const res = await app('untracked', fail).request('/create', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('should-retry')).toBeNull();
    expect((await res.json() as any).retryable).toBeUndefined();
  });
}

for (const [name, fail] of [
  ['a runtime ECONNRESET', () => Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' })],
  ['a write EPIPE', () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })],
  ["Bun's 'Socket is closed'", () => new Error('Socket is closed')],
] as const) {
  test(`${name} before the create's COMMIT is not the database's for certain: unmarked`, async () => {
    const res = await app('before', fail).request('/create', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('should-retry')).toBeNull();
    expect((await res.json() as any).retryable).toBeUndefined();
  });
}

test('a create forwarded to another region is sent: a database failure after it is unmarked', async () => {
  const a = new Hono();
  a.post('/create', (c) => { trackCreateCommit(c as any); markCreateSent(c); throw dropped(); });
  a.onError(apiOnError);
  const res = await a.request('/create', { method: 'POST' });
  expect(res.status).toBe(503);
  expect((await res.json() as any).retryable).toBeUndefined();
});

test("a forward whose fetch resets after the other region made the create: 503 unmarked, never retryable", async () => {
  let made = 0;
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((async () => {
    made++;   // the other region received it and made the sandbox; its answer never comes back
    throw Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' });
  }) as any);
  const a = new Hono();
  a.use('*', trackCreatesFromTheStart);
  a.post('/v1/sandboxes', (c) => forwardCreateToRegion(c, 'https://us-east.example.test', 'us-east'));
  a.onError(apiOnError);
  let res: Response;
  try {
    res = await a.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"template":"t"}' });
  } finally { fetch.mockRestore(); }
  expect(made).toBe(1);
  expect(res!.status).toBeGreaterThanOrEqual(500);
  expect(res!.headers.get('should-retry')).toBeNull();
  expect((await res!.json() as any).retryable).not.toBe(true);
});

test('tracking starts before authentication: a database failure in auth on POST /v1/sandboxes or /v1/browsers answers retryable', async () => {
  const a = new Hono();
  a.use('/v1/*', trackCreatesFromTheStart);
  a.use('/v1/*', async () => { throw dropped(); });   // the auth middleware's database read
  a.all('/v1/*', (c) => c.text('unreachable'));
  a.onError(apiOnError);
  for (const [method, path, marked] of [['POST', '/v1/sandboxes', true], ['POST', '/v1/browsers', true], ['POST', '/v1/volumes', false],
    ['GET', '/v1/sandboxes', false], ['POST', '/v1/sandboxes/sbx_1/exec', false]] as const) {
    const res = await a.request(path, { method });
    expect([method, path, res.status, (await res.json() as any).retryable === true]).toEqual([method, path, 503, marked]);
  }
});

test('the sandbox and browser create routes track their point of no return', async () => {
  const { readFileSync } = await import('node:fs');
  const sbx = readFileSync(new URL('./api/sandboxes.ts', import.meta.url), 'utf8');
  // Fenced admission now precedes runner preparation; retain the point-of-no-return contract inside it.
  const create = sbx.slice(sbx.indexOf(".post('/', (c) => withFencedNativeCreate(c, () => withRunnerCreate(c, async () => {"));
  expect(create.indexOf('trackCreateCommit(c as any)')).toBeGreaterThan(-1);
  expect(create.indexOf('trackCreateCommit(c as any)')).toBeLessThan(create.indexOf('const idemKey'));
  // Set where the spawn transaction's body returned and where its COMMIT is dispatched.
  expect(sbx).toMatch(/spawnBodyDone = true;\n\s+createCommit\.sent = true;/);
  expect(sbx).toMatch(/spawnCommitDispatched = true;\n\s+createCommit\.sent = true;/);
  const brw = readFileSync(new URL('./api/browsers.ts', import.meta.url), 'utf8');
  expect(brw).toContain('trackCreateCommit(c as any)');
  expect(brw).toContain('c.req.raw.signal, createCommit))');
  const svc = readFileSync(new URL('./browsers/service.ts', import.meta.url), 'utf8');
  const insertAt = svc.indexOf('const inserted = input.solve_captchas');
  expect(svc.slice(insertAt - 120, insertAt)).toContain('commit.sent = true');
  // A claim error is not "none taken": only the claim's explicit none clears the mark.
  expect(svc).toContain('if (!claimed && commit && claim.noneTaken) commit.sent = false;');
  expect(svc).toContain('if (!got) { if (outcome) outcome.noneTaken = true; return null; }');
  // retryable passes on only when this create's own row was removed.
  expect(svc).toContain("res.body?.retryable === true && gone.length === 1");
  // root_volume: true makes a volume before the spawn transaction: sent from there.
  expect(sbx).toMatch(/if \(opt === true\) \{ rootVolumeMade = true; createCommit\.sent = true; \}\n\s+preparedMounts = \[await \(earlyRoot \?\? prepareRootMount/);
  // A fork or clone of a root-volume sandbox has forked its disk: what it passes on is never retryable.
  expect(sbx).toContain('if (res.status === 429 || res.status >= 500) return c.json({ ...out, retryable: false }, res.status);');
  // A forwarded create is sent before the fetch.
  const proxy = readFileSync(new URL('./crossRegionProxy.ts', import.meta.url), 'utf8');
  const fwd = proxy.slice(proxy.indexOf('export async function forwardCreateToRegion'));
  expect(fwd.indexOf('markCreateSent(c);')).toBeGreaterThan(-1);
  expect(fwd.indexOf('markCreateSent(c);')).toBeLessThan(fwd.indexOf('await fetch('));
  // Tracking starts before authMiddleware.
  const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  expect(server.indexOf("app.use('/v1/*', trackCreatesFromTheStart);")).toBeGreaterThan(-1);
  expect(server.indexOf("app.use('/v1/*', trackCreatesFromTheStart);")).toBeLessThan(server.indexOf("app.use('/v1/*', authMiddleware);"));
});
