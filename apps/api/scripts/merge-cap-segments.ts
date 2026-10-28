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
// RUN IT ONLY AFTER every control-plane color isolates truncated settlements
// only. An older writer keeps producing one 'cap' row per long settlement, so
// merging first just leaves the table to regrow; it is still correct either way.
//
// It rewrites financial rows (never their totals), so the applied run on a
// production database is an operator decision, made after a dry run on that
// database.
//
// STOP AND RESUME. Each chunk is one transaction over the next --chunk sandbox
// ids and prints the id it ended at. Pass it back as --after to continue.
// Interrupting is safe: a chunk either commits whole or not at all, and a merged
// run is one row, so a re-run finds nothing more to do there.
//
// Use a direct (non-pooler) DATABASE_URL. The statement timeout is raised with
// set_config(..., true) inside each chunk's transaction only.
//
// DELETE marks rows dead; autovacuum makes the space reusable by the table.
// No VACUUM FULL is needed for the readers to benefit: with fewer rows per org
// the planner goes back to the (org_id, period_start) index.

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
