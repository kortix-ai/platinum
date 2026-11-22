import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { db, url } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { readGeo, type GeoReport } from '../adminGeo';
import { geoWeekFixture } from '../test/geoFixture';
import { DB_READY, dbTest, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { adminGeoRoute, geoIngestRoute } from './adminGeo';

// Weeks of 1999 belong to this file alone: no real push names them. Removed before and after.
const W1 = geoWeekFixture('1999-W01', '1999-01-04', { complete: true });
const W2 = geoWeekFixture('1999-W02', '1999-01-11', { complete: true });
const W3 = geoWeekFixture('1999-W03', '1999-01-18', { complete: false });
const TOKEN = 'geo-int-test-token-'.padEnd(40, 'x');
const disposable = isDisposableTestDatabaseUrl(url) && !GLOBAL_DB_IS_SEPARATE;
const pg = intPg(1);
let savedToken: string | undefined;

const ingest = new Hono().route('/v1/geo', geoIngestRoute);
const admin = (role: AuthCtx['role']) => {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', { role, userId: 'u_geo_admin', orgId: 'o_geo', apiKeyId: null } as AuthCtx); await next(); });
  return app.route('/internal/admin', adminGeoRoute);
};
const push = (body: unknown, auth = `Bearer ${TOKEN}`, ip = '203.0.113.7') => ingest.request('/v1/geo/weekly', {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', authorization: auth, 'x-forwarded-for': ip },
});
const ours = (r: GeoReport) => r.weeks.filter((w) => w.week.startsWith('1999-'));

beforeAll(async () => {
  if (!DB_READY) return;
  expect(disposable).toBe(true);
  savedToken = process.env.PT_GEO_INGEST_TOKEN;
  await pg`DELETE FROM geo_weekly WHERE week LIKE '1999-%'`;
});
afterAll(async () => {
  if (!DB_READY) return;
  if (savedToken === undefined) delete process.env.PT_GEO_INGEST_TOKEN; else process.env.PT_GEO_INGEST_TOKEN = savedToken;
  await pg`DELETE FROM geo_weekly WHERE week LIKE '1999-%'`;
  await pg.end();
});

dbTest('the push route is off without a token, and refuses a wrong one before touching the table', async () => {
  delete process.env.PT_GEO_INGEST_TOKEN;
  expect((await push({ weeks: [W1] })).status).toBe(404);
  process.env.PT_GEO_INGEST_TOKEN = 'too-short';
  expect((await push({ weeks: [W1] })).status).toBe(404);
  process.env.PT_GEO_INGEST_TOKEN = TOKEN;
  expect((await push({ weeks: [W1] }, 'Bearer wrong-token-of-a-good-length-000000000')).status).toBe(401);
  expect((await push({ weeks: [W1] }, '')).status).toBe(401);
  expect(ours(await readGeo(db))).toEqual([]);
});

dbTest('a push stores each week; a second push of a week replaces it; the read is oldest first', async () => {
  process.env.PT_GEO_INGEST_TOKEN = TOKEN;
  let res = await push({ weeks: [W2, W1] });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ stored: 2, weeks: ['1999-W02', '1999-W01'] });

  const moved = { ...W2, search: { ...W2.search, nonbrand_impressions: 99 } };
  res = await push({ weeks: [moved, W3] });
  expect(res.status).toBe(200);

  const r = ours(await readGeo(db));
  expect(r.map((w) => [w.week, w.complete, w.source])).toEqual([['1999-W01', true, 'ingest'], ['1999-W02', true, 'ingest'], ['1999-W03', false, 'ingest']]);
  expect(r[1].search.nonbrand_impressions).toBe(99);
  expect(r[0].ai.engines.anthropic).toEqual(W1.ai.engines.anthropic);
  expect(r[0].pages.not_indexed).toEqual(W1.pages.not_indexed);
  const rows = await pg`SELECT week, starts_on::text AS starts_on FROM geo_weekly WHERE week LIKE '1999-%' ORDER BY week`;
  expect(rows.map((x) => [x.week, x.starts_on])).toEqual([['1999-W01', '1999-01-04'], ['1999-W02', '1999-01-11'], ['1999-W03', '1999-01-18']]);
  const audits = await pg`SELECT actor_type, metadata FROM audit_events WHERE action = 'geo.weeks_pushed' AND resource_id = '1999-W02,1999-W03'
                           ORDER BY created_at DESC LIMIT 1`;
  expect(audits.map((a) => [a.actor_type, (a.metadata as { weeks: string[] }).weeks])).toEqual([['system', ['1999-W02', '1999-W03']]]);
});

dbTest('a malformed push is refused whole: nothing of it is stored', async () => {
  process.env.PT_GEO_INGEST_TOKEN = TOKEN;
  const before = ours(await readGeo(db)).length;
  const bad = { ...W1, week: '1999-W04', from: '1999-01-04' };   // the week does not start on that Monday
  const res = await push({ weeks: [geoWeekFixture('1999-W05', '1999-02-01'), bad] });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_geo_weeks');
  expect((await push('not json', `Bearer ${TOKEN}`)).status).toBe(400);
  expect(ours(await readGeo(db)).length).toBe(before);
});

dbTest('the panel read answers admins only; an admin can correct and delete a week', async () => {
  expect((await admin('org').request('/internal/admin/geo.json')).status).toBe(403);
  expect((await admin('org').request('/internal/admin/geo/weeks', { method: 'PUT', body: JSON.stringify({ weeks: [W1] }) })).status).toBe(403);

  const res = await admin('admin').request('/internal/admin/geo.json');
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json() as GeoReport;
  expect(ours(body).map((w) => w.week)).toEqual(['1999-W01', '1999-W02', '1999-W03']);
  expect(typeof body.updated_at).toBe('string');

  const fixed = { ...W3, complete: true };
  const put = await admin('admin').request('/internal/admin/geo/weeks', {
    method: 'PUT', body: JSON.stringify({ weeks: [fixed] }), headers: { 'content-type': 'application/json' },
  });
  expect(put.status).toBe(200);
  let r = ours(await readGeo(db));
  expect(r[2].complete).toBe(true);
  expect(r[2].source).toBe('admin:u_geo_admin');

  expect((await admin('admin').request('/internal/admin/geo/weeks/1999-W02', { method: 'DELETE' })).status).toBe(200);
  expect((await admin('admin').request('/internal/admin/geo/weeks/1999-W02', { method: 'DELETE' })).status).toBe(404);
  expect((await admin('admin').request('/internal/admin/geo/weeks/junk', { method: 'DELETE' })).status).toBe(400);
  r = ours(await readGeo(db));
  expect(r.map((w) => w.week)).toEqual(['1999-W01', '1999-W03']);
});
