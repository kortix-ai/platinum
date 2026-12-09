// A database failure on a tracked create answers 503 `retryable: true` only before
// the create's point of no return (createCommit.ts); after it, and on any route that
// does not track one, the answer is the unmarked 503 it always was.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';
import { trackCreateCommit } from './createCommit';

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

test('the sandbox and browser create routes track their point of no return', async () => {
  const { readFileSync } = await import('node:fs');
  const sbx = readFileSync(new URL('./api/sandboxes.ts', import.meta.url), 'utf8');
  const create = sbx.slice(sbx.indexOf(".post('/', (c) => withRunnerCreate(c, async () => {"));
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
});
