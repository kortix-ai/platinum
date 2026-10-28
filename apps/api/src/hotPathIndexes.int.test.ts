// The hot sweeps read the partial indexes of the 2026-10-29 hand migrations,
// never a walk of the whole table:
//   host_commands_unfinished_op_idx  open commands by op (backup gate, snap
//                                     re-push, heavy ops per org)
//   volume_merge_jobs_command_idx     a merge command's jobs (completeMerge,
//                                     onMergeCommandFailed)
//   sandboxes_billable_cover_idx      the billing sampler's candidate walk, as
//                                     an index-only scan
//
// PROD 2026-10-28: each host_commands sweep was a parallel seq scan of 237k
// rows (99.5% finished) to find a handful; every merge completion seq-scanned
// 75k merge jobs; the sampler walked sandboxes_pkey over 160k rows, 60% of them
// tombstones, and timed out 17 times in 2.5 h.
//
// Real Postgres, the statements as the code writes them. CI applies the hand
// lane before this suite; the plans are what is under test.

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { LIVE_BACKUP_CMDS } from './hostCommandPolicy';

const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

// A partial index serves a query only when the planner can prove the query
// implies its predicate, so the statements below are pinned to the sources
// they stand for.
test('the indexed statements still state the index predicates', () => {
  expect(src('snapRepush.ts')).toContain(`WHERE op = 'sandbox.push_snap' AND finished_at IS NULL`);
  expect(src('hostCommandPolicy.ts')).toMatch(/WHERE op = 'sandbox\.backup'\s+AND finished_at IS NULL/);
  expect(src('reconciler.ts')).toMatch(/WHERE hc\.op IN \('sandbox\.archive','sandbox\.backup',[^)]*\)\s+AND hc\.finished_at IS NULL/);
  expect(src('vol/commits.ts')).toContain('.where(eq(volumeMergeJobs.commandId, body.commandId))');
  expect(src('vol/commits.ts')).toContain(`.where(and(eq(volumeMergeJobs.commandId, commandId), eq(volumeMergeJobs.state, 'running')))`);
  const billing = src('billing.ts');
  expect(billing).toContain(`WHERE s.state \${billStorage ? sql\`IN ('running', 'stopping', 'stopped', 'archived')\` : sql\`IN ('running', 'stopping')\`}`);
  expect(billing).toContain('AND s.deleted_at IS NULL');
  expect(billing).toContain(`AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'`);
  expect(billing).toMatch(/ORDER BY s\.id\s+LIMIT \$\{sampleBatch\}/);
});

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', volId = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const sbxPrefix = `sbx_hpi_${tag}_`;
const cmdPrefix = `cmd_hpi_${tag}_`;
const jobPrefix = `mj_hpi_${tag}_`;

