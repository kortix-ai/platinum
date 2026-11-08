// Real PostgreSQL create route: bounded host metadata must preserve policy enforcement.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { loadConfig } from '../config';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let org = '', host = '', template = '';
const metadata = { cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true',
  snapshotTemplates: [{ name: 'unselected-warm-snapshot' }], unrelatedInventory: 'x'.repeat(16384) };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const create = (network?: { allow_out: string[] }) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template, cpu: 1, ram_mb: 512, disk_gb: 2,
    ...(network ? { network, allow_internet_access: false } : {}) }),
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 1_000_000_000);
  host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 32, ram_total_mb = 32768, disk_total_gb = 500,
    metadata = ${pg.json({ volChunkV: 3, ...metadata, netPolicyV: 2 })} WHERE id = ${host}`;
  template = await makeTemplate(pg, { state: 'ready', hostId: host });
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM templates WHERE id = ${template}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
  } finally { await pg.end(); }
});

dbTest('a capable host keeps the requested domain policy despite unrelated heartbeat inventory', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...metadata, netPolicyV: 2 })} WHERE id = ${host}`;
  const response = await create({ allow_out: ['example.com'] });
  expect(response.status, await response.clone().text()).toBe(201);
  const id = (await response.json() as any).id;
  const [sandbox] = await pg!`SELECT host_id, metadata FROM sandboxes WHERE id = ${id} AND org_id = ${org}`;
  expect(sandbox.host_id).toBe(host);
  expect(sandbox.metadata.network.domains).toEqual(['example.com']);
  const [command] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.create'`;
  expect(command.payload.egress.domains).toEqual(['example.com']);
});

dbTest('a host without domain-policy support refuses creation without leaking a row, command or capacity', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...metadata, netPolicyV: 0 })} WHERE id = ${host}`;
  const before = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb,
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM host_commands WHERE host_id = ${host}) AS commands FROM hosts WHERE id = ${host}`;
  const response = await create({ allow_out: ['example.com'] });
  expect(response.status, await response.clone().text()).toBe(503);
  expect((await response.json() as any).code).toBe('network_policy_unsupported');
  const after = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb,
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM host_commands WHERE host_id = ${host}) AS commands FROM hosts WHERE id = ${host}`;
  expect([...after]).toEqual([...before]);
});

dbTest('the same legacy host still accepts creation when no policy was requested', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...metadata, netPolicyV: 0 })} WHERE id = ${host}`;
  const response = await create();
  expect(response.status, await response.clone().text()).toBe(201);
  const id = (await response.json() as any).id;
  const [sandbox] = await pg!`SELECT host_id FROM sandboxes WHERE id = ${id} AND org_id = ${org}`;
  expect(sandbox.host_id).toBe(host);
});
