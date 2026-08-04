// Host telemetry ingest must survive a poisoned neighbour.
//
// `POST /internal/hosts/:id/heartbeat` folds every sandbox in the batch into ONE
// UPDATE (api/hosts.ts). That statement reads back values the tenant can write:
// `metadata` is caller-supplied on `POST /v1/sandboxes` and the reserved-key
// strip only removes pool/maintenance/vmDisk, so a sandbox can be born holding
// `res.memLimitBytes = "abc"`.
//
// A bare `(metadata->'res'->>'memLimitBytes')::bigint` in that statement makes
// one such row abort the WHOLE update — so a single tenant silently blanks
// `res`, `vmDisk` AND `agent.{ready,misses}` for every other sandbox on the same
// host. The agent counter is the phantom reaper's input, so this is not merely a
// cosmetic telemetry loss. The route `.catch()`es and still returns 200, so it
// fails silently.
//
// The read-back exists to carry a static limit forward when a pre-field
// host-agent omits it. COALESCE short-circuits, so the poisoned path is ONLY
// reachable while old host-agents are still reporting — i.e. precisely during a
// rollout, which is exactly when you least want fleet-wide telemetry loss.
//
// Run: bun test src/hostStats.poison.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { hostsRoute } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', POISONED = '', INNOCENT = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);

/**
 * Heartbeat carrying res stats for both sandboxes. `memLimitBytes` is
 * deliberately OMITTED — that is what an older host-agent sends, and it is the
 * only case that reaches the metadata read-back.
 */
async function beat(): Promise<number> {
  const res = await app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({
      vms: [],
      sandboxResStats: [
        { sandboxId: POISONED, cpuUsageUsec: 1_000_000, memCurrentBytes: 111_000_000 },
        { sandboxId: INNOCENT, cpuUsageUsec: 2_000_000, memCurrentBytes: 222_000_000 },
      ],
      sandboxDiskStats: [
        { sandboxId: INNOCENT, totalBytes: 1_000_000_000, availBytes: 400_000_000, usedPct: 60 },
      ],
      sandboxAgentReady: [{ sandboxId: INNOCENT, ready: true }],
    }),
  });
  return res.status;
}

const metaOf = async (id: string): Promise<any> => {
  const [r] = (await pg!`SELECT metadata FROM sandboxes WHERE id = ${id}`) as any[];
  return r?.metadata ?? {};
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  POISONED = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  INNOCENT = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of [POISONED, INNOCENT]) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch((e) => console.warn('[hostStats.poison] cleanup:', e?.message));
  await pg.end();
});

dbTest('a tenant-poisoned memLimitBytes cannot blank its neighbours telemetry', async () => {
  // Exactly what a create body can persist today.
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ res: { memLimitBytes: 'abc' } })}::jsonb
             WHERE id = ${POISONED}`;

  expect(await beat()).toBe(200);

  // The innocent neighbour must still get everything the beat carried.
  const innocent = await metaOf(INNOCENT);
  expect(innocent.res, 'res must land for the innocent sandbox').toBeDefined();
  expect(innocent.res.memCurrentBytes).toBe(222_000_000);
  expect(innocent.res.cpuUsageUsec).toBe(2_000_000);
  expect(innocent.vmDisk, 'vmDisk must land').toBeDefined();
  expect(innocent.vmDisk.usedPct).toBe(60);
  // agent.misses is the phantom reaper's input — the costliest thing to lose.
  expect(innocent.agent, 'agent liveness must land').toBeDefined();
  expect(innocent.agent.ready).toBe(true);
  expect(innocent.agent.misses).toBe(0);

  // The poisoned row itself still ingests; the unusable value just degrades to
  // null rather than taking the statement down with it.
  const poisoned = await metaOf(POISONED);
  expect(poisoned.res?.memCurrentBytes).toBe(111_000_000);
  expect(poisoned.res?.memLimitBytes ?? null).toBeNull();
});

dbTest('a well-formed carried-forward limit still survives a beat without one', async () => {
  // The guard must not break the feature it protects: a real limit already in
  // the row is carried forward when the host-agent omits it.
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ res: { memLimitBytes: 4563402752 } })}::jsonb
             WHERE id = ${INNOCENT}`;

  expect(await beat()).toBe(200);

  const innocent = await metaOf(INNOCENT);
  expect(innocent.res.memLimitBytes).toBe(4563402752);
  expect(innocent.res.memCurrentBytes).toBe(222_000_000);
});
