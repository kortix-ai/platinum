// Fills repo_id on history rows written while their repository's id was not
// known: rows from before runners recorded ids (migration 0204), a
// runner_repos row from before ids were recorded, or one an import brought
// in without one.
//
// Rows record a repository by name; GitHub's repository id is the identity (a
// rename keeps it). This works through each table in small batches by primary
// key with a pause between them, from the region leader (service loops), so a
// big table is never locked or rewritten in one statement. Idempotent: a row
// already carrying an id is never touched, and a pass that finds nothing left
// stops until the next restart.
//
// A row gets the id of its org's runner_repos row of the same name, and only
// if that row was added before the row was written: a name reused by a newer
// repository (an old one renamed away, a new one created at its name) must
// not hand the old history to it. A row whose name has no row, or a newer
// one, keeps NULL and reads by name as before.

import { sql } from '../db/client';

// A postgres.js fragment (the client's own types do not name one).
type Frag = any;

/**
 * A table with a nullable repo_id to fill: its primary key, repository name
 * column and write time (epoch ms). `where`: an extra condition on the row
 * (alias x) and the runner_repos row it would take its id from (alias r), for
 * a table with a unique index on repo_id that a fill must not break.
 */
export type BackfillTarget = { table: string; key: string; repo?: string; at: string; ts?: boolean; where?: (q: any) => Frag };

/**
 * Runner history (schema.ts): jobs, runs, runner VMs, spawn failures, sticky
 * disk copies and abuse flags. Migration 0204 filled the live ones; these are
 * the finished ones. `at` is a timestamptz here.
 */
export const HISTORY_TARGETS: readonly BackfillTarget[] = [
  { table: 'runner_jobs', key: 'id', at: 'updated_at', ts: true },
  { table: 'runner_runs', key: 'id', at: 'updated_at', ts: true },
  { table: 'runner_vms', key: 'sandbox_id', at: 'created_at', ts: true },
  { table: 'runner_spawn_failures', key: 'id', at: 'failed_at', ts: true },
  { table: 'runner_sticky_leases', key: 'id', at: 'created_at', ts: true },
  { table: 'runner_abuse_flags', key: 'id', at: 'flagged_at', ts: true },
];

/**
 * Test history (runners/tests). A test is filled only when no other test of
 * the org has, or would take, the same (repository id, test key): the old and
 * new name's rows of one test, both still unfilled, stay by name
 * (runner_test_cases_org_repo_id_key_idx is unique).
 */
export const TEST_TARGETS: readonly BackfillTarget[] = [
  { table: 'runner_test_uploads', key: 'id', at: 'created_at' },
  { table: 'runner_test_results', key: 'id', at: 't' },
  { table: 'runner_test_cases', key: 'id', at: 'first_seen', where: (q) => q`NOT EXISTS (
      SELECT 1 FROM runner_test_cases o LEFT JOIN runner_repos r2 ON r2.org_id = o.org_id AND r2.full_name = o.repo
      WHERE o.org_id = x.org_id AND o.test_key = x.test_key AND o.id <> x.id
        AND (o.repo_id = r.repo_id OR (o.repo_id IS NULL AND r2.repo_id = r.repo_id)))` },
];

/** Every table the leader fills (maintenance.ts). */
export const ALL_TARGETS: readonly BackfillTarget[] = [...HISTORY_TARGETS, ...TEST_TARGETS];

export const BATCH = 500;
export const PAUSE_MS = 200;

const done = new Set<string>();
// Where each table's scan got to: a run cut short by its budget carries on from there.
const cursors = new Map<string, string | number>();
/** Tests: every table to do again. */
export const resetRepoIdBackfill = () => { done.clear(); cursors.clear(); };

let pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** Tests: no real pauses. */
export const setBackfillPause = (fn: (ms: number) => Promise<void>) => { pause = fn; };

/** One batch: up to BATCH rows still without an id after `after`. Returns the last key seen (null: none left) and how many were filled. */
export async function backfillBatch(t: BackfillTarget, after: string | number | null): Promise<{ last: string | number | null; filled: number; seen: number }> {
  // One transaction: postgres.js composes fragments only from a raw tag (a
  // transaction's), not from the pool's retrying wrapper.
  return sql.begin(async (q: any) => {
  const key = q(t.key), repo = q(t.repo ?? 'repo'), at = q(t.at), table = q(t.table);
  const from = after === null ? q`TRUE` : q`${key} > ${after}`;
  const batch = await q`
    SELECT ${key} AS k FROM ${table} WHERE repo_id IS NULL AND ${from} ORDER BY ${key} LIMIT ${BATCH}`;
  if (!batch.length) return { last: null, filled: 0, seen: 0 };
  const keys = batch.map((b: { k: string | number }) => b.k);
  const r = await q`
    UPDATE ${table} x SET repo_id = r.repo_id FROM runner_repos r
    WHERE x.${key} IN ${q(keys)} AND x.repo_id IS NULL
      AND r.org_id = x.org_id AND r.full_name = x.${repo} AND r.repo_id IS NOT NULL
      AND ${t.ts ? q`r.added_at <= x.${at}` : q`(extract(epoch FROM r.added_at) * 1000) <= x.${at}`}
      ${t.where ? q`AND ${t.where(q)}` : q``}`;
  return { last: keys[keys.length - 1]!, filled: r.count, seen: keys.length };
  });
}

/**
 * Works through `targets` until each is done, `signal` aborts, or `budgetMs`
 * has passed (the next run carries on from where this one stopped). Returns
 * how many rows got an id.
 */
export async function backfillRepoIds(targets: readonly BackfillTarget[] = ALL_TARGETS, opts: { signal?: AbortSignal; budgetMs?: number } = {}): Promise<number> {
  const until = Date.now() + (opts.budgetMs ?? 60_000);
  const todo = targets.filter(t => !done.has(t.table));
  if (!todo.length) return 0;
  let filled = 0;
  for (const t of todo) {
    for (;;) {
      if (opts.signal?.aborted || Date.now() > until) return filled;
      const b = await backfillBatch(t, cursors.get(t.table) ?? null);
      filled += b.filled;
      if (b.seen < BATCH) { done.add(t.table); cursors.delete(t.table); break; }
      cursors.set(t.table, b.last!);
      await pause(PAUSE_MS);
    }
  }
  return filled;
}

/** Forget that the tables are done: a runner_repos row just learned its id, so rows by its name may now fill. */
export const backfillAgain = () => done.clear();
