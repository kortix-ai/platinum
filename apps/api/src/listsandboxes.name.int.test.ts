// GET /v1/sandboxes?name= — the sandbox of exactly that name, in the caller's org and in every region the list covers.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { and, eq, sql as sqlExpr } from 'drizzle-orm';

process.env.PT_REGION = 'eu-west';   // read when cpRegion loads, so before any import below
process.env.PT_REGIONAL_API = '1';
const { __setConfigValueForTest, K } = await import('./config');
const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeSandbox, cleanupOrg } = await import('./test/factories');
const { sandboxesRoute, sandboxPage } = await import('./api/sandboxes');
const { sandboxes } = await import('./db/schema');
const { db } = await import('./db/client');
const { BUILDER_ORG_ID } = await import('./seedBaker');

let pg: ReturnType<typeof postgres>;
let orgId = '', other = '', us = '', templateId = '';
const id: Record<string, string> = {};

/** The API as one org sees it. `us` is a second org standing in for the other region's database. */
const as = (org: () => string, scopes = ['*']) => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org(), apiKeyId: null, role: 'org', scopes }); await next(); });
  return app.route('/v1/sandboxes', sandboxesRoute);
};
const app = as(() => orgId);
const list = async (query: string, on = app) => {
  const res = await on.request(`/v1/sandboxes?${query}`);
  return { status: res.status, body: await res.json() as any };
};
const bothRegions = (on = true) => {
  __setConfigValueForTest(K.REGIONS, {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US', datacenters: ['us-east'], api_origin: 'https://us.example.test' },
  });
  __setConfigValueForTest(K.ORG_OVERRIDES, on ? { [orgId]: { regions: ['us-east'] } } : {});
};
const ids = (rows: any[]) => rows.map((r) => r.id);