type Node = Record<string, any>;
async function plan(text: string, params: unknown[] = [], settings: string[] = []): Promise<Node[]> {
  const [row] = await pg!.begin(async (tx) => {
    for (const s of settings) await tx.unsafe(`SET LOCAL ${s}`);
    return await tx.unsafe(`EXPLAIN (FORMAT JSON) ${text}`, params as any[]) as any[];
  }) as any[];
  const nodes: Node[] = [];
  (function walk(n: Node) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
  return nodes;
}
const on = (nodes: Node[], rel: string) => nodes.filter((n) => n['Relation Name'] === rel);
const render = (q: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(q);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });

  // sandboxes: mostly tombstones and pool rows, a minority billable.
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime, deleted_at, metadata)
           SELECT ${sbxPrefix} || lpad(g::text, 6, '0'), ${orgId}, ${tplId}, ${hostId},
                  CASE WHEN g % 10 < 6 THEN 'deleted' WHEN g % 10 < 9 THEN 'archived' ELSE 'running' END,
                  1, 512, 2, now(), 'microvm',
                  CASE WHEN g % 10 < 6 THEN now() END,
                  CASE WHEN g % 50 = 9 THEN '{"pool":"true"}'::jsonb ELSE '{}'::jsonb END
             FROM generate_series(1, 6000) g`;
  // host_commands, prod's shape: almost every row finished, each for a sandbox.
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
           SELECT ${cmdPrefix} || g, ${hostId}, ${sbxPrefix} || lpad((1 + g % 6000)::text, 6, '0'),
                  (ARRAY['sandbox.create','sandbox.start','sandbox.stop','sandbox.backup','sandbox.push_snap','sandbox.archive'])[1 + g % 6],
                  '{}'::jsonb, 'done', now() - interval '1 day', now() - interval '1 day'
             FROM generate_series(1, 6000) g`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           SELECT ${cmdPrefix} || 'open_' || g, ${hostId}, ${sbxPrefix} || lpad((10 * g)::text, 6, '0'),
                  (ARRAY['sandbox.backup','sandbox.push_snap','sandbox.archive'])[1 + g % 3], '{}'::jsonb, 'pending', now()
             FROM generate_series(1, 6) g`;

  // volume_merge_jobs: many finished jobs, each under its own command.
  const { newVolumeId } = await import('./vol/paths');
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, 1)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, command_id, finished_at)
           SELECT ${jobPrefix} || g, ${volId}, 'vc_side_' || g, 'done', ${cmdPrefix} || 'merge_' || g, now()
             FROM generate_series(1, 4000) g`;

  await pg.unsafe('ANALYZE host_commands');
  await pg.unsafe('ANALYZE volume_merge_jobs');
  await pg.unsafe('ANALYZE sandboxes');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${sbxPrefix + '%'}`.catch(() => {});
  if (volId) await pg`DELETE FROM volumes WHERE id = ${volId}`.catch(() => {});
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  if (orgId) await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

describe('host_commands: open commands by op read host_commands_unfinished_op_idx', () => {
  // An Index Scan names the index itself; a Bitmap Heap Scan names it on its
  // Bitmap Index Scan child. Either way, no host_commands read is a seq scan and
  // the index the plan reads it through is this one.
  const expectIndexed = (nodes: Node[]) => {
    const reads = on(nodes, 'host_commands');
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) expect(n['Node Type']).not.toBe('Seq Scan');
    const used = nodes.map((n) => n['Index Name']).filter((i) => typeof i === 'string' && i.startsWith('host_commands'));
    expect(used.length).toBeGreaterThan(0);
    for (const i of used) expect(i).toBe('host_commands_unfinished_op_idx');
  };

  dbTest('LIVE_BACKUP_CMDS (backup gate)', async () => {
    const q = render(LIVE_BACKUP_CMDS);
    const rows = await pg!.unsafe(q.sql, q.params as any[]) as any[];
    expect(rows.some((r) => r.host_id === hostId)).toBe(true);
    expectIndexed(await plan(q.sql, q.params));
  });

  dbTest('snap re-push open commands per host', async () => {
    expectIndexed(await plan(`
      SELECT host_id, count(*)::int AS n FROM host_commands
       WHERE op = 'sandbox.push_snap' AND finished_at IS NULL
       GROUP BY host_id`));
  });

  dbTest('heavy ops in flight per org', async () => {
    expectIndexed(await plan(`
      SELECT s.org_id AS org_id, COUNT(*)::int AS n
        FROM host_commands hc
        JOIN sandboxes s ON s.id = hc.sandbox_id
       WHERE hc.op IN ('sandbox.archive','sandbox.backup','sandbox.unarchive','sandbox.fetch_snap','sandbox.migrate','sandbox.transfer')
         AND hc.finished_at IS NULL
         AND s.org_id IS NOT NULL
       GROUP BY s.org_id`));
  });
});

describe('volume_merge_jobs: a command\'s jobs are found by index', () => {
  dbTest('completeMerge reads volume_merge_jobs_command_idx', async () => {
    const reads = on(await plan('SELECT sub_path FROM volume_merge_jobs WHERE command_id = $1', [`${cmdPrefix}merge_17`]), 'volume_merge_jobs');
    expect(reads.length).toBe(1);
    expect(reads[0]!['Index Name']).toBe('volume_merge_jobs_command_idx');
  });

  // The running-only form may also take volume_merge_jobs_volume_open_idx,
  // which holds only open jobs; either is an index, never the whole table.
  dbTest('onMergeCommandFailed', async () => {
    const reads = on(await plan(`SELECT * FROM volume_merge_jobs WHERE command_id = $1 AND state = 'running'`, [`${cmdPrefix}merge_17`]), 'volume_merge_jobs');
    expect(reads.length).toBe(1);
    expect(reads[0]!['Node Type']).not.toBe('Seq Scan');
  });
});

describe('billing sampler: the candidate walk is an index-only scan of sandboxes_billable_cover_idx', () => {
  // The sampler's sandboxes predicates and columns, as billing.ts writes them
  // (the watermark join and segments are not the part under test).
  const walk = (states: string) => `
    SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state,
           s.started_at, s.created_at, s.billable_since
      FROM sandboxes s
     WHERE s.state IN (${states})
       AND s.deleted_at IS NULL
       AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND ((s.state IN ('running', 'stopping') AND (COALESCE(s.cpu, 0) > 0 OR COALESCE(s.ram_mb, 0) > 0))
            OR COALESCE(s.disk_gb, 0) > 0)
       AND s.id > $1
     ORDER BY s.id
     LIMIT 1000`;

  // Prod has ~64k candidates and takes 1,000 per batch, so the walk is in id
  // order. This fixture is small enough that the planner could just as well
  // sort a few thousand rows; enable_sort = off asks for the id-ordered path
  // the prod plan takes, and the question is which index serves it. Without
  // this one it is sandboxes_pkey, filtering every row on the heap.
  dbTest('bill_storage on', async () => {
    const reads = on(await plan(walk(`'running', 'stopping', 'stopped', 'archived'`), [sbxPrefix], ['enable_sort = off']), 'sandboxes');
    expect(reads.length).toBe(1);
    expect(reads[0]!['Node Type']).toBe('Index Only Scan');
    expect(reads[0]!['Index Name']).toBe('sandboxes_billable_cover_idx');
  });

  // Running and stopping rows are a subset of the live-disk set, so the planner
  // may as well take sandboxes_live_disk_*_idx; what it must not do is walk
  // every row in id order.
  dbTest('bill_storage off', async () => {
    const reads = on(await plan(walk(`'running', 'stopping'`), [sbxPrefix]), 'sandboxes');
    expect(reads.length).toBe(1);
    expect(reads[0]!['Node Type']).not.toBe('Seq Scan');
    expect(reads[0]!['Index Name']).not.toBe('sandboxes_pkey');
  });

  dbTest('the index holds exactly the rows the walk returns', async () => {
    const all = `'running', 'stopping', 'stopped', 'archived'`;
    const viaIndex = await pg!.unsafe(walk(all).replace('LIMIT 1000', 'LIMIT 100000'), [sbxPrefix]) as any[];
    const viaHeap = await pg!.begin(async (tx) => {
      await tx.unsafe('SET LOCAL enable_indexscan = off');
      await tx.unsafe('SET LOCAL enable_indexonlyscan = off');
      await tx.unsafe('SET LOCAL enable_bitmapscan = off');
      return await tx.unsafe(walk(all).replace('LIMIT 1000', 'LIMIT 100000'), [sbxPrefix]) as any[];
    });
    const mine = (rows: any[]) => rows.filter((r) => r.id.startsWith(sbxPrefix)).map((r) => JSON.stringify(r));
    // 6000 rows: 40% live, less every 50th as pool.
    expect(mine(viaIndex).length).toBe(2280);
    expect(mine(viaIndex)).toEqual(mine(viaHeap));
  });
});
