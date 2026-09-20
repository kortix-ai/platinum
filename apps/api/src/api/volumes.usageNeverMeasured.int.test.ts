// A volume holding 1.5 GiB of real data reported usage_bytes 0 over the public
// API for as long as nothing had sampled it: the usage columns are NOT NULL
// DEFAULT 0, so "never measured" and "empty" were the same response. An
// explicit reconcile then returned the exact number the guest's own df showed.
// The number was never wrong -- it was never taken, and 0 was published in its
// place.
//
// This asserts the whole public path, both shapes: GET /v1/volumes/:id and the
// list, against a real row with real column defaults.
//
// Real Postgres, own fixtures.
// Run: `bun test src/api/volumes.usageNeverMeasured.int.test.ts`
import { expect, afterAll, beforeAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './../test/integration';
import { cleanupOrg, makeOrg } from './../test/factories';
import { volumesRoute } from './volumes';

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
const vols: string[] = [];

const app = new Hono();
app.use('*', async (c: any, next) => { c.set('auth', { orgId: org, role: 'user', apiKeyId: null }); await next(); });
app.route('/v1/volumes', volumesRoute);

const volume = async (name: string, over: Record<string, unknown> = {}) => {
  const id = `vol_usagenull_${crypto.randomUUID().replaceAll('-', '').slice(0, 18)}`;
  vols.push(id);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, state, size_gb, inode_quota)
            VALUES (${id}, ${org}, ${name}, 'shared', 'juicefs', 'available', 2, 100000)`;
  if (Object.keys(over).length) await pg!`UPDATE volumes SET ${pg!(over as any)} WHERE id = ${id}`;
  return id;
};

const get = async (id: string) => (await app.request(`/v1/volumes/${id}`)).json() as Promise<any>;
const listed = async (id: string) => {
  const rows = await (await app.request('/v1/volumes')).json() as any[];
  return rows.find((row) => row.id === id);
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  if (vols.length) await pg`DELETE FROM volumes WHERE id = ANY(${vols})`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a volume that has never been reconciled reports unknown usage, not zero', async () => {
  // Nothing set beyond creation: exactly the row the create path leaves behind.
  const id = await volume('never-sampled');
  const [row] = await pg!`SELECT usage_bytes, usage_reconciled_at FROM volumes WHERE id = ${id}`;
  // The storage is untouched by this change: the column is still 0.
  expect(Number((row as any).usage_bytes)).toBe(0);
  expect((row as any).usage_reconciled_at).toBeNull();

  const body = await get(id);
  expect(body.usage_reconciled_at).toBeNull();
  expect(body.usage_bytes).toBeNull();
  expect(body.usage_inodes).toBeNull();
  expect(body.usage_drift_bytes).toBeNull();
  expect(body.usage_drift_inodes).toBeNull();
});

dbTest('a reconciled volume reports the measured numbers', async () => {
  const id = await volume('sampled', {
    usage_bytes: 1616117760, usage_inodes: 4211,
    usage_drift_bytes: 1616117760, usage_drift_inodes: 4211,
    usage_reconciled_at: new Date('2026-09-20T12:00:00Z'),
    usage_updated_at: new Date('2026-09-20T12:00:00Z'),
  });
  const body = await get(id);
  expect(body.usage_bytes).toBe(1616117760);
  expect(body.usage_inodes).toBe(4211);
  expect(body.usage_drift_bytes).toBe(1616117760);
  expect(body.usage_reconciled_at).toBe('2026-09-20T12:00:00.000Z');
});

dbTest('the list and the single-volume read give the same answer', async () => {
  const unmeasured = await volume('list-never-sampled');
  const measured = await volume('list-sampled', {
    usage_bytes: 8192, usage_inodes: 12,
    usage_reconciled_at: new Date('2026-09-20T12:00:00Z'),
  });
  for (const id of [unmeasured, measured]) {
    expect(await listed(id)).toEqual(await get(id));
  }
  // And the two are genuinely different answers, not both null or both 0.
  expect((await listed(unmeasured)).usage_bytes).toBeNull();
  expect((await listed(measured)).usage_bytes).toBe(8192);
});
