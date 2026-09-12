// `{"error":"no capacity"}` is the only thing a caller ever sees when the
// scheduler finds nothing, and it is actively misleading for the exclusions
// that are not about capacity at all.
//
// Measured on a two-host rig: one host was cordoned `edge_down` because the
// edge probe used an address this control plane could not reach. The machine
// was healthy, idle and completely unschedulable, and every create answered
// "no capacity" — with nothing anywhere naming the cordon or its reason.
//
// Real Postgres, own fixtures, drives the REAL placementExclusions().
// Run: `bun test src/scheduler.placementexclusions.int.test.ts`
import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { placementExclusions } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const mine: string[] = [];

const host = async (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const id = await makeHost(pg!, { state: 'ready', region: 'wsg-excl-dc' });
  mine.push(id);
  await pg!`UPDATE hosts SET metadata = ${pg!.json(metadata as any)},
                             cpu_total = 8,
                             proxy_reachable = ${(extra.proxyReachable ?? true) as boolean}
             WHERE id = ${id}`;
  return id;
};

const reasonFor = async (id: string) => {
  const rows = await placementExclusions('wsg-excl-dc');
  return rows.find((r) => r.host_id === id)?.reason ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

afterAll(async () => {
  if (!pg) return;
  if (mine.length) await pg`DELETE FROM hosts WHERE id = ANY(${mine})`;
  await pg.end();
});

describe('placement exclusions name the reason', () => {
  dbTest('a cordon reports the reason that was recorded with it', async () => {
    const id = await host({ cordoned: 'true', cordonReason: 'edge_down', cpu_used_pct: 1 });
    expect(await reasonFor(id)).toBe('cordoned:edge_down');
  });

  dbTest('a cordon with no recorded reason still says it is cordoned', async () => {
    const id = await host({ cordoned: 'true', cpu_used_pct: 1 });
    expect(await reasonFor(id)).toBe('cordoned:unspecified');
  });

  dbTest('an unreachable host is named as unreachable, not as full', async () => {
    const id = await host({ cpu_used_pct: 1 }, { proxyReachable: false });
    expect(await reasonFor(id)).toBe('control_plane_cannot_reach_host_rpc');
  });

  dbTest('a genuinely saturated host still says so', async () => {
    const cpu = await host({ cpu_used_pct: 99 });
    expect(await reasonFor(cpu)).toBe('cpu_saturated');
    const disk = await host({ cpu_used_pct: 1, diskUsage: { fsTotalBytes: 100, fsAvailBytes: 1 } });
    expect(await reasonFor(disk)).toBe('disk_saturated');
    const load = await host({ cpu_used_pct: 1, load1: 99 });
    expect(await reasonFor(load)).toBe('load_saturated');
  });

  dbTest('a healthy host is never listed as excluded', async () => {
    const id = await host({ cpu_used_pct: 1, mem_used_pct: 1, load1: 0.1 });
    expect(await reasonFor(id)).toBeNull();
  });

  dbTest('the cordon is reported ahead of a stale capacity metric', async () => {
    // A host with NO cpu_used_pct at all is treated as saturated by the gate
    // (fail-closed at 100). The cordon is the operator-visible decision and is
    // what an operator has to act on, so it is the reason that gets reported.
    const id = await host({ cordoned: 'true', cordonReason: 'probation' });
    expect(await reasonFor(id)).toBe('cordoned:probation');
  });
});
