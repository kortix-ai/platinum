// The hot sweeps read the partial indexes of the 2026-10-29 hand migrations,
// never a walk of the whole table:
//   host_commands_unfinished_op_idx  open commands by op (backup gate, snap
//                                     re-push, heavy ops per org, archive and
//                                     delete in flight per host, a draining
//                                     host's open archives, flush_l2 busy)
//   volume_merge_jobs_command_idx     a merge command's jobs (completeMerge,
//                                     onMergeCommandFailed)
//   sandboxes_billable_cover_idx      the billing sampler's candidate walk, as
//                                     an index-only scan
//   sandboxes_created_org_idx,        orgs · activity (topOrgsQuery.ts)
//   sandboxes_live_template_idx
//
// PROD 2026-10-28: each host_commands sweep was a parallel seq scan of 237k
// rows (99.5% finished) to find a handful; every merge completion seq-scanned
// 75k merge jobs; the sampler walked sandboxes_pkey over 160k rows, 60% of them
// tombstones, and timed out 17 times in 2.5 h.
//
// Real Postgres, the statements as the code writes them. CI applies the hand
// lane before this suite; the plans are what is under test.
//
// The index holds finished_at IS NULL rows, so a query reaches it only when it
// says so: `status IN ('pending','in_progress')` alone does not, because the
// planner cannot derive one column from another. Every writer that finishes a
// command sets finished_at with the terminal status, and every requeue to
// pending (hostCommandReaper.ts, the retry in api/hosts.ts) only touches
// unfinished rows, so for an open status the extra predicate changes no result.

