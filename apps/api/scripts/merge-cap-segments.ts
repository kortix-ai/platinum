#!/usr/bin/env bun
// Fold runs of closed 'cap' / 'cap_next' billing segments back into one row
// each. Dry-run by default. See src/billingSegmentMerge.ts for what is merged
// and the checks every chunk passes before it commits.
//
//   cd apps/api
//   DATABASE_URL=… bun scripts/merge-cap-segments.ts                 # dry run, whole table
//   DATABASE_URL=… bun scripts/merge-cap-segments.ts --apply --sleep-ms 500
//   DATABASE_URL=… bun scripts/merge-cap-segments.ts --apply --after sbx_01K… --max-chunks 50
//
// THIS IS OPTIONAL CLEANUP. The writer fix alone stops new cap rows. The
// month-to-date readers (spend-local, the gate's refresh, usagePeriod) filter
// on an equality on period_start, so from the next period rollover they read
// only that period's segments, which the fixed writer keeps small; they need
// no merge. The merge only shrinks reads that span the already-bloated
// periods: all-time and windowed usage, invoices for those months.
//
// The dry run (the default) is one read-only SELECT per chunk: no lock, no
// write, no WAL. It reports the runs that would fold; the per-chunk proof runs
// only with --apply.
//
// RUN IT ONLY AFTER every control-plane color isolates truncated settlements
// only. An older writer keeps producing one 'cap' row per long settlement, so
// merging first just leaves the table to regrow; it is still correct either way.
//
// It rewrites financial rows (never their totals), so the applied run on a
// production database is an operator decision, made after a dry run on that
// database.
//
// STOP AND RESUME. Each chunk is one REPEATABLE READ transaction over the next
// --chunk sandbox ids and prints the id it ended at. The control plane can keep
// running: the sampler's writes land on open rows the merge never touches, and
// the chunk's checks read one snapshot, so they do not fail on them. Pass it back as --after to continue.
// Interrupting is safe: a chunk either commits whole or not at all, and a merged
// run is one row, so a re-run finds nothing more to do there.
//
// Use a direct (non-pooler) DATABASE_URL. The statement timeout is raised with
// set_config(..., true) inside each chunk's transaction only.
//
// THE READERS ONLY GET FASTER ONCE THE HEAP IS COMPACTED. DELETE marks rows
// dead and autovacuum makes the space reusable, which stops the table growing,
// but an org's surviving rows still sit on every page they sat on before, so a
// month-to-date read touches the same pages. Measured on a prod-shaped copy
// (2.4 M rows, 4 ms per read): the founder org's read was 47 k blocks before the
// merge, 47 k after it, and 14.5 k (warm: 7.8 s -> 0.11 s) only after the table
// was rewritten. On a live database that rewrite is pg_repack; VACUUM FULL takes
// an ACCESS EXCLUSIVE lock for its whole duration and blocks every settlement.
// Confirm the target database offers pg_repack (pg_available_extensions) before
// applying: without the rewrite the merge costs its WAL and buys readers little.
//
// Budget: ~100-140 s and ~200 MB of WAL per 200-sandbox chunk on that copy,
// almost all of it full-page images of the scattered heap and index pages. Pass
// --statement-timeout-ms well above a dry run's per-chunk ms: an applied chunk also
// locks, runs the checks twice and writes.

import postgres from 'postgres';
import { mergeCapSegmentsChunk } from '../src/billingSegmentMerge';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const int = (name: string, dflt: number) => {
  const v = arg(name);
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) die(`--${name} must be a non-negative integer`);
  return n;
};

function die(msg: string): never {
  console.error(`[merge-cap-segments] ${msg}`);
  process.exit(2);
}

const url = process.env.DATABASE_URL;
if (!url) die('DATABASE_URL is required.');

const apply = flag('apply');
const chunk = int('chunk', 200);
const sleepMs = int('sleep-ms', 200);
const maxChunks = int('max-chunks', 0);
const timeoutMs = int('statement-timeout-ms', 120_000);
let after = arg('after') ?? '';

// max:1 -- a maintenance job must never compete with the control plane's pool.
const pg = postgres(url!, { max: 1, prepare: false, idle_timeout: 10, onnotice: () => {} });

const total = { chunks: 0, runs: 0, members: 0, deleted: 0 };
try {
  console.log(`[merge-cap-segments] ${apply ? 'APPLY' : 'dry run'} chunk=${chunk} after=${JSON.stringify(after)}`);
  for (;;) {
    const r = await mergeCapSegmentsChunk(pg, { after, sandboxes: chunk, apply, statementTimeoutMs: timeoutMs });
    if (r.through == null) break;
    total.chunks++; total.runs += r.runs; total.members += r.members; total.deleted += r.deleted;
    console.log(`[merge-cap-segments] ${apply ? 'merged' : 'would merge'} (${r.after || '∅'}, ${r.through}] `
      + `runs=${r.runs} rows=${r.members} -> ${r.runs} deleted=${r.deleted} ms=${r.ms}`);
    after = r.through;
    if (maxChunks > 0 && total.chunks >= maxChunks) break;
    if (sleepMs > 0) await Bun.sleep(sleepMs);
  }
  console.log(`[merge-cap-segments] done chunks=${total.chunks} runs=${total.runs} `
    + `rows=${total.members} -> ${total.runs} deleted=${total.deleted} resume=--after ${after || '∅'}`
    + (apply ? '' : '  (dry run: nothing written)'));
} catch (e: any) {
  console.error(`[merge-cap-segments] stopped at --after ${after || '∅'}: ${e?.message ?? e}`);
  process.exitCode = 1;
} finally {
  await pg.end();
}
