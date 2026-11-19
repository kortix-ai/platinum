// The webhook list routes, against a stub DB that records what reaches it.
//   GET /  — `?limit=abc` was parseInt → NaN, and drizzle drops a NaN
//            LIMIT/OFFSET, so the list ran without either.
//   GET /:id/deliveries — offset was unbounded and every page ran count(*)
//            over the hook's whole (kept-forever) history.
//   POST /:id/deliveries/:d/retry — unpaced; now paced like POST /:id/test.
import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const selects: Array<{ limit?: number; offset?: number }> = [];
const executed: Array<{ sql: string; params: unknown[] }> = [];
let selectRows: any[] = [];
let executeResult: (q: { sql: string; params: unknown[] }) => any[] = () => [];

const db: any = {
  select: () => {
    const st: { limit?: number; offset?: number } = {};
    selects.push(st);
    const b: any = {
      from() { return b; }, where() { return b; },
      limit(n: number) { st.limit = n; return b; },
      offset(n: number) { st.offset = n; return b; },
      then(res: any, rej: any) { return Promise.resolve(selectRows).then(res, rej); },
    };
    return b;
  },
  execute: async (q: any) => {
    const r = dialect.sqlToQuery(q);
    executed.push(r);
    return executeResult(r);
  },
  transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
};
mock.module('../db/client', () => ({ db, sql: {}, url: '' }));
const audits: string[] = [];
mock.module('../audit', () => ({ audit: async (_c: any, action: string) => { audits.push(action); } }));

const { webhooksRoute, DELIVERIES_OFFSET_MAX, DELIVERIES_COUNT_CAP } = await import('./webhooks');
const { __resetBucketsForTest } = await import('../rateLimit');

let currentAuth: any;
const ORG_ADMIN = { role: 'org', orgId: 'org_a', orgRole: 'admin', userId: 'u_a', apiKeyId: null };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', webhooksRoute);

const send = (method: string, path: string, body?: unknown) => app.request(path, {
  method, headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

beforeEach(() => {
  selects.length = 0; executed.length = 0; audits.length = 0;
  selectRows = []; executeResult = () => [];
  currentAuth = ORG_ADMIN;
  __resetBucketsForTest();
});

test('GET / with a non-numeric limit/offset keeps LIMIT 50 OFFSET 0', async () => {
  for (const q of ['?limit=abc&offset=xyz', '?limit=&offset=', '?limit=NaN&offset=-Infinity', '']) {
    selects.length = 0;
    const r = await send('GET', `/${q}`);
    expect(r.status).toBe(200);
    expect(selects[0]).toEqual({ limit: 50, offset: 0 });
  }
});

test('GET / clamps as before: limit 1..200, offset >= 0; paginated echoes the parsed values', async () => {
  const cases: Array<[string, { limit: number; offset: number }]> = [
    ['?limit=0', { limit: 1, offset: 0 }], ['?limit=-2&offset=-9', { limit: 1, offset: 0 }],
    ['?limit=999', { limit: 200, offset: 0 }], ['?limit=7&offset=3', { limit: 7, offset: 3 }],
  ];
  for (const [q, want] of cases) {
    selects.length = 0;
    expect((await send('GET', `/${q}`)).status).toBe(200);
    expect(selects[0]).toEqual(want);
  }
  executeResult = () => [{ count: 3 }];
  const r = await send('GET', '/?paginated=true&limit=abc');
  expect(await r.json()).toEqual({ rows: [], total: 3, offset: 0, limit: 50, has_more: true });
});

// ── GET /:id/deliveries ────────────────────────────────────────────────────
const HOOK = { id: 'wh_1', orgId: 'org_a', url: 'https://example.com/h', enabled: true };
const dlv = (i: number) => ({ id: `whd_${i}`, event: 'ping', status: 'success' });
/** Answer the page query with `pageRows` rows and the capped count with `count`. */
function deliveries(pageRows: number, count: number) {
  selectRows = [HOOK];
  executeResult = (q) => (/count\(\*\)/.test(q.sql)
    ? [{ count }]
    : Array.from({ length: pageRows }, (_, i) => dlv(i)));
}
const pageQuery = () => executed.find((q) => /FROM webhook_deliveries\s+WHERE/.test(q.sql) && !/count\(\*\)/.test(q.sql))!;
const countQuery = () => executed.find((q) => /count\(\*\)/.test(q.sql))!;

test('deliveries: offset past 10000 is refused 400 pagination_limit, before any query', async () => {
  expect(DELIVERIES_OFFSET_MAX).toBe(10_000);
  deliveries(0, 0);
  const r = await send('GET', '/wh_1/deliveries?offset=10001');
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).code).toBe('pagination_limit');
  expect(executed.length).toBe(0);
  expect(selects.length).toBe(0);
  expect((await send('GET', '/wh_1/deliveries?offset=99999999999999999999999')).status).toBe(400);
  // The edge itself is a page.
  expect((await send('GET', '/wh_1/deliveries?offset=10000')).status).toBe(200);
});

