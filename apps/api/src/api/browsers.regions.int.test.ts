// GET /v1/browsers merged across regions, with this region's rows read by the real listBrowsers
// from real Postgres. browsers.regions.test.ts covers the merge with the service faked; this pins
// the one thing it cannot: that the SQL orders a region's rows by the same key the merge sorts on.
//
// The merge (regionFanout.ts mergeRows) sorts by the created_at reads show, milliseconds, then by
// id. Postgres keeps microseconds. Each page re-reads this region's prefix up to offset+limit, so
// if two rows share a millisecond and their id order disagrees with their microsecond order, a page
// boundary between them shows one twice and the other never.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';

// us-east answers over HTTP with one browser older than both of this region's.
const OLDER_US = { id: `brw_${ulid()}U`, created_at: '2025-12-31T00:00:00.000Z' };
const us = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get('limit') ?? 50), offset = Number(url.searchParams.get('offset') ?? 0);
  const rows = [OLDER_US].slice(offset, offset + limit);
  return Response.json({ rows, total: 1, has_more: offset + rows.length < 1 });
} });

const config = await import('../config');
mock.module('../config', () => ({
  ...config,
  browsersEnabled: () => true,
  orgGrantedRegions: () => ['eu-west', 'us-east'],
  orgMayUseRegion: () => true,
  cfgJson: (key: string) => key === config.K.REGIONS ? {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: us.url.origin },
  } : config.cfgJson(key),
}));
const regions = await import('../regions');
mock.module('../regions', () => ({ ...regions, myDatacenters: () => ['eu-west'] }));
mock.module('../audit', () => ({ audit: async () => {}, auditRaw: async () => {} }));

const { browsersRoute } = await import('./browsers');

const pg = intPg(2);
let orgId = '';
// Two browsers in one millisecond. By microsecond the "A" one is newer; by id the "B" one sorts
// first, and the merge (milliseconds, then id) puts B first.
const stem = `brw_${ulid()}`;
const A = `${stem}A`, B = `${stem}B`;
beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  await pg`INSERT INTO browsers (id, org_id, created_at) VALUES
    (${A}, ${orgId}, '2026-01-01T00:00:00.000900Z'),
    (${B}, ${orgId}, '2026-01-01T00:00:00.000100Z')`;
});
afterAll(async () => {
  us.stop(true);
  if (DB_READY) {
    await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId, role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);
const page = async (query: string) => {
  const res = await app.request(`https://eu.example.test/v1/browsers${query}`, { headers: { authorization: 'Bearer pt_live_fixture' } });
  expect(res.status).toBe(200);
  return await res.json() as { rows: Array<{ id: string }>; total: number; has_more: boolean };
};

dbTest('paging the merged list one row at a time shows every browser exactly once, in the merged order', async () => {
  const whole = await page('?limit=10');
  expect(whole.rows.map((r) => r.id)).toEqual([B, A, OLDER_US.id]);
  expect(whole.total).toBe(3);

  const seen: string[] = [];
  const more: boolean[] = [];
  for (let offset = 0; offset < 3; offset++) {
    const body = await page(`?limit=1&offset=${offset}`);
    seen.push(...body.rows.map((r) => r.id));
    more.push(body.has_more);
  }
  expect(seen).toEqual([B, A, OLDER_US.id]);
  expect(more).toEqual([true, true, false]);
});

dbTest('a region read on its own (?regions=local) keeps the same order', async () => {
  const body = await page('?regions=local&limit=10');
  expect(body.rows.map((r) => r.id)).toEqual([B, A]);
  const firstOnly = await page('?regions=local&limit=1&offset=1');
  expect(firstOnly.rows.map((r) => r.id)).toEqual([A]);
});
