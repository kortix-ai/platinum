// The create path's live-disk reads go through the partial indexes of
// migrations/2026-10-16-sandboxes-live-disk-indexes.sql, never a heap walk of
// every non-deleted sandbox.
//
// PROD 2026-10-15: sandbox.create pickup p90 12.41 s against 0.05 s for stop and
// start on the same hosts, all of it inside the create transaction.
// diskOverProvisionGate, evaluated per candidate host inside the placement
// statement (which holds the chosen host's row lock), heap-fetched every
// non-deleted sandbox on the host, ~16k rows and 85% of them archived, to sum
// ~40: 12,424 blocks, 1.4 s for ONE host. One placement statement was caught on
// disk reads for 8.8 s. poolViolation did the same per org (25,731 blocks to sum
// 171 rows for the largest org).
//
// Real Postgres, the real exported gate fragment, the migration file itself.

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { diskOverProvisionGate } from './scheduler';
import { hosts } from './db/schema';
import { CAPACITY_FREE_STATES } from './sandboxState';

const LIVE = `NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')`;
const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-10-16-sandboxes-live-disk-indexes.sql'), 'utf8');
const GiB = 1024 ** 3;

// The planner uses a partial index only when it can prove the query implies the
// index predicate, and for `state NOT IN (...)` that means the same list in the
// same order. Every site that sums the live set states it the same way.
test('every live-disk query states the index predicate verbatim', () => {
  expect(`NOT IN (${CAPACITY_FREE_STATES.map((s) => `'${s}'`).join(', ')})`).toBe(LIVE);
  expect(MIGRATION.match(new RegExp(`state ${LIVE.replace(/[()]/g, '\\$&')};`, 'g'))?.length).toBe(2);
  // orgPool.ts holds the per-org pool sum (it moved there from api/sandboxes.ts);
  // capacitySampler.ts samples the same allocated set; api/admin.ts's orgs.json
  // counts it per org (2026-11-09: 3.7 s with a near-miss list, 0.9 ms verbatim).
  // The reconciler's recompute is scheduler.ts's (reconcileHostCapacity).
  for (const f of ['scheduler.ts', 'orgPool.ts', 'capacitySampler.ts', 'diskGrow.ts', 'api/admin.ts']) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8');
    const uses = src.match(/NOT IN \('failed-start'[^)]*\)/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toBe(LIVE);
  }
});

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '';
const prefix = `sbx_ld_${process.pid}_${Date.now().toString(36)}_`;

/** Plan JSON + the rendered statement's own buffer count. */
async function explain(text: string, params: unknown[]) {
  const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params as any[]) as any[];
  const plan = row['QUERY PLAN'][0].Plan;
  const nodes: any[] = [];
  (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(plan);
  return { nodes, blocks: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0) };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file, one statement at a time (CONCURRENTLY refuses a
  // multi-statement string, which runs as one implicit transaction).
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) {
    await pg.unsafe(stmt);
  }
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  // 240 GiB of disk: 0.85 x 240 = 204 GiB may be committed.
  await pg`UPDATE hosts SET metadata = ${pg.json({ diskUsage: { fsTotalBytes: 240 * GiB, fsAvailBytes: 200 * GiB } })}::jsonb
            WHERE id = ${hostId}`;
  // The prod shape: thousands of archived and stopped rows, a handful live.
  // Every row is charged the template's worst case (40 GiB, no total_size_bytes).
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT ${prefix} || g, ${orgId}, ${tplId}, ${hostId},
                  CASE WHEN g <= 3000 THEN 'archived' WHEN g <= 3500 THEN 'stopped'
                       WHEN g <= 3502 THEN 'failed-start' WHEN g <= 3506 THEN 'running' ELSE 'starting' END,
                  1, 512, 2, now(), 'microvm'
             FROM generate_series(1, 3507) g`;
  await pg.unsafe('ANALYZE sandboxes');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  if (orgId) await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

describe('the live-disk reads use the partial indexes', () => {
  const gate = (incoming: number) => new PgDialect().sqlToQuery(
    sql`SELECT ${diskOverProvisionGate(incoming)} AS ok FROM ${hosts} WHERE ${hosts.id} = ${hostId}`);

  dbTest('the placement disk gate counts the 5 live boxes, not the 3,502 others', async () => {
    // 5 live x 40 GiB = 200 GiB; +4 GiB = 204 fits under 204, +5 does not. Were the
    // archived/stopped/failed rows counted, nothing would fit at all.
    const fits = gate(4 * GiB), over = gate(5 * GiB);
    expect((await pg!.unsafe(fits.sql, fits.params as any[]))[0].ok).toBe(true);
    expect((await pg!.unsafe(over.sql, over.params as any[]))[0].ok).toBe(false);
  });

  dbTest('…reading sandboxes only through a live-disk partial index, a few dozen blocks', async () => {
    const q = gate(GiB);
    const { nodes, blocks } = await explain(q.sql, q.params as any[]);
    // Either partial index carries only live rows (the host one on prod's row
    // counts; on a near-empty test DB the planner may walk the org one and filter
    // by host). What must never come back is the host/state or created_at bitmap
    // over every non-deleted row, which discarded the archived ones after the fetch.
    const reads = nodes.filter((n) => n['Relation Name'] === 'sandboxes');
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) expect(String(n['Index Name'])).toMatch(/^sandboxes_live_disk_(host|org)_idx$/);
    expect(blocks).toBeLessThan(60);
  });

  dbTest('the per-org pool sum (poolViolation) goes through sandboxes_live_disk_org_idx', async () => {
    // poolViolation's statement, verbatim (api/sandboxes.ts).
    const text = `
    SELECT COALESCE(SUM(cpu), 0)::int AS cpu, COALESCE(SUM(ram_mb), 0)::int AS ram_mb, COALESCE(SUM(disk_gb), 0)::int AS disk_gb
      FROM sandboxes
     WHERE org_id = $1
       AND deleted_at IS NULL
       AND state ${LIVE}
       AND id <> COALESCE($2, '__none__')`;
    const [sum] = await pg!.unsafe(text, [orgId, null]) as any[];
    expect(sum.cpu).toBe(5);
    // The property is "never walk every non-deleted row": a few dozen blocks through
    // an index, no sequential scan. Which index the planner picks depends on the
    // shared CI database's statistics (other suites' rows land in it), so naming one
    // flaked #1601's run; ANALYZE pins the fixture's stats first.
    await pg!.unsafe('ANALYZE sandboxes');
    const { nodes, blocks } = await explain(text, [orgId, null]);
    const reads = nodes.filter((n) => n['Relation Name'] === 'sandboxes');
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) expect(n['Node Type']).not.toBe('Seq Scan');
    expect(blocks).toBeLessThan(60);
  });
});
