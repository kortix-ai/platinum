// A bearer in one of our own key formats that does not authenticate stops
// there: it used to fall through to Better Auth's session lookup too, a second
// database read in the 12-slot session lane, for every junk `pt_live_…`.
import { test, expect, mock, beforeEach } from 'bun:test';

let sessionLookups = 0;
mock.module('./auth/index', () => ({
  auth: { api: { getSession: async () => { sessionLookups++; return null; } } },
}));
mock.module('./db/client', () => {
  const chain: any = {
    from() { return this; }, innerJoin() { return this; }, where() { return this; },
    orderBy() { return this; }, limit() { return Promise.resolve([]); },
  };
  const db: any = {
    select: () => chain,
    update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined }) }) }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { authenticateRequest, isOwnKeyFormat } = await import('./auth');
beforeEach(() => { sessionLookups = 0; });

const req = (headers: Record<string, string>) => new Request('https://api.example/v1/sandboxes', { headers });

test('a junk pt_live_ / htok_ / ctok_ bearer is refused without a session lookup', async () => {
  for (const tok of ['pt_live_ab12cd_' + 'x'.repeat(32), 'htok_' + 'y'.repeat(30), 'ctok_' + 'z'.repeat(39)]) {
    const a = await authenticateRequest(`Bearer ${tok}`, undefined, req({ authorization: `Bearer ${tok}` }));
    expect(a).toBeNull();
  }
  expect(sessionLookups).toBe(0);
});

test('a bearer of any other shape still reaches the Better Auth session path (bearer plugin)', async () => {
  const a = await authenticateRequest('Bearer some-session-token', undefined, req({ authorization: 'Bearer some-session-token' }));
  expect(a).toBeNull();
  expect(sessionLookups).toBe(1);
});

test('with a cookie, a failed key still lets the cookie session be tried, as before', async () => {
  const tok = 'pt_live_ab12cd_' + 'x'.repeat(32);
  await authenticateRequest(`Bearer ${tok}`, 'pt.session_token=s', req({ authorization: `Bearer ${tok}`, cookie: 'pt.session_token=s' }));
  expect(sessionLookups).toBe(1);
});

test('the formats', () => {
  expect(isOwnKeyFormat('pt_live_x')).toBe(true);
  expect(isOwnKeyFormat('htok_x')).toBe(true);
  expect(isOwnKeyFormat('ctok_x')).toBe(true);
  expect(isOwnKeyFormat('eyJhbGciOi.x.y')).toBe(false);
  expect(isOwnKeyFormat('abcdef0123')).toBe(false);
});
