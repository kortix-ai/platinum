import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The CAS live set reads every live snapshotted sandbox (prod 2026-11-03: 66,849
// rows, two thirds of the table). With random_page_cost 1.1 the planner chose
// an index walk over sandboxes_created_idx that took ~29 s and timed out the
// hosts' chunk-manifest calls; the heap-order read took 3.4 s. A plan choice
// is invisible to the integration suites (casGC.*.int.test.ts check the rows),
// so pin the setting to the read.

test('the live-set sandbox read runs with index scans off, in its own transaction', () => {
  const src = readFileSync(join(import.meta.dir, 'casGC.ts'), 'utf8');
  const body = src.slice(src.indexOf('async function readLiveSet'), src.indexOf('async function replicasHeldBy'));
  expect(body).toMatch(/const snaps = \(await sql\.begin\(async \(tx: any\) => \{\s+await tx`SET LOCAL enable_indexscan = off`;\s+return tx`\s+SELECT s\.id, s\.host_id/);
  expect(body).not.toMatch(/SET enable_indexscan/);   // never session-wide on a pooled connection
});
