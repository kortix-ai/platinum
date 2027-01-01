// GET /v1/me create_region (createRegion.ts) on real Postgres, with the
// create's own template lookup (templateLookup.ts) and the real org setting
// written by patchOrgOverride: the region it names is the one a real
// region-less create through the real sandboxes router answers with, and an
// org whose default template lives in a region it may not use gets none.
// The decision table itself, without a database: createRegion.test.ts.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from './test/factories';
import { patchOrgOverride } from './config';
import { flushAudit } from './audit';
import { sandboxesRoute } from './api/sandboxes';
import { createRegionsFor } from './createRegion';

let pg: ReturnType<typeof postgres> | null = null;
let A = '', B = '', HOST = '';
const tpls: string[] = [];
const EU_NAME = `cr-eu-${process.pid}`;
const US_NAME = `cr-us-${process.pid}`;

const app = new Hono<{ Variables: { auth: any } }>();
let actor = '';
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: actor, apiKeyId: null, userId: 'u_create_region' });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const auth = (orgId: string) => ({ role: 'org', orgId, apiKeyId: 'key_create_region' }) as any;

async function template(org: string, name: string, region: string): Promise<string> {
  const id = await makeTemplate(pg!, { state: 'ready', hostId: null, region });
  await pg!`UPDATE templates SET org_id = ${org}, name = ${name}, manifest_s3_key = ${`templates/${id}/manifest.json`} WHERE id = ${id}`;
  tpls.push(id);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  A = await makeOrg(pg);
  B = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  await template(A, EU_NAME, 'fr-par');     // pinned to a datacenter of eu-west
  await template(B, US_NAME, 'us-east');
  await patchOrgOverride(A, { set: { defaultTemplate: EU_NAME } }, 'create-region-test');
  await patchOrgOverride(B, { set: { defaultTemplate: US_NAME } }, 'create-region-test');
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit().catch(() => {});
  for (const org of [A, B]) {
    await patchOrgOverride(org, { unset: ['defaultTemplate', 'regions'] }, 'create-region-test').catch(() => {});
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  if (tpls.length) await pg`DELETE FROM templates WHERE id IN ${pg(tpls)}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of [A, B]) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('create_region is the region a real region-less create answers with', async () => {
  const me = await createRegionsFor(auth(A));
  expect(me).toEqual({ create_region: 'eu-west' });
  actor = A;
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2 }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  expect((await res.json() as any).region).toBe(me.create_region);
});

dbTest('a default template in another region: that region once the org may use it, nothing before', async () => {
  // Without the grant a real region-less create of B is refused for exactly the region create_region names
  // once granted: the create path lands it in us-east, the template's region.
  actor = B;
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2 }),
  });
  expect(res.status, await res.clone().text()).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'region_not_enabled', region: 'us-east' });
  // ... so no region to steer to.
  expect(await createRegionsFor(auth(B), { cpRegion: 'eu-west' })).toEqual({});
  await patchOrgOverride(B, { set: { regions: ['us-east'] } }, 'create-region-test');
  expect(await createRegionsFor(auth(B), { cpRegion: 'eu-west' })).toEqual({ create_region: 'us-east' });
});
