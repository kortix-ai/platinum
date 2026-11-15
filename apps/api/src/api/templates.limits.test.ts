// Input bounds on the template routes:
//   - GET /?limit=abc used parseInt → NaN, and drizzle drops a NaN LIMIT/OFFSET,
//     so the list returned the whole catalogue;
//   - ready_cmd / entrypoint had no max on from-image, from-spec, from-build and
//     PATCH (prod max: 41 and 914 characters);
//   - POST /from-patch was the one build path that skipped the credit gate.
// The DB is a stub: these are statements about what reaches it.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const selects: Array<{ limit?: number; offset?: number }> = [];
mock.module('../db/client', () => {
  const chain = () => {
    const st: { limit?: number; offset?: number } = {};
    selects.push(st);
    const b: any = {
      from() { return b; }, where() { return b; }, orderBy() { return b; }, leftJoin() { return b; },
      limit(n: number) { st.limit = n; return b; },
      offset(n: number) { st.offset = n; return b; },
      then(res: any, rej: any) { return Promise.resolve([]).then(res, rej); },
    };
    return b;
  };
  const db = {
    execute: async () => [{ count: 0, id: 'host_test', region: 'fr-par', state: 'ready' }],
    select: () => chain(),
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async () => 'cmd_test',
  policyFor: () => ({}),
}));
let gateReason: null | 'insufficient_credits' | 'org_deleted' = null;
const gateCalls: string[] = [];
const realGate = await import('../billingGate');
mock.module('../billingGate', () => ({
  ...realGate,
  creditGateBlockReason: async (orgId: string) => { gateCalls.push(orgId); return gateReason; },
}));

const { templatesRoute } = await import('./templates');
const { apiOnError } = await import('../apiOnError');

let currentAuth: any = { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);
app.onError(apiOnError);

const send = (method: string, path: string, body?: unknown) => app.request(path, {
  method, headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

// ── item: limit/offset parse ────────────────────────────────────────────────
test('GET / with a non-numeric limit/offset keeps the default LIMIT 50 OFFSET 0', async () => {
  for (const q of ['?limit=abc&offset=xyz', '?limit=&offset=', '?limit=NaN&offset=Infinity', '']) {
    selects.length = 0;
    const r = await send('GET', `/${q}`);
    expect(r.status).toBe(200);
    expect(selects[0]).toEqual({ limit: 50, offset: 0 });
  }
});

test('GET / clamps limit to 1..200 and offset to >= 0, as before', async () => {
  const cases: Array<[string, { limit: number; offset: number }]> = [
    ['?limit=0', { limit: 1, offset: 0 }], ['?limit=-7&offset=-3', { limit: 1, offset: 0 }],
    ['?limit=5000', { limit: 200, offset: 0 }], ['?limit=1e9', { limit: 200, offset: 0 }],
    ['?limit=25&offset=40', { limit: 25, offset: 40 }], ['?limit=12.9', { limit: 12, offset: 0 }],
    ['?offset=99999999999999999999', { limit: 50, offset: 2_000_000_000 }],
  ];
  for (const [q, want] of cases) {
    selects.length = 0;
    expect((await send('GET', `/${q}`)).status).toBe(200);
    expect(selects[0]).toEqual(want);
  }
});

