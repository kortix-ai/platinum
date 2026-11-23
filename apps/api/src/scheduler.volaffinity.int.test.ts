// Replica-set affinity (P4, docs/internal/volume-node-share-plan.md): a
// sandbox whose volumes have live node replicas on several hosts prefers ALL
// of them equally (scheduler.ts preferHostIds, `id = ANY(...)`), so a fan-out
// spreads across the replica hosts instead of piling onto one, and never lands
// on a host outside the set while one in it has room.
//
// Real Postgres; owns its fixtures; cleaned after. Same fixture discipline as
// scheduler.pollingpref.int.test.ts.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
                   cpu_allocated = 0, ram_allocated_mb = 150000, disk_allocated_gb = 0,
                   last_heartbeat = now(), unarchive_refs_v = 1,
                   metadata = jsonb_build_object('cpu_used_pct', 10::float)
             WHERE id = ${id}`;
  return id;
}

async function reset() {
  for (const id of hostIds.splice(0)) await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
}

async function lottery(n: number, req: { preferHostIds?: string[]; preferHostId?: string; minVolV?: number; minSharedfsV?: number }): Promise<Record<string, number>> {
  const won: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const p = await schedule({ cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0, ...req });
    if (p) {
      won[p.hostId] = (won[p.hostId] ?? 0) + 1;
      await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated - 2,
                  ram_allocated_mb = ram_allocated_mb - 4096,
                  disk_allocated_gb = disk_allocated_gb - 20 WHERE id = ${p.hostId}`;
    }
  }
  return won;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

dbTest('every preferred host shares the work; a host outside the set gets none', async () => {
  await reset();
  const A = await host();
  const B = await host();
  const C = await host();
  const won = await lottery(80, { preferHostIds: [A, B] });
  expect(won[C] ?? 0).toBe(0);
  expect(won[A] ?? 0).toBeGreaterThan(80 * 0.2);
  expect(won[B] ?? 0).toBeGreaterThan(80 * 0.2);
});

dbTest('preferHostId still works on its own and merges with the set', async () => {
  await reset();
  const A = await host();
  const B = await host();
  const C = await host();
  expect(await lottery(20, { preferHostId: C })).toEqual({ [C]: 20 });
  const won = await lottery(60, { preferHostIds: [A], preferHostId: B });
  expect(won[C] ?? 0).toBe(0);
  expect((won[A] ?? 0) + (won[B] ?? 0)).toBe(60);
});

dbTest('a preferred host with no room loses the preference, the rest of the fleet takes the work', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await pg!`UPDATE hosts SET ram_allocated_mb = ram_total_mb WHERE id = ${A}`;
  expect(await lottery(10, { preferHostIds: [A] })).toEqual({ [B]: 10 });
});

dbTest('a required shared-volume mount lands only on a host that reports sharedfsV', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await pg!`UPDATE hosts SET vol_v = 9, metadata = metadata || '{"sharedfsV": 1}'::jsonb WHERE id = ${A}`;
  await pg!`UPDATE hosts SET vol_v = 9, metadata = metadata || '{"sharedfsV": "x"}'::jsonb WHERE id = ${B}`;
  expect(await lottery(20, { minVolV: 1, minSharedfsV: 1, preferHostId: B })).toEqual({ [A]: 20 });
  await pg!`UPDATE hosts SET metadata = metadata - 'sharedfsV' WHERE id = ${A}`;
  expect(await lottery(5, { minVolV: 1, minSharedfsV: 1 })).toEqual({});
});
