// The webhook list routes, against a stub DB that records what reaches it.
//   GET /  — `?limit=abc` was parseInt → NaN, and drizzle drops a NaN
//            LIMIT/OFFSET, so the list ran without either.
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

const { webhooksRoute } = await import('./webhooks');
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