import { expect, beforeAll, afterAll, describe, test, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { LIVE_BACKUP_CMDS } from './hostCommandPolicy';
import { db } from './db/client';
import { sampleUptime } from './billing';
import { billingReadDb } from './billingReadDb';
import { K, loadConfig, setConfig } from './config';
import { topOrgsQuery } from './topOrgsQuery';

const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

// A partial index serves a query only when the planner can prove the query
// implies its predicate, so the statements below are pinned to the sources
// they stand for.
test('the indexed statements still state the index predicates', () => {
  expect(src('snapRepush.ts')).toContain(`WHERE op = 'sandbox.push_snap' AND finished_at IS NULL`);
  expect(src('hostCommandPolicy.ts')).toMatch(/WHERE op = 'sandbox\.backup'\s+AND finished_at IS NULL/);
  expect(src('reconciler.ts')).toMatch(/WHERE hc\.op IN \('sandbox\.archive','sandbox\.backup',[^)]*\)\s+AND hc\.finished_at IS NULL/);
  expect(src('reconciler.ts')).toMatch(/WHERE op = 'sandbox\.archive'\s+AND status IN \('pending', 'in_progress'\) AND finished_at IS NULL\s+GROUP BY host_id/);
  expect(src('reconciler.ts')).toMatch(/WHERE op = 'sandbox\.delete'\s+AND status IN \('pending', 'in_progress'\) AND finished_at IS NULL\s+GROUP BY host_id/);
  expect(src('drainArchiveBackpressure.ts')).toMatch(/WHERE host_id = \$\{hostId\} AND op = 'sandbox\.archive'\s+AND status IN \('pending', 'in_progress'\) AND finished_at IS NULL/);
  expect(src('vol/fastack.ts')).toContain(`WHERE op = 'volume.flush_l2' AND status IN ('pending', 'in_progress') AND finished_at IS NULL`);
  expect(src('vol/commits.ts')).toContain('.where(eq(volumeMergeJobs.commandId, body.commandId))');
  expect(src('vol/commits.ts')).toContain(`.where(and(eq(volumeMergeJobs.commandId, commandId), eq(volumeMergeJobs.state, 'running')))`);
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
  // A flush_l2 names its volume in the payload, as fastack.ts writes it.
  const payload = (op: string) => `CASE WHEN ${op} = 'volume.flush_l2'
      THEN jsonb_build_object('volumeId', 'vol_hpi_' || (g % 40), 'fromHostId', '${hostId}', 'l2Node', NULL)
      ELSE '{}'::jsonb END`;
  await pg.unsafe(`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
    SELECT '${cmdPrefix}' || g, '${hostId}', '${sbxPrefix}' || lpad((1 + g % 6000)::text, 6, '0'), op,
           ${payload('op')}, 'done', now() - interval '1 day', now() - interval '1 day'
      FROM generate_series(1, 8000) g,
           LATERAL (SELECT (ARRAY['sandbox.create','sandbox.start','sandbox.stop','sandbox.backup','sandbox.push_snap',
                                  'sandbox.archive','sandbox.delete','volume.flush_l2'])[1 + g % 8] AS op) o`);
  await pg.unsafe(`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
    SELECT '${cmdPrefix}open_' || g, '${hostId}', '${sbxPrefix}' || lpad((10 * g)::text, 6, '0'), op,
           ${payload('op')}, CASE WHEN g % 2 = 0 THEN 'pending' ELSE 'in_progress' END, now()
      FROM generate_series(1, 10) g,
           LATERAL (SELECT (ARRAY['sandbox.backup','sandbox.push_snap','sandbox.archive','sandbox.delete','volume.flush_l2'])[1 + g % 5] AS op) o`);

  // volume_merge_jobs: many finished jobs, each under its own command.
  const { newVolumeId } = await import('./vol/paths');
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, 1)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, command_id, finished_at)
           SELECT ${jobPrefix} || g, ${volId}, 'vc_side_' || g, 'done', ${cmdPrefix} || 'merge_' || g, now()
             FROM generate_series(1, 4000) g`;

  // The sampler joins each candidate to its open watermark; a deleted
  // sandbox's is finalized. Anchored a day back, so the archived rows are due.
  await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, finalized_at)
           SELECT id, now() - interval '1 day', now() - interval '1 day', CASE WHEN deleted_at IS NOT NULL THEN now() END
             FROM sandboxes WHERE id LIKE ${sbxPrefix + '%'}`;

  await pg.unsafe('ANALYZE host_commands');
  await pg.unsafe('ANALYZE volume_merge_jobs');
  await pg.unsafe('ANALYZE sandboxes');
  // The sampler's join is planned from these statistics too. Left to
  // autovacuum, the planner may still believe the watermark table empty and
  // drive the walk from it, probing sandboxes_pkey; prod's statistics hold an
  // open watermark per live sandbox.
  await pg.unsafe('ANALYZE sandbox_billing_watermark');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${sbxPrefix + '%'}`.catch(() => {});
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
  const expectIndexed = (nodes: Node[], allowed = ['host_commands_unfinished_op_idx']) => {
    const reads = on(nodes, 'host_commands');
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) expect(n['Node Type']).not.toBe('Seq Scan');
    const used = nodes.map((n) => n['Index Name']).filter((i) => typeof i === 'string' && i.startsWith('host_commands'));
    expect(used.length).toBeGreaterThan(0);
    for (const i of used) expect(allowed).toContain(i);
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

  // reconciler.ts: the per-host cap on archives and auto-deletes in flight.
  for (const op of ['sandbox.archive', 'sandbox.delete']) {
    dbTest(`${op} in flight per host`, async () => {
      expectIndexed(await plan(`
        SELECT host_id, COUNT(*) AS n
          FROM host_commands
         WHERE op = '${op}'
           AND status IN ('pending', 'in_progress') AND finished_at IS NULL
         GROUP BY host_id`));
    });
  }

  dbTest('a draining host\'s open archives (drainArchiveBackpressure)', async () => {
    const { openArchiveCommands } = await import('./drainArchiveBackpressure');
    expect(await openArchiveCommands(hostId)).toBe(2);
    expectIndexed(await plan(`
      SELECT count(*)::int AS n FROM host_commands
       WHERE host_id = $1 AND op = 'sandbox.archive'
         AND status IN ('pending', 'in_progress') AND finished_at IS NULL`, [hostId]));
  });

  // The volume id index (host_commands_volume_idx) serves this one as well;
  // either is an index over a few rows, never the whole table.
  dbTest('flush_l2 busy for a volume (fastack)', async () => {
    expectIndexed(await plan(`
      SELECT 1 FROM host_commands WHERE op = 'volume.flush_l2' AND status IN ('pending', 'in_progress') AND finished_at IS NULL
         AND payload->>'volumeId' = $1 AND payload->>'fromHostId' = $2
         AND payload->>'l2Node' IS NOT DISTINCT FROM $3 LIMIT 1`, ['vol_hpi_5', hostId, null]),
      ['host_commands_unfinished_op_idx', 'host_commands_volume_idx']);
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

describe('orgs · activity reads only indexes of sandboxes', () => {
  // The planner may prefer a scan of this small fixture, so enable_seqscan = off
  // asks which index it would use. Prod's plans took the heap on every read
  // without these: topOrgsQuery.ts has the numbers.
  const planned = async () => {
    const q = render(topOrgsQuery());
    await pg!.unsafe('VACUUM ANALYZE sandboxes');
    return on(await plan(q.sql, q.params as unknown[], ['enable_seqscan = off', 'enable_bitmapscan = off']), 'sandboxes');
  };

  dbTest('no read of sandboxes is a table scan', async () => {
    const reads = await planned();
    expect(reads.length).toBeGreaterThanOrEqual(5);
    expect(reads.map((r) => r['Node Type'])).not.toContain('Seq Scan');
  });

  dbTest('archived rows come from the billing cover, index-only', async () => {
    const reads = (await planned()).filter((r) => r['Index Name'] === 'sandboxes_billable_cover_idx');
    expect(reads.map((r) => r['Node Type'])).toEqual(['Index Only Scan']);
  });

  dbTest('created counts come from sandboxes_created_org_idx, index-only', async () => {
    const reads = (await planned()).filter((r) => r['Index Name'] === 'sandboxes_created_org_idx');
    expect(reads.map((r) => r['Node Type'])).toEqual(['Index Only Scan']);
  });

  dbTest('a live child of a template comes from sandboxes_live_template_idx', async () => {
    const refs = (await planned()).filter((r) => r['Alias'] === 'ref' || String(r['Alias'] ?? '').startsWith('ref_'));
    expect(refs.length).toBe(2);
    for (const r of refs) expect(r['Index Name']).toBe('sandboxes_live_template_idx');
  });
});

describe('billing sampler: the candidate walk is an index-only scan of sandboxes_billable_cover_idx', () => {
  // The statement under test is the one sampleUptime renders, captured at
  // billingReadDb().execute and never run: the capture throws, so the cycle stops before it
  // settles anything. Every billing.ts change to the candidate query is planned
  // here as written. The write mode decides whether the segments LATERAL is in
  // it, so both shapes are captured.
  const CFG = [K.BILL_STORAGE, K.BILLING_WRITE_MODE] as const;
  async function capture(billStorage: boolean, mode: 'events' | 'dual') {
    const saved = await pg!`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg!(CFG as unknown as string[])}` as any[];
    // The candidate scan reads on the billing loops' own client (billingReadDb.ts).
    const readDb = billingReadDb();
    const orig = readDb.execute.bind(readDb);
    let captured: { sql: string; params: unknown[] } | null = null;
    const spy = spyOn(readDb, 'execute').mockImplementation(((q: any) => {
      const r = render(q);
      if (r.sql.includes('JOIN sandbox_billing_watermark w') && /ORDER BY s\.id\s+LIMIT \$\d+/.test(r.sql)) {
        captured = { sql: r.sql, params: [...r.params] };
        throw new Error('hotPathIndexes: candidate query captured');
      }
      return orig(q);
    }) as any);
    try {
      await setConfig(K.BILL_STORAGE, billStorage, 'hotPathIndexes.int');
      await setConfig(K.BILLING_WRITE_MODE, mode, 'hotPathIndexes.int');
      await loadConfig();
      await sampleUptime(undefined, undefined, { batch: 100_000, maxBatches: 1 }).catch(() => {});
    } finally {
      spy.mockRestore();
      await pg!`DELETE FROM app_config WHERE key IN ${pg!(CFG as unknown as string[])}`;
      for (const row of saved) {
        await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
                  VALUES (${row.key}, ${pg!.json(row.value)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
      }
      await loadConfig();
    }
    expect(captured).not.toBeNull();
    const q = captured! as { sql: string; params: unknown[] };
    // Start the walk at the head, whatever cursor the database holds.
    const cursorAt = Number(/s\.id > \$(\d+)/.exec(q.sql)![1]) - 1;
    q.params[cursorAt] = '';
    return q;
  }

  /** The candidate walk's reads of sandboxes. The statement's other one, `gpu_s`, is the GPU counts' (below). */
  const walk = (nodes: Node[]) => on(nodes, 'sandboxes').filter((n) => n.Alias !== 'gpu_s');

  dbTest('the GPU counts read no sandbox on a fleet without GPUs', async () => {
    const q = await capture(true, 'dual');
    const loops = async (gpus: number) => {
      let out: any;
      await pg!.begin(async (tx) => {
        await tx.unsafe("UPDATE hosts SET gpu_total = 0, gpu_allocated = 0, metadata = metadata - 'gpus'");
        await tx.unsafe('UPDATE hosts SET gpu_total = $1 WHERE id = $2', [gpus, hostId]);
        const [row] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${q.sql}`, q.params as any[]) as any[];
        const find = (n: any): any => n.Alias === 'gpu_s' && n['Relation Name'] === 'sandboxes' ? n : (n.Plans ?? []).map(find).find(Boolean);
        out = find(row['QUERY PLAN'][0].Plan);
        throw new Error('undo');
      }).catch((e: any) => { if (e.message !== 'undo') throw e; });
      return Number(out['Actual Loops']);
    };
    expect(await loops(0)).toBe(0);
    expect(await loops(1)).toBeGreaterThan(0);
  });

  // Prod has ~64k candidates and takes 1,000 per batch, so the walk is in id
  // order. This fixture is small enough that the planner could just as well
  // sort a few thousand rows; enable_sort = off asks for the id-ordered path
  // the prod plan takes, and the question is which index serves it. Without
  // this one it is sandboxes_pkey, filtering every row on the heap.
  for (const mode of ['events', 'dual'] as const) {
    dbTest(`bill_storage on, write mode ${mode}`, async () => {
      const q = await capture(true, mode);
      const reads = walk(await plan(q.sql, q.params, ['enable_sort = off']));
      expect(reads.length).toBe(1);
      expect(reads[0]!['Node Type']).toBe('Index Only Scan');
      expect(reads[0]!['Index Name']).toBe('sandboxes_billable_cover_idx');
    });
  }

  // An index-only scan needs every sandboxes column the statement reads in the
  // index. The predicate columns (deleted_at, metadata) are implied by the
  // index predicate; everything else must be a key or INCLUDE column.
  dbTest('the index carries every sandboxes column the statement reads', async () => {
    const q = await capture(true, 'dual');
    const [{ def }] = await pg!`SELECT pg_get_indexdef('sandboxes_billable_cover_idx'::regclass) AS def` as any[];
    const m = /\(([^)]*)\) INCLUDE \(([^)]*)\)/.exec(def)!;
    const carried = new Set([...m[1]!.split(','), ...m[2]!.split(',')].map((c) => c.trim()));
    const read = new Set([...q.sql.matchAll(/\bs\.([a-z_]+)/g)].map((x) => x[1]!));
    for (const col of read) {
      if (col === 'deleted_at' || col === 'metadata') continue;
      expect(carried.has(col) ? col : `${col} (not in the index)`).toBe(col);
    }
  });

  // Running and stopping rows are a subset of the live-disk set, so the planner
  // may as well take sandboxes_live_disk_*_idx; what it must not do is walk
  // every row in id order.
  dbTest('bill_storage off', async () => {
    const q = await capture(false, 'events');
    const reads = walk(await plan(q.sql, q.params));
    expect(reads.length).toBe(1);
    expect(reads[0]!['Node Type']).not.toBe('Seq Scan');
    expect(reads[0]!['Index Name']).not.toBe('sandboxes_pkey');
  });

  // The billing correctness check: the statement returns the same candidates,
  // column for column, through the index as through a heap scan.
  dbTest('the index holds exactly the rows the walk returns', async () => {
    const q = await capture(true, 'dual');
    const viaIndex = await pg!.begin(async (tx) => {
      await tx.unsafe('SET LOCAL enable_sort = off');
      return await tx.unsafe(q.sql, q.params as any[]) as any[];
    });
    const viaHeap = await pg!.begin(async (tx) => {
      await tx.unsafe('SET LOCAL enable_indexscan = off');
      await tx.unsafe('SET LOCAL enable_indexonlyscan = off');
      await tx.unsafe('SET LOCAL enable_bitmapscan = off');
      return await tx.unsafe(q.sql, q.params as any[]) as any[];
    });
    const mine = (rows: any[]) => rows.filter((r) => r.id.startsWith(sbxPrefix))
      .map(({ sampled_at: _, ...r }) => JSON.stringify(r));
    // 6000 rows: 40% live, less every 50th as pool.
    expect(mine(viaIndex).length).toBe(2280);
    expect(mine(viaIndex)).toEqual(mine(viaHeap));
  });
});
