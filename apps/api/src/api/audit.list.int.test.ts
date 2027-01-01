// GET /v1/audit — one page of an org's audit log runs on its own reserved
// connection, under a deadline, with a capped count, and at most
// auditLimits.inflightPerOrg at a time per org (see audit.ts, prod 2026-11-05:
// a 5.7 s count on the shared pool held other tenants' reads for 5 s).
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { sql as dsql } from 'drizzle-orm';
import { auditLimits, auditRoute } from './audit';
import { db, sql as pool } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const defaults = { ...auditLimits };

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId, role: 'org', orgRole: 'owner' }); await next(); });
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', auditRoute);

const page = (qs: string) => app.request(`/?${qs}`);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgId = await makeOrg(pg);
  for (let i = 0; i < 5; i++) {
    await pg`INSERT INTO audit_events (id, org_id, action, created_at)
             VALUES (${`aud_list_${orgId}_${i}`}, ${orgId}, ${'sandbox.create'}, now() - ${`${i} minutes`}::interval)`;
  }
});

afterEach(() => { Object.assign(auditLimits, defaults); });

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('has_more comes from the row past the page, and the count is exact under the cap', async () => {
  const res = await page('limit=2');
  expect(res.status).toBe(200);
  const b: any = await res.json();
  expect(b.rows.length).toBe(2);
  expect(b.has_more).toBe(true);
  expect(b.total).toBe(5);
  expect(b.total_exact).toBe(true);

  const last: any = await (await page('limit=2&offset=4')).json();
  expect(last.rows.length).toBe(1);
  expect(last.has_more).toBe(false);
  expect(last.total).toBe(5);
});

dbTest('past the cap the total is a floor the page proves, not a scan', async () => {
  auditLimits.countCap = 3;
  const first: any = await (await page('limit=2')).json();
  expect(first.total_exact).toBe(false);
  expect(first.total).toBe(3);
  expect(first.has_more).toBe(true);

  const second: any = await (await page('limit=2&offset=2')).json();
  expect(second.rows.length).toBe(2);
  expect(second.has_more).toBe(true);
  expect(second.total).toBe(5);            // 2 before + 2 here + 1 more
  expect(second.total_exact).toBe(false);
});

dbTest('a page cannot hold its connection past the deadline', async () => {
  auditLimits.statementTimeoutMs = 300;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const blocker = pg!.begin(async (tx) => {
    await tx`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
    locked();
    await held;
  });
  try {
    await isLocked;
    const t0 = Date.now();
    const res = await page('limit=2');
    const ms = Date.now() - t0;
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).code).toBe('audit_query_timeout');
    expect(ms).toBeLessThan(3_000);
  } finally {
    release();
    await blocker;
  }
}, 15_000);

dbTest('an org has at most inflightPerOrg pages in flight; the slot frees when one ends', async () => {
  auditLimits.statementTimeoutMs = 5_000;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const blocker = pg!.begin(async (tx) => {
    await tx`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
    locked();
    await held;
  });
  let waiting: Array<Response | Promise<Response>> = [];
  try {
    await isLocked;
    waiting = Array.from({ length: auditLimits.inflightPerOrg }, () => page('limit=1'));
    await Bun.sleep(100);
    const over = await page('limit=1');
    expect(over.status).toBe(429);
    expect(((await over.json()) as any).code).toBe('rate_limited');
  } finally {
    release();
    await blocker;
  }
  for (const r of await Promise.all(waiting)) expect(r.status).toBe(200);
  expect((await page('limit=1')).status).toBe(200);
}, 15_000);

// The prod failure itself. postgres.js sends a query to an idle pooled
// connection, else opens one, else PIPELINES it onto a busy one. With every
// connection busy, a read that lands behind an audit scan waits the whole scan.
// A page in its own transaction is on a reserved connection, which is never in
// the busy list, so nothing can land behind it. postgres.js pipelines only
// behind a statement already prepared on that connection (connection.js:
// describeFirst), so the pool is warmed first, as prod's always is.
dbTest("a stuck audit page does not hold other requests' reads behind it", async () => {
  const max = Number((pool as any).options?.max ?? 8);
  for (let i = 0; i < 3; i++) await Promise.all(Array.from({ length: max }, () => page('limit=1')));
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const blocker = pg!.begin(async (tx) => {
    await tx`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
    locked();
    await held;
  });
  await isLocked;
  // Two pages stuck on the lock, as two slow scans were on prod.
  const pages = [page('limit=1'), page('limit=1')];
  await Bun.sleep(200);
  // Every pooled connection busy for ~300 ms, then reads queued behind them.
  const sleepers = Array.from({ length: max * 2 }, () => db.execute(dsql`SELECT pg_sleep(0.3)`));
  const timer = setTimeout(release, 4_000);
  const reads = await Promise.all(Array.from({ length: max * 2 }, async () => {
    const t0 = Date.now();
    await db.execute(dsql`SELECT 1`);
    return Date.now() - t0;
  }));
  clearTimeout(timer);
  console.log(`[audit-iso] pool max ${max}; slowest read ${Math.max(...reads)} ms`);
  release();
  await blocker;
  await Promise.all(sleepers);
  for (const r of await Promise.all(pages)) expect(r.status).toBe(200);
  // On main the reads that landed on the two stuck connections took ~4 s.
  expect(Math.max(...reads)).toBeLessThan(2_000);
}, 20_000);
