// The public Volumes section must measure what it says: create and fork from
// volumes.create_ms (root disks left out), and a dedup ratio from the figures
// the block sweep saved per org (vol/sweep.ts HeadDedup; sweepDedup.int.test.ts
// measures one), not from the bill. Create/fork rows are planted 30 days ahead,
// in a bucket no other suite writes to. The dedup ratio is fleet-wide, so its
// rows carry bytes large enough to swamp anything another suite left behind.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { queryVolumes } from './status';

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
const vols: string[] = [];
const B = 3 * 3600 * 1000;
const at = Math.floor((Date.now() + 30 * 86_400_000) / B) * B + 60_000;

async function vol(o: {
  createMs?: number | null; forked?: boolean; root?: boolean; createdAt?: Date;
  logical?: number; unique?: number; swept?: boolean; deleted?: boolean;
}) {
  const id = `vol_statusvol_${vols.length}_${process.pid}`;
  vols.push(id);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, mount_path, created_at, create_ms,
                                 forked_from_volume_id, logical_bytes, unique_bytes, swept_at, deleted_at)
            VALUES (${id}, ${org}, ${id}, 'vol', 'vold', 'volume', 'available', 10, ${o.root ? '/' : null},
                    ${o.createdAt ?? new Date()}, ${o.createMs ?? null}, ${o.forked ? vols[0] ?? id : null},
                    ${o.logical ?? 0}, ${o.unique ?? 0}, ${o.swept ? new Date() : null}, ${o.deleted ? new Date() : null})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  const t = new Date(at);
  await vol({ createMs: 100, createdAt: t });
  await vol({ createMs: 300, createdAt: t });
  await vol({ createMs: null, createdAt: t });                       // made before the column: no number
  await vol({ createMs: 40, forked: true, createdAt: t });
  await vol({ createMs: 9000, forked: true, root: true, createdAt: t }); // a sandbox's root disk

  // The bill no longer counts: a volume billed 1 byte moves nothing.
  await vol({ logical: 4e15, unique: 1, swept: true });
  // Dedup without forks 10×; storage with them 80×.
  const fig = (own: number, raw: number) => ({ own: { volumes: 1, logical: own, raw, stored: raw / 2 }, all: { volumes: 2, logical: own * 4, raw, stored: raw / 2 }, census: { logical: own * 4, billed: own / 2 }, sampleLevel: 0, at: new Date().toISOString() });
  await pg`INSERT INTO region_state (key, value, updated_at) VALUES (${`vol.gc.dedup.org.${org}`}, ${pg.json(fig(4e14, 4e13))}, now())`;
  // An org no longer swept: its figure is stale and left out.
  await pg`INSERT INTO region_state (key, value, updated_at) VALUES (${`vol.gc.dedup.org.${org}_gone`}, ${pg.json(fig(4e15, 1))}, now() - interval '15 days')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM region_state WHERE key LIKE ${`vol.gc.dedup.org.${org}%`}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('create and fork median per bucket from create_ms; dedup from the sweep\'s figures, forks left out', async () => {
  const v = await queryVolumes();
  const point = (key: string) =>
    v.metrics.find((m) => m.key === key)!.series.find((p) => Date.parse(p.t) === at - 60_000);
  expect(point('create')?.median_s).toBe(0.2);                       // {100, 300} ms
  expect(point('fork')?.median_s).toBe(0.04);                        // the 9 s root disk fork is not counted
  expect(v.dedup_ratio).toBe(10);
  expect(v.storage_ratio).toBe(80);                                   // forks at full size (4x the files) over half the raw bytes
  expect(v.bill_ratio).toBe(8);                                       // every live volume's files over everything billed
  expect(JSON.stringify(v)).not.toMatch(/bytes|"n"|count/);          // a ratio, never inventory
});
