// ROWS THAT A SECOND REGION READS MUST SAY WHERE THEY LIVE.
//
// Two rows were written without the column a regional control plane routes by,
// both found by the EU/US parity run on prod (2026-10-04):
//
//   - A fork or clone row had region NULL. The serializer answered region: null
//     and pointed api_url at the home apex, and the home control plane, unable
//     to prove where the box lives, refused GET and DELETE with 503
//     region_unavailable: a US fork could not be deleted and kept billing.
//   - A derived (stateful-capture) template had manifest_s3_bucket NULL. On the
//     us-east control plane that read as "lives in my bucket", the create was
//     placed, and the host failed at start reading a manifest that was in EU.
//
// Driven against real Postgres: the fork/clone insert's region expression, and
// the derive route's row as the database stores it.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { templatesRoute } from './templates';
import { childRegion } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', PARENT = '';
const CHILD_NAME = `derived-bucket-int-${process.pid}`;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/templates', templatesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'us-east' });
  PARENT = await makeTemplate(pg, { state: 'ready', region: 'us-east' });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`prod/templates/${PARENT}/manifest.json`},
                                manifest_s3_bucket = 'platinum-prod-us' WHERE id = ${PARENT}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

const regionOf = async (src: { hostId: string | null; region: string | null }) => {
  const rows = await db.execute(sql`SELECT ${childRegion(src)} AS region`) as Array<{ region: string | null }>;
  return rows[0]?.region ?? null;
};

dbTest('a fork or clone lives in its host\'s region, whatever the source row says', async () => {
  expect(await regionOf({ hostId: HOST, region: null })).toBe('us-east');
  expect(await regionOf({ hostId: HOST, region: 'stale-dc' })).toBe('us-east');
});

dbTest('with its host row gone, a child keeps the source sandbox\'s region', async () => {
  expect(await regionOf({ hostId: 'host_missing_int', region: 'us-east' })).toBe('us-east');
  expect(await regionOf({ hostId: null, region: null })).toBeNull();
});

dbTest('a derived template records its parent\'s bucket and region', async () => {
  const res = await app.request(`/v1/templates/${PARENT}/derive`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: CHILD_NAME }),
  });
  expect(res.status).toBe(201);
  const { id } = await res.json() as { id: string };
  const [child] = await pg!`SELECT manifest_s3_key, manifest_s3_bucket, region FROM templates WHERE id = ${id}`;
  expect(child.manifest_s3_key).toBe(`prod/templates/${PARENT}/manifest.json`);
  expect(child.manifest_s3_bucket).toBe('platinum-prod-us');
  expect(child.region).toBe('us-east');
});