async function named(key: string, org: string, name: string | null, opts: Parameters<typeof makeSandbox>[2] = {}) {
  id[key] = await makeSandbox(pg, { orgId: org, templateId }, opts);
  await pg`UPDATE sandboxes SET name = ${name} WHERE id = ${id[key]}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  [orgId, other, us] = [await makeOrg(pg), await makeOrg(pg), await makeOrg(pg)];
  templateId = await makeTemplate(pg);
  await named('gone', orgId, 'web');
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id.gone}`;
  await named('web', orgId, 'web', { state: 'stopped' });
  await named('Web', orgId, 'Web');
  await named('web2', orgId, 'web-2');
  await named('spaced', orgId, 'my web');
  await named('unnamed', orgId, null);
  await named('others', other, 'web');
  await named('usWeb', us, 'web');
  await named('usOnly', us, 'us-only');
});
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; bothRegions(false); });
afterAll(async () => {
  if (!pg) return;
  for (const org of [orgId, other, us]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const org of [orgId, other, us]) await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('returns the one live sandbox of exactly that name, in both response shapes', async () => {
  const { status, body } = await list('paginated=true&limit=200&name=web');
  expect([status, ids(body.rows), body.total, body.has_more]).toEqual([200, [id.web!], 1, false]);
  expect(ids((await list('name=web')).body)).toEqual([id.web!]);
  expect(ids((await list('name=Web')).body)).toEqual([id.Web!]);
  expect(ids((await list('name=my%20web')).body)).toEqual([id.spaced!]);
  for (const none of ['we', 'WEB', 'web%25', '%20web', 'nobody']) {
    expect((await list(`paginated=true&name=${none}`)).body, none).toMatchObject({ rows: [], total: 0, has_more: false });
  }
});

dbTest('another org\'s sandbox of the same name stays its own', async () => {
  expect(ids((await list('name=web', as(() => other))).body)).toEqual([id.others!]);
  expect((await list(`name=us-only&org_id=${us}`)).body).toEqual([]);
});

dbTest('narrows the other filters, and a key confined to one sandbox', async () => {
  expect(ids((await list('name=web&state=stopped')).body)).toEqual([id.web!]);
  expect((await list('name=web&state=running')).body).toEqual([]);
  expect((await list('name=web&runtime=cell')).body).toEqual([]);
  expect((await list(`name=web&parent_id=${id.Web}`)).body).toEqual([]);
  expect((await list('paginated=true&name=web&offset=1')).body).toMatchObject({ rows: [], total: 1, has_more: false });
  expect((await list('name=web', as(() => orgId, [`sandbox:${id.Web}`]))).body).toEqual([]);
});

dbTest('a blank, overlong or repeated name is refused, not read as no filter, and no region is asked', async () => {
  bothRegions();
  let asked = 0;
  globalThis.fetch = (async () => { asked++; return Response.json({ rows: [], total: 0, has_more: false }); }) as any;
  for (const bad of ['', '%20%20', 'x'.repeat(64), 'web&name=', 'web&name=Web', '&name=web']) {
    for (const shape of ['', 'paginated=true&']) {
      const { status, body } = await list(`${shape}name=${bad}`);
      expect([status, body.code], `${shape}name=${bad}`).toEqual([400, 'invalid_name']);
    }
  }
  expect(asked).toBe(0);
  expect((await list(`name=${'x'.repeat(63)}`)).status).toBe(200);
});

dbTest('each region filters before the merge: the forwarded request carries the name', async () => {
  bothRegions();
  const asked: string[] = [];
  const there = as(() => us);
  globalThis.fetch = (async (url: string, init: any) => {
    const target = new URL(url);
    asked.push(`${target.origin} ${target.searchParams.get('name')}`);
    return there.request(target.pathname + target.search, { headers: init.headers });
  }) as any;
  const both = await list('paginated=true&limit=200&name=web');
  expect(ids(both.body.rows).sort()).toEqual([id.web!, id.usWeb!].sort());
  expect(both.body).toMatchObject({ total: 2, has_more: false, regions: { asked: ['us-east'], unavailable: [] } });
  expect(ids((await list('name=us-only')).body)).toEqual([id.usOnly!]);
  expect(asked).toEqual(['https://us.example.test web', 'https://us.example.test us-only']);
});

dbTest('a region that lists other names did not filter: its rows are dropped, it is named as missing, and it is asked once', async () => {
  bothRegions();
  const asked: string[] = [];
  const there = as(() => us);
  // A release from before the filter: it does not read `name`.
  globalThis.fetch = (async (url: string, init: any) => {
    const target = new URL(url);
    asked.push(target.searchParams.get('limit')!);
    target.searchParams.delete('name');
    return there.request(target.pathname + target.search, { headers: init.headers });
  }) as any;
  const missing = [{ region: 'us-east', error: 'this region does not filter by name yet' }];
  for (const limit of [1, 200]) {
    // Its newest sandbox is `us-only`, then `web`.
    expect((await list(`paginated=true&limit=${limit}&name=web`)).body, `${limit}`).toMatchObject({ rows: [{ id: id.web }], total: 1, has_more: false, regions: { unavailable: missing } });
    // Now the newest is the one asked for, and only the row under it shows that the region did not filter.
    expect((await list(`paginated=true&limit=${limit}&name=us-only`)).body, `${limit}`).toMatchObject({ rows: [], total: 0, has_more: false, regions: { unavailable: missing } });
  }
  expect(asked).toEqual(['2', '2', '200', '200']);
  const bare = await app.request('/v1/sandboxes?limit=1&name=web');
  expect([ids(await bare.json() as any[]), bare.headers.get('x-pt-unavailable-regions')]).toEqual([[id.web!], 'us-east']);
});

dbTest('reads the row through sandboxes_org_name_uniq, in an org of 20,000 sandboxes', async () => {
  await pg`INSERT INTO sandboxes (id, name, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT 'sbx_lname_' || ${other.slice(-8)} || '_' || g, 'box-' || g, ${other}, ${templateId}, 'archived', 1, 512, 2,
                  now() - g * interval '7 seconds', 'microvm' FROM generate_series(1, 20000) g`;
  await pg.unsafe('ANALYZE sandboxes');
  // The route's WHERE (api/sandboxes.ts GET /) for an org's list with ?name=.
  const where = and(eq(sandboxes.orgId, other), sqlExpr`deleted_at IS NULL`, sqlExpr`true`, sqlExpr`true`, sqlExpr`true`, sqlExpr`true`, sqlExpr`true`,
    eq(sandboxes.name, 'box-19999'), sqlExpr`org_id != ${BUILDER_ORG_ID}`, sqlExpr`(metadata->>'pool') IS DISTINCT FROM 'true'`)!;
  const q = sandboxPage(db, where, 200, 0, true).toSQL();
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  await pg.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg.unsafe(`PREPARE list_name_plan AS ${q.sql}`);
  const [row] = await pg.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE list_name_plan(${args})`) as any[];
  await pg.unsafe('DEALLOCATE list_name_plan');
  await pg.unsafe('RESET plan_cache_mode');
  const plan = row['QUERY PLAN'][0].Plan, used: string[] = [];
  (function walk(n: any) { if (n['Index Name']) used.push(n['Index Name']); (n.Plans ?? []).forEach(walk); })(plan);
  // Once for the page, once for its total.
  expect(used.filter((n) => n === 'sandboxes_org_name_uniq'), JSON.stringify(used)).toHaveLength(2);
  expect(plan['Actual Rows']).toBe(1);
  expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(50);
}, 60_000);
