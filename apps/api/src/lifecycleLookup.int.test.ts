// A completion's "is this the sandbox's newest start (archive)?" reads one
// index entry through host_commands_sbx_lifecycle_idx, under the generic plan
// a prepared statement ends up with, never every command of the sandbox or of
// the fleet.
//
// PROD 2026-11-03 (read-only EXPLAIN ANALYZE): the lookup walked
// host_cmd_created_idx back from now, 4,108 rows and 306 ms for a start 1.7 h
// back, and past a 40 s timeout for a sandbox with none, while the completion
// held the sandbox row FOR UPDATE.
//
// Real Postgres, the real exported statement, the migration file itself.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { newestLifecycleCommand } from './lifecycleLookup';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-03-host-commands-sandbox-lifecycle-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const prefix = `cmd_life_${tag}_`;
const BUSY = `sbx_life_busy_${tag}`;
const NONE = `sbx_life_none_${tag}`;

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection: the plan_cache_mode SET and the PREPARE must share it.
  pg = intPg(1);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file, one statement at a time (CONCURRENTLY refuses a
  // multi-statement string).
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
  }
  hostId = await makeHost(pg, {});
  // A busy sandbox: 3,000 commands, every tenth a start, the newest start
  // 1.7 h back with flushes after it; a sandbox with 3,000 commands and no
  // start; and a fleet of other sandboxes' commands around them.
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${prefix + 'b'} || g, ${hostId}, ${BUSY}, CASE WHEN g % 10 = 0 THEN 'sandbox.start' ELSE 'volume.flush' END,
                  jsonb_build_object('pad', repeat('x', 600)), 'done', now() - interval '1.7 hours' - g * interval '1 minute'
             FROM generate_series(1, 3000) g`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${prefix + 'f'} || g, ${hostId}, ${BUSY}, 'volume.flush', '{}'::jsonb, 'done', now() - g * interval '1 minute'
             FROM generate_series(1, 100) g`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${prefix + 'n'} || g, ${hostId}, ${NONE}, 'volume.flush', jsonb_build_object('pad', repeat('x', 600)), 'done', now() - g * interval '20 seconds'
             FROM generate_series(1, 3000) g`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${prefix + 'o'} || g, ${hostId}, ${`sbx_life_o_${tag}_`} || (g / 3), CASE WHEN g % 12 = 0 THEN 'sandbox.start' ELSE 'sandbox.stop' END,
                  jsonb_build_object('pad', repeat('y', 600)), 'done', now() - g * interval '2 seconds'
             FROM generate_series(1, 6000) g`;
  await pg.unsafe('ANALYZE host_commands');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM host_commands WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await pg.end();
});

/** EXPLAIN ANALYZE the exported statement under a forced generic plan. */
async function plan(sandboxId: string, op: 'sandbox.start' | 'sandbox.archive') {
  const q = newestLifecycleCommand(db, sandboxId, op).toSQL();
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  // Prod runs prepared statements (db/prepare.ts); after five executions the
  // server may keep a generic plan, in which bound values prove nothing about
  // a partial index's predicate. Force that plan.
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE life_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE life_plan(${args})`) as any[];
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    return { reads: nodes.filter((n) => n['Relation Name'] === 'host_commands'), buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
  } finally {
    await pg!.unsafe('DEALLOCATE life_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

describe('a completion\'s newest-lifecycle-command lookup', () => {
  dbTest('finds the sandbox\'s newest start, and nothing for a sandbox with none', async () => {
    const [newest] = await newestLifecycleCommand(db, BUSY, 'sandbox.start');
    expect(newest?.id).toBe(`${prefix}b10`);
    expect(await newestLifecycleCommand(db, NONE, 'sandbox.start')).toEqual([]);
    expect(await newestLifecycleCommand(db, BUSY, 'sandbox.archive')).toEqual([]);
  });

  dbTest('names the op as a literal, so a generic plan can use the partial index', () => {
    const q = newestLifecycleCommand(db, BUSY, 'sandbox.start').toSQL();
    expect(q.sql).toContain(`"host_commands"."op" = 'sandbox.start'`);
    expect(q.params).not.toContain('sandbox.start');
    expect(MIGRATION).toContain("to_regclass('host_commands_sbx_lifecycle_idx')");
    expect(MIGRATION).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_sbx_lifecycle_idx\n    ON host_commands (sandbox_id, op, created_at DESC, id DESC)\n WHERE op IN ('sandbox.start', 'sandbox.archive');");
  });

  for (const [what, sbx, op] of [['a busy sandbox\'s start', BUSY, 'sandbox.start'], ['a sandbox with no start', NONE, 'sandbox.start'], ['an archive', BUSY, 'sandbox.archive']] as const) {
    dbTest(`reads ${what} through host_commands_sbx_lifecycle_idx under a generic plan, a few buffers`, async () => {
      const { reads, buffers } = await plan(sbx, op);
      expect(reads.length).toBe(1);
      expect(reads[0]['Index Name']).toBe('host_commands_sbx_lifecycle_idx');
      // One descent, not the sandbox's 3,000 commands or the fleet's 12,000.
      expect(buffers).toBeLessThan(20);
    });
  }
});
