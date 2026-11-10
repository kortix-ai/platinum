// topology.json against a real Postgres: the per-template usage counts from
// topologyTemplatesQuery (one grouped read for live_sbx), and host metadata cut
// to what the templates tab reads. Prod 2026-11-09 compared the old and new
// query on the same snapshot (0 rows differ); this pins the new one's answers.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { adminRoute, topologyTemplatesQuery } from './api/admin';
import { adminReadDb } from './adminReadDb';
import { _resetAnalyticsCache } from './analyticsCache';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin_topology', apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let used = '';
let unused = '';
let building = '';
let hostId = '';
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  used = await makeTemplate(pg);
  unused = await makeTemplate(pg);
  building = await makeTemplate(pg, { state: 'building' });
  hostId = await makeHost(pg, { state: 'ready' });
  // used: 2 running + 1 stopped + 1 paused are live; 1 archived and 1 deleted are not.
  const states = ['running', 'running', 'stopped', 'paused', 'archived', 'running'];
  for (const [i, state] of states.entries()) {
    const id = await makeSandbox(pg, { orgId, templateId: used }, { state });
    await pg`UPDATE sandboxes SET created_at = '2026-11-01T00:00:00Z'::timestamptz + make_interval(hours => ${i}) WHERE id = ${id}`;
    if (i === states.length - 1) await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
  }
  await pg`UPDATE hosts SET metadata = ${pg.json({
    templatePresence: {
      templates: [{ name: 'with_rootfs', hasRootfs: true, sizeBytes: 5 }, { name: 'without', hasRootfs: false, sizeBytes: 0 }],
      casChunksBytes: 1024, casChunksCount: 3, kernelPresent: true,
    },
    warmedTemplates: [used],
    diskUsage: { used: 1 },
  })} WHERE id = ${hostId}`;
  _resetAnalyticsCache();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id NOT IN (SELECT id FROM sandboxes)`;
  await pg`DELETE FROM templates WHERE id IN (${used}, ${unused}, ${building})`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('live, lifetime and last-used counts per template', async () => {
  const rows = (await adminReadDb().execute(topologyTemplatesQuery())) as any[];
  const by = new Map(rows.map((r) => [r.id, r]));
  expect(by.get(used)).toMatchObject({ live_sbx: 4, total_sbx: 6 });
  expect(new Date(by.get(used).last_used_at).toISOString()).toBe('2026-11-01T05:00:00.000Z');
  expect(by.get(unused)).toMatchObject({ live_sbx: 0, total_sbx: 0, last_used_at: null });
  // building templates are listed too, as before.
  expect(by.get(building)).toMatchObject({ live_sbx: 0, total_sbx: 0 });
});

dbTest('GET topology.json serves the counts and the trimmed host metadata', async () => {
  const res = await app.request('/a/topology.json');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.templates.find((t: any) => t.id === used)).toMatchObject({ liveSbx: 4, totalSbx: 6 });
  const host = body.hosts.find((h: any) => h.id === hostId);
  expect(host.metadata).toEqual({
    templatePresence: { templates: [{ name: 'with_rootfs', hasRootfs: true }], kernelPresent: true, casChunksBytes: 1024, casChunksCount: 3 },
    warmedTemplates: [used],
  });
});
