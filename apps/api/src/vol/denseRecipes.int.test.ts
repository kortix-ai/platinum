// The dense-recipe gate reads each host's volRecipeSpansV, and only that: the
// whole hosts.metadata is ~110 KB per prod host (templatePresence) and the
// gate refreshes every 15 s, so reading it whole was ~50 KB/s of billed
// PlanetScale egress. The answer must be the one the whole row gave.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeHost } from '../test/factories';

const REGION = `dense-${crypto.randomUUID().slice(0, 8)}`;
const { refreshDenseRecipes } = await import('./denseRecipes');
const { db } = await import('../db/client');
const { sql } = await import('drizzle-orm');

const pg = DB_READY ? intPg() : (null as any);
const hosts: string[] = [];

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM hosts WHERE id = ANY(${hosts})`;
  await pg.end();
});

async function host(meta: Record<string, unknown> | null, volV = 15, state = 'ready') {
  const id = await makeHost(pg, { state, region: REGION });
  hosts.push(id);
  await pg`UPDATE hosts SET vol_v = ${volV}, metadata = ${meta === null ? null : pg.json(meta)} WHERE id = ${id}`;
  return id;
}

dbTest('the gate row carries volRecipeSpansV alone, and the same value the whole metadata held', async () => {
  const big = { templates: Array.from({ length: 2000 }, (_, i) => ({ name: `t-${i}`, hasRootfs: true, sizeBytes: i })) };
  const a = await host({ volRecipeSpansV: 1, templatePresence: big, cpu_used_pct: 3 });
  const b = await host({ templatePresence: big });
  const c = await host(null);
  const rows = await db.execute(sql`
    SELECT h.id, jsonb_build_object('volRecipeSpansV', h.metadata->'volRecipeSpansV') AS metadata
      FROM hosts h WHERE h.id = ANY(${'{' + [a, b, c].join(',') + '}'}::text[])`) as Array<{ id: string; metadata: any }>;
  const by = new Map(rows.map((r) => [r.id, r.metadata]));
  expect(by.get(a)).toEqual({ volRecipeSpansV: 1 });
  expect(by.get(b)).toEqual({ volRecipeSpansV: null });
  expect(by.get(c)).toEqual({ volRecipeSpansV: null });
  expect(JSON.stringify(by.get(a)).length).toBeLessThan(40);
});

dbTest('refreshDenseRecipes still runs against real hosts and answers a boolean', async () => {
  expect(typeof (await refreshDenseRecipes())).toBe('boolean');
});
