// A VOLUME NOBODY HAS EVER MEASURED MUST BE SAMPLED FIRST, NOT LAST.
//
// `reconcileScheduledJuicefsUsage` picks its candidates with
//
//   WHERE usage_reconciled_at IS NULL OR usage_reconciled_at < <stale>
//   ORDER BY usage_reconciled_at
//   LIMIT perCycleLimit          -- fixed at 1 (reconciler.ts:3080)
//
// A NULL `usage_reconciled_at` means the volume has never been observed at all,
// which is the OLDEST a volume can be. But Postgres orders ASC **NULLS LAST**,
// so the bare ORDER BY sorted precisely those volumes to the BACK of the queue,
// behind every volume that already has a reading — the exact inverse of the
// intent, and of what the "oldest first" drain is for.
//
// It bites because the drain is one volume per 10-second cycle while creation is
// not rate-limited anywhere near that (juicefsVolumeCreatePerMinute allows
// 1,000). A tenant that bulk-creates builds a backlog, and a volume created
// after it queues behind the whole thing. Simulated against this predicate and
// this limit, a new volume's FIRST usage sample was delayed 0.3 h at 200
// volumes, 2.4 h at 1,000 and 5.1 h at 2,000 — versus immediately with NULLS
// FIRST.
//
// Asserted against a real Postgres rather than in JS, because the whole defect
// IS the database's default null ordering: a hand-written comparator would have
// "passed" on the broken build.
//
// Run: `DATABASE_URL=... bun test src/juicefsUsageSampleOrder.int.test.ts`
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import {
  JUICEFS_USAGE_SAMPLES_PER_MINUTE, JUICEFS_USAGE_MIN_INTERVAL_MINUTES, juicefsUsageSamplingPlan,
} from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) await pg.end({ timeout: 5 }); });

/**
 * The candidate query's ordering, over a fixture table with the same column
 * shape. A temp table rather than `volumes` so this suite never competes with a
 * live rig's rows for the one-per-cycle slot, and never has to write to a table
 * other lanes are reading.
 */
async function pickOrder(nullsFirst: boolean): Promise<string[]> {
  const order = nullsFirst
    ? pg!`ORDER BY usage_reconciled_at ASC NULLS FIRST`
    : pg!`ORDER BY usage_reconciled_at`;
  const rows = await pg!`
    WITH v(id, usage_reconciled_at) AS (VALUES
      ('sampled_oldest', now() - interval '60 minutes'),
      ('sampled_older',  now() - interval '45 minutes'),
      ('sampled_recent', now() - interval '20 minutes'),
      ('NEVER_SAMPLED',  NULL::timestamptz)
    )
    SELECT id FROM v
     WHERE usage_reconciled_at IS NULL
        OR usage_reconciled_at < now() - interval '15 minutes'
    ${order}`;
  return rows.map((r: any) => String(r.id));
}

dbTest('Postgres really does order NULLS LAST by default — the premise of this test', async () => {
  // Stated rather than assumed: if this ever stopped being true the fix below
  // would be a no-op and the test would be asserting nothing.
  const bare = await pickOrder(false);
  expect(bare[bare.length - 1]).toBe('NEVER_SAMPLED');
});

dbTest('the never-sampled volume is the FIRST candidate, not the last', async () => {
  const order = await pickOrder(true);
  expect(order[0]).toBe('NEVER_SAMPLED');
  // And the rest still drain oldest-first behind it.
  expect(order.slice(1)).toEqual(['sampled_oldest', 'sampled_older', 'sampled_recent']);
});

dbTest('with the one-per-cycle limit, that IS the whole cycle', async () => {
  // perCycleLimit is 1 at every fleet size (reconciler.ts:3080), so "sorts
  // first" and "is sampled this cycle" are the same statement — which is why
  // the ordering, not the batch size, is the entire policy here.
  for (const volumes of [0, 100, 1_000, 10_000]) {
    expect(juicefsUsageSamplingPlan(volumes).perCycleLimit).toBe(1);
  }
  const order = await pickOrder(true);
  expect(order.slice(0, 1)).toEqual(['NEVER_SAMPLED']);
});

dbTest('both usage samplers emit NULLS FIRST in the SQL they actually run', async () => {
  // The tests above prove what the ORDERING must be; this one proves the two
  // production call sites still ask for it. A refactor back to the drizzle
  // shorthand `orderBy(col)` silently reinstates NULLS LAST and would otherwise
  // pass every test in this file.
  const { readFileSync } = await import('node:fs');
  const here = new URL('.', import.meta.url).pathname;
  for (const f of ['reconciler.ts', 'api/juicefsGitWorkspaces.ts']) {
    const src = readFileSync(here + f, 'utf8');
    expect(src.includes('usageReconciledAt} ASC NULLS FIRST')).toBe(true);
    // And nothing left ordering by the column bare.
    expect(/orderBy\((?:volumes|juicefsGitProjects)\.usageReconciledAt\)/.test(src)).toBe(false);
  }
});

dbTest('the rate budget is unchanged by the ordering fix', async () => {
  // Guard against "fixing" starvation by raising the drain rate: the budget is
  // what stops one large tenant crowding deletes and attaches off the host
  // command queue, and it must survive this change untouched.
  expect(JUICEFS_USAGE_SAMPLES_PER_MINUTE).toBe(6);
  expect(JUICEFS_USAGE_MIN_INTERVAL_MINUTES).toBe(15);
  expect(juicefsUsageSamplingPlan(155).intervalMinutes).toBe(26);
});
