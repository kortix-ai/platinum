// A per-sandbox spend cap (max_cost_usd): the reaper stops a running sandbox whose own usage
// reached its cap, /start and /resume answer 402 sandbox_budget_exhausted while it is over,
// and PATCH raises or clears the cap. A sandbox under its cap, or with none, is left alone.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { noteOrgCap, reapSandboxBudgets, spentMicros, treeSpentMicros } from './sandboxBudget';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let seq = 0;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const call = (method: string, path: string, body?: unknown) => app.request(`/v1/sandboxes/${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** A sandbox in `state` with `maxCostMicros`, created an hour ago, and `spent` micro-dollars of request usage (a raw row no compaction cut applies to). */
async function box(state: 'running' | 'stopped', maxCostMicros: number | null, spent: number) {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state });
  const n = seq++;
  await pg!`UPDATE sandboxes SET max_cost_micros = ${maxCostMicros}, vsock_cid = ${720_000 + n},
      internal_ip = ${`10.45.${Math.floor(n / 200)}.${10 + (n % 200)}`}, cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      created_at = now() - interval '1 hour', started_at = now() - interval '1 hour'
    WHERE id = ${id}`;
  if (spent > 0) {
    await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
      VALUES (${`be_budget_${process.pid}_${n}`}, ${orgId}, ${id}, 'sandbox.requests', 'requests', ${spent}, 1, now() - interval '30 minutes')`;
  }
  return id;
}

const stops = async (id: string) =>
  (await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'` as any[]).length;
const state = async (id: string) => ((await pg!`SELECT state FROM sandboxes WHERE id = ${id}` as any[])[0] as any)?.state;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0, region = 'test-dc',
    public_ip = '127.0.0.1', proxy_reachable = true, last_heartbeat = now() WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
});

describe('per-sandbox spend cap', () => {
  dbTest('spend is read from the sandbox own usage since it was created', async () => {
    const id = await box('running', null, 1_234_567);
    expect(await spentMicros(orgId, id, new Date(Date.now() - 3_600_000))).toBe(1_234_567);
  });

  dbTest('the reaper stops a running sandbox at its cap and leaves the others alone', async () => {
    const over = await box('running', 1_000_000, 1_500_000);
    const under = await box('running', 2_000_000, 1_500_000);
    const uncapped = await box('running', null, 9_000_000);
    await reapSandboxBudgets();
    expect(await stops(over)).toBe(1);
    expect(await state(over)).toBe('stopping');
    expect(await stops(under)).toBe(0);
    expect(await stops(uncapped)).toBe(0);
    expect(await state(under)).toBe('running');
    // A second pass does not stop it twice.
    await reapSandboxBudgets();
    expect(await stops(over)).toBe(1);
  });

  dbTest('start and resume answer 402 while the sandbox is over its cap', async () => {
    const id = await box('stopped', 1_000_000, 1_500_000);
    for (const verb of ['start', 'resume']) {
      const res = await call('POST', `${id}/${verb}`);
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ code: 'sandbox_budget_exhausted', max_cost_usd: 1, spent_usd: 1.5 });
    }
    expect(await state(id)).toBe('stopped');
  });

  dbTest('PATCH raises, clears and validates the cap; create takes it; GET shows it', async () => {
    const id = await box('stopped', 1_000_000, 1_500_000);
    let res = await call('PATCH', id, { max_cost_usd: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_max_cost' });
    res = await call('PATCH', id, { max_cost_usd: 5 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ max_cost_usd: 5 });
    expect(Number(((await pg!`SELECT max_cost_micros FROM sandboxes WHERE id = ${id}`) as any[])[0].max_cost_micros)).toBe(5_000_000);
    // Under the raised cap the start is no longer refused for the budget.
    res = await call('POST', `${id}/start`);
    expect((await res.json() as any).code).not.toBe('sandbox_budget_exhausted');
    res = await call('PATCH', id, { max_cost_usd: null });
    expect(await res.json()).toMatchObject({ max_cost_usd: null });
  });

  // ── a cap covers the sandbox's tree ────────────────────────────────────────
  const child = async (parentId: string, st: 'running' | 'stopped', cap: number | null, spent: number) => {
    const id = await box(st, cap, spent);
    await pg!`UPDATE sandboxes SET parent_id = ${parentId} WHERE id = ${id}`;
    return id;
  };

  dbTest('a tree spends what its members spend: parent, child and grandchild', async () => {
    const root = await box('running', null, 100_000);
    const kid = await child(root, 'running', null, 200_000);
    await child(kid, 'stopped', null, 300_000);
    const other = await box('running', null, 5_000_000); // not in the tree
    expect(await treeSpentMicros(orgId, root, new Date(Date.now() - 2 * 3_600_000))).toBe(600_000);
    expect(await treeSpentMicros(orgId, kid, new Date(Date.now() - 2 * 3_600_000))).toBe(500_000);
    expect(await treeSpentMicros(orgId, other, new Date(Date.now() - 2 * 3_600_000))).toBe(5_000_000);
  });

  dbTest('a parent under its own cap is stopped with its children when their spend fills it', async () => {
    const root = await box('running', 1_000_000, 400_000);
    const kid = await child(root, 'running', null, 700_000);
    const idle = await child(root, 'stopped', null, 0);
    noteOrgCap(orgId);
    await reapSandboxBudgets();
    expect(await stops(root)).toBe(1);
    expect(await stops(kid)).toBe(1);
    expect(await stops(idle)).toBe(0); // not running: nothing to stop
  });

  dbTest('a child of a capped tree cannot start, and the tree cannot grow, once the cap is reached', async () => {
    const root = await box('stopped', 1_000_000, 600_000);
    const kid = await child(root, 'stopped', null, 500_000);
    noteOrgCap(orgId);
    let res = await call('POST', `${kid}/start`);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'sandbox_budget_exhausted', budget_sandbox_id: root, max_cost_usd: 1, spent_usd: 1.1 });
    res = await app.request('/v1/sandboxes', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: templateId, parent_id: root }),
    });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'sandbox_budget_exhausted', budget_sandbox_id: root });
    // Raising the cap on the parent lets the child start.
    res = await call('PATCH', root, { max_cost_usd: 10 });
    expect(res.status).toBe(200);
    res = await call('POST', `${kid}/start`);
    expect((await res.json() as any).code).not.toBe('sandbox_budget_exhausted');
  });

  dbTest('a child under an uncapped root is only held by its own cap', async () => {
    const root = await box('stopped', null, 9_000_000);
    const free = await child(root, 'stopped', null, 9_000_000);
    const capped = await child(root, 'stopped', 1_000_000, 1_500_000);
    noteOrgCap(orgId);
    let res = await call('POST', `${free}/start`);
    expect((await res.json() as any).code).not.toBe('sandbox_budget_exhausted');
    res = await call('POST', `${capped}/start`);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ budget_sandbox_id: capped });
  });
});
