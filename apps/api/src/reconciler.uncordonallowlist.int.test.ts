// The auto-uncordon clears ONLY the cordons the reconciler places itself.
//
// It used to be a deny-list (never clear cgroup_isolation, host_reset,
// probation, edge_down), so every other reason was cleared by default within one
// pass on any host with healthy disk and no recent failures. That includes an
// operator's cordon: there is no cordon route, only /uncordon, so an operator
// cordons by writing the metadata keys, and the next pass undid it. Seen on the
// bench 2026-10-14: a host cordoned by hand with reason "retired_for_epyc8" was
// "recovered → returned to scheduling" about a minute later and took half of the
// next run's sandboxes.
//
// Real Postgres, own fixtures, drives the REAL cordonUnhealthyHosts().

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { cordonUnhealthyHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const mine: string[] = [];

/** A healthy ready host (no boots, no failures, no disk report) cordoned for `reason`. */
async function cordonedHost(reason: string | null): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  mine.push(id);
  const keys: Record<string, string> = { cordoned: 'true', cordonedAt: new Date().toISOString() };
  if (reason !== null) keys.cordonReason = reason;
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || ${pg!.json(keys)} WHERE id = ${id}`;
  return id;
}

async function stillCordoned(id: string): Promise<boolean> {
  const r = await pg!`SELECT COALESCE(metadata->>'cordoned', '') AS c FROM hosts WHERE id = ${id}`;
  return r[0]!.c === 'true';
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});
afterAll(async () => {
  if (!pg) return;
  if (mine.length) {
    await pg`DELETE FROM host_events WHERE host_id = ANY(${pg.array(mine)})`;
    await pg`DELETE FROM hosts WHERE id = ANY(${pg.array(mine)})`;
  }
  await pg.end();
});

describe('the reconciler lifts its own health cordons once the host is healthy', () => {
  for (const reason of ['slow_boot', 'disk_pressure', 'boot_health']) {
    dbTest(`${reason} is lifted`, async () => {
      const id = await cordonedHost(reason);
      await cordonUnhealthyHosts();
      expect(await stillCordoned(id)).toBe(false);
    });
  }
  dbTest('a legacy cordon with no reason is lifted (unchanged behaviour)', async () => {
    const id = await cordonedHost(null);
    await cordonUnhealthyHosts();
    expect(await stillCordoned(id)).toBe(false);
  });
});

describe('every other cordon stays: health it can measure says nothing about why the host was cordoned', () => {
  dbTest("an operator's cordon survives the pass (the bug)", async () => {
    const id = await cordonedHost('retired_for_epyc8');
    await cordonUnhealthyHosts();
    expect(await stillCordoned(id)).toBe(true);
  });
  dbTest('a reason this file has never heard of survives the pass (safe by default)', async () => {
    const id = await cordonedHost('some_future_subsystem');
    await cordonUnhealthyHosts();
    expect(await stillCordoned(id)).toBe(true);
  });
  for (const reason of ['cgroup_isolation', 'host_reset', 'probation', 'edge_down']) {
    dbTest(`${reason} survives the pass (as before)`, async () => {
      const id = await cordonedHost(reason);
      await cordonUnhealthyHosts();
      expect(await stillCordoned(id)).toBe(true);
    });
  }
});
