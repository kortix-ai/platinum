// A disk-pressure cordon must not switch off the one pass that relieves it.
//
// cordonUnhealthyHosts() cordons a host at >90% disk and only lifts it below
// 82%. rebalanceFleet() excluded EVERY cordoned host from both ends, so the
// moment the full host crossed 90% the rebalancer stopped pulling from it. On
// prod 2026-09-16 node .122 was being levelled (89% -> 71%, two moves a batch)
// when it crossed 90% at 18:59:45; the next cycle saw one participant and
// returned "need 2+ healthy hosts". Nothing but CAS eviction and customer
// deletes was left to get it back under 82%.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { cordonUnhealthyHosts, rebalanceFleet } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
let sbxId = '';
const FULL = 'host_cordrebal_full_test';
const EMPTY = 'host_cordrebal_empty_test';
const VOL = 'vol_cordrebal_test';

async function seedHost(p: any, id: string, usedPct: number, extra: Record<string, unknown> = {}) {
  const total = 1_000_000_000_000;
  const avail = Math.round(total * (1 - usedPct / 100));
  await p`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                             family, last_heartbeat, created_at, metadata)
          VALUES (${id}, 'test-dc', 'tz', '203.0.113.96', 'ready', 8, 16384, 1000,
                  'test-family-test-dc', now(), now(),
                  ${p.json({ diskUsage: { fsTotalBytes: total, fsAvailBytes: avail }, ...extra })})
          ON CONFLICT (id) DO UPDATE SET metadata = EXCLUDED.metadata, last_heartbeat = now(), state = 'ready'`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // This drives the real reconciler passes, which read the whole hosts table.
  const others = await pg`SELECT 1 FROM hosts WHERE state IN ('ready','draining') AND id NOT IN (${FULL}, ${EMPTY}) LIMIT 1`;
  if (others.length) throw new Error('rebalance.cordon.int.test needs a database with no other live hosts');
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any, {});
  await seedHost(pg, FULL, 91);
  await seedHost(pg, EMPTY, 60);
  sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET snap_refs_rootfs_key = 'r', snap_refs_mem_key = 'm',
                                snap_refs_descriptor_key = 'd', snap_refs_sidecar_key = 's',
                                snap_refs_bucket = 'b', snap_refs_descriptor_etag = 'e',
                                snap_refs_generation = 'g1'
            WHERE id = ${sbxId}`;
  // An attached local volume makes migrateSandbox refuse BEFORE it enqueues
  // anything, so the pass exercises its whole decision with no host agent.
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, host_id, size_gb, state, attached_to)
           VALUES (${VOL}, ${orgId}, 'cordrebal', 'local', 'local', ${FULL}, 1, 'attached', ${sbxId})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await pg`DELETE FROM host_events WHERE host_id IN (${FULL}, ${EMPTY})`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${FULL}, ${EMPTY})`;
  await pg`DELETE FROM sandboxes WHERE host_id IN (${FULL}, ${EMPTY})`;
  if (orgId) await cleanupOrg(pg as any, orgId);
  await pg`DELETE FROM hosts WHERE id IN (${FULL}, ${EMPTY})`;
  await pg.end();
});

describe('a host cordoned for disk pressure', () => {
  dbTest('is cordoned at >90%', async () => {
    await cordonUnhealthyHosts();
    const [h] = await pg!`SELECT metadata->>'cordoned' AS c, metadata->>'cordonReason' AS r FROM hosts WHERE id = ${FULL}`;
    expect(h.c).toBe('true');
    expect(h.r).toBe('disk_pressure');
  });

  dbTest('is still drained by the rebalancer', async () => {
    const res = await rebalanceFleet();
    expect(res.source).toBe(FULL);
    expect(res.target).toBe(EMPTY);
  });

  dbTest('is never chosen as a target', async () => {
    // Flip the gradient: the cordoned host is now the emptiest. It must not
    // receive, whatever its disk says.
    await seedHost(pg, FULL, 20, { cordoned: 'true', cordonReason: 'disk_pressure' });
    await seedHost(pg, EMPTY, 80);
    const res = await rebalanceFleet();
    expect(res.moved).toBe(0);
    expect(res.target).not.toBe(FULL);
  });

  dbTest('other cordon reasons stay out of the rebalancer entirely', async () => {
    await seedHost(pg, FULL, 91, { cordoned: 'true', cordonReason: 'host_reset' });
    await seedHost(pg, EMPTY, 60);
    const res = await rebalanceFleet();
    expect(res.source).toBeUndefined();
    expect(res.moved).toBe(0);
  });
});