test('deliveries: the count is capped at 10001 rows; total and total_exact say what it proved', async () => {
  deliveries(51, DELIVERIES_COUNT_CAP + 1);
  const r = await send('GET', '/wh_1/deliveries');
  const b = await r.json() as any;
  expect(r.status).toBe(200);
  expect(countQuery().sql).toMatch(/SELECT 1 FROM webhook_deliveries WHERE .* LIMIT \$\d+\) capped/s);
  expect(countQuery().params).toContain(DELIVERIES_COUNT_CAP + 1);
  expect(b.rows.length).toBe(50);
  expect(b).toMatchObject({ total: DELIVERIES_COUNT_CAP, total_exact: false, offset: 0, limit: 50, has_more: true });
});

test('deliveries: under the cap the envelope is what it always was, total exact', async () => {
  deliveries(3, 3);
  const b = await (await send('GET', '/wh_1/deliveries?status=success')).json() as any;
  expect(b).toEqual({ rows: [dlv(0), dlv(1), dlv(2)], total: 3, total_exact: true, offset: 0, limit: 50, has_more: false });
  expect(pageQuery().params).toEqual(['wh_1', 'success', 51, 0]);
  expect(countQuery().params).toEqual(['wh_1', 'success', DELIVERIES_COUNT_CAP + 1]);
});

test('deliveries: has_more comes from one row past the page', async () => {
  deliveries(11, 40);
  const b = await (await send('GET', '/wh_1/deliveries?limit=10&offset=20')).json() as any;
  expect(b.rows.length).toBe(10);
  expect(b).toMatchObject({ total: 40, total_exact: true, offset: 20, limit: 10, has_more: true });
});

test('deliveries: limit/offset garbage falls back, out of range clamps to 1..200', async () => {
  for (const [q, lim, off] of [['?limit=abc&offset=xyz', 50, 0], ['?limit=0', 1, 0], ['?limit=500&offset=-4', 200, 0]] as const) {
    executed.length = 0;
    deliveries(0, 0);
    const r = await send('GET', `/wh_1/deliveries${q}`);
    expect(r.status).toBe(200);
    expect(pageQuery().params.slice(-2)).toEqual([lim + 1, off]);
    expect(((await r.json()) as any).limit).toBe(lim);
  }
});

test('deliveries: another org\'s hook is still 404 (lookup before any delivery query)', async () => {
  selectRows = [];
  const r = await send('GET', '/wh_other/deliveries');
  expect(r.status).toBe(404);
  expect(executed.length).toBe(0);
});

// ── POST /:id/deliveries/:dlvId/retry ──────────────────────────────────────
const rearmed = () => executed.filter((q) => /UPDATE webhook_deliveries/.test(q.sql)).length;

test('retry: 10 per webhook, then 429 rate_limited with retry_after (body and header), nothing re-armed', async () => {
  selectRows = [HOOK];
  executeResult = (q) => (/UPDATE webhook_deliveries/.test(q.sql) ? [{ id: 'whd_1', status: 'failed', next_retry_at: 'now' }] : []);
  for (let i = 0; i < 10; i++) expect((await send('POST', '/wh_1/deliveries/whd_1/retry', {})).status).toBe(200);
  expect(rearmed()).toBe(10);
  const r = await send('POST', '/wh_1/deliveries/whd_1/retry', {});
  expect(r.status).toBe(429);
  const b = await r.json() as any;
  expect(b.code).toBe('rate_limited');
  expect(b.retry_after).toBeGreaterThan(0);
  expect(r.headers.get('retry-after')).toBe(String(b.retry_after));
  expect(rearmed()).toBe(10);
  expect(audits.filter((a) => a === 'webhook.delivery_retried').length).toBe(10);
});

test('retry: an unknown or foreign webhook is still 404, and spends nothing', async () => {
  selectRows = [];
  for (let i = 0; i < 15; i++) expect((await send('POST', '/wh_x/deliveries/whd_1/retry', {})).status).toBe(404);
  expect(rearmed()).toBe(0);
  // An unknown delivery on a real hook is 404 from the re-arm, as before.
  selectRows = [HOOK];
  executeResult = () => [];
  expect((await send('POST', '/wh_1/deliveries/dlv_nope/retry', {})).status).toBe(404);
});

test('retry: a platform admin is not paced', async () => {
  currentAuth = { role: 'admin', orgId: 'org_a', apiKeyId: null };
  selectRows = [HOOK];
  executeResult = (q) => (/UPDATE webhook_deliveries/.test(q.sql) ? [{ id: 'whd_1', status: 'failed', next_retry_at: 'now' }] : []);
  for (let i = 0; i < 25; i++) expect((await send('POST', '/wh_1/deliveries/whd_1/retry', {})).status).toBe(200);
});
