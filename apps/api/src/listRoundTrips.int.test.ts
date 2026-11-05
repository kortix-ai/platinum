// A PAGINATED SANDBOX LIST TAKES TWO DATABASE ROUND TRIPS.
//
// GET /v1/sandboxes?paginated=true read its page and its total as a
// repeatable-read transaction of two statements (begin, page, count, commit:
// four round trips in a row), then the template names, then the root/work/home
// disks, then the scratch disks, one after another: six in all. Prod
// 2026-11-05: one org polled this list ~1/s at p50 218 ms on the CP, where a
// round trip is ~14 ms.
//
// Now the page carries its total as a column of the same statement (one
// snapshot, no transaction), and the page's lookups go out together.
// test/roundTrips.ts counts sequential round trips with the clock
// scripts/cp-roundtrips.ts uses.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: Sql | undefined;
let orgId = '', templateId = '';
const ids: string[] = [];

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  for (let i = 0; i < 3; i++) ids.push(await makeSandbox(pg, { orgId, templateId }));
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(ids)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(ids)}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const list = (q: string) => app.request(`/v1/sandboxes?regions=local&${q}`);

dbTest('a paginated page with its total is two round trips: the page, then its lookups together', async () => {
  const { roundTrips } = await import('./test/roundTrips');
  await list('paginated=true&limit=2');   // module loads and the first connection
  const { result, rt, stmts } = await roundTrips(async () => list('paginated=true&limit=2'));
  const body = await (result as Response).json() as any;
  expect((result as Response).status).toBe(200);
  expect(body.total).toBe(3);
  expect(body.rows.length).toBe(2);
  expect(body.has_more).toBe(true);
  for (const r of body.rows) {
    expect(ids).toContain(r.id);
    for (const k of ['templateName', 'root_disk', 'work_disk', 'home_disk', 'scratch_disk', 'live_resize']) expect(r).toHaveProperty(k);
    expect(r).not.toHaveProperty('listTotal');
    expect(r).not.toHaveProperty('__tplMin');
  }
  expect(rt, stmts.map((s) => `d${s.depth} ${s.sql}`).join('\n')).toBe(2);
});

dbTest('a page past the end still answers its total (the snapshot transaction keeps that case)', async () => {
  const res = await list('paginated=true&limit=2&offset=10');
  const body = await res.json() as any;
  expect(res.status).toBe(200);
  expect(body).toMatchObject({ rows: [], total: 3, has_more: false });
});

dbTest('the plain list (no total) is two round trips too', async () => {
  const { roundTrips } = await import('./test/roundTrips');
  const { result, rt, stmts } = await roundTrips(async () => list('limit=5'));
  const rows = await (result as Response).json() as any[];
  expect(rows.map((r) => r.id).sort()).toEqual([...ids].sort());
  expect(rt, stmts.map((s) => `d${s.depth} ${s.sql}`).join('\n')).toBe(2);
});

dbTest('an org with no live sandbox answers its paginated list in one round trip (an empty first page proves total 0)', async () => {
  const { roundTrips } = await import('./test/roundTrips');
  const empty = await makeOrg(pg!);
  const prev = orgId;
  orgId = empty;
  try {
    await list('paginated=true&limit=5');
    const { result, rt, stmts } = await roundTrips(async () => list('paginated=true&limit=5'));
    expect((result as Response).status).toBe(200);
    expect(await (result as Response).json()).toMatchObject({ rows: [], total: 0, has_more: false });
    expect(rt, stmts.map((s) => `d${s.depth} ${s.sql}`).join('\n')).toBe(1);
  } finally {
    orgId = prev;
    await cleanupOrg(pg!, empty);
  }
});
