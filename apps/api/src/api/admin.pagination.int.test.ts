// Regression tests for the admin list-endpoint pagination contract.
//
// The bug these exist to prevent shipped once and was caught in review: with the
// pagination total capped, `has_more` was derived as `!exact || …`. A saturated
// count made has_more permanently true, so the next button stayed enabled past
// the end of the data and every page beyond the cap came back empty — while the
// pager cheerfully reported "15,001–15,050 of 10,000+".
//
// has_more must therefore come from the ROWS, never from the total.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { DB_READY, dbTest } from '../test/integration';
import { pageRows, boundedCount, COUNT_CAP } from './admin';

const T = 'pt_pagination_probe';

beforeAll(async () => {
  if (!DB_READY) return;
  await db.execute(sql.raw(`DROP TABLE IF EXISTS ${T}`));
  await db.execute(sql.raw(`CREATE TABLE ${T} (id int primary key, label text)`));
  await db.execute(sql.raw(
    `INSERT INTO ${T} SELECT g, CASE WHEN g = 7 THEN 'needle' ELSE 'hay' END FROM generate_series(1, 25) g`));
});

afterAll(async () => {
  if (!DB_READY) return;
  await db.execute(sql.raw(`DROP TABLE IF EXISTS ${T}`));
});

const all = () => sql.raw(`SELECT id FROM ${T} ORDER BY id`);

dbTest('a full page reports has_more, and returns exactly `limit` rows', async () => {
  const { rows, hasMore } = await pageRows(all(), 10, 0);
  expect(rows.length).toBe(10);            // the +1 over-fetch must not leak out
  expect(hasMore).toBe(true);
});

dbTest('the last full page reports has_more=false when nothing follows', async () => {
  const { rows, hasMore } = await pageRows(all(), 5, 20);   // rows 21..25 of 25
  expect(rows.length).toBe(5);
  expect(hasMore).toBe(false);
});

dbTest('a short final page reports has_more=false', async () => {
  const { rows, hasMore } = await pageRows(all(), 10, 20);  // rows 21..25
  expect(rows.length).toBe(5);
  expect(hasMore).toBe(false);
});

// THE REGRESSION. Past the end of the data there is nothing more, and the pager
// must be able to stop. Under the old `!exact || …` rule this returned true.
dbTest('paging past the end reports has_more=false and no rows', async () => {
  const { rows, hasMore } = await pageRows(all(), 10, 999);
  expect(rows.length).toBe(0);
  expect(hasMore).toBe(false);
});

dbTest('offsets walk the whole table exactly once, then terminate', async () => {
  const seen: number[] = [];
  let offset = 0, guard = 0;
  for (;;) {
    if (++guard > 50) throw new Error('pager did not terminate — has_more is stuck true');
    const { rows, hasMore } = await pageRows(all(), 7, offset);
    seen.push(...rows.map((r: any) => Number(r.id)));
    if (!hasMore) break;
    offset += 7;
  }
  expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
});

dbTest('an unfiltered count is exact below the cap, ignoring the floor', async () => {
  const { total, exact } = await boundedCount(sql.raw(`SELECT 1 FROM ${T}`), 7);
  expect(total).toBe(25);          // the real count wins over `atLeast`
  expect(exact).toBe(true);
});

// A hot table past the cap is answered from the planner's estimate: counting
// 10,001 host_commands rows took 11.7 s on prod (2026-11-09), each entry a heap
// fetch. Small tables named the same way still get the exact count.
dbTest('a table far past the cap reads "more than the cap" from its estimate; a small one stays exact', async () => {
  const big = `${T}_big`;
  await db.execute(sql.raw(`CREATE TABLE ${big} AS SELECT g AS id FROM generate_series(1, ${COUNT_CAP * 5 + 1000}) g`));
  try {
    await db.execute(sql.raw(`ANALYZE ${big}`));
    expect(await boundedCount(sql.raw(`SELECT 1 FROM ${big}`), 50, { table: big })).toEqual({ total: COUNT_CAP, exact: false });
    // Without the hint the old bounded scan answers the same, the slow way.
    expect(await boundedCount(sql.raw(`SELECT 1 FROM ${big}`), 50)).toEqual({ total: COUNT_CAP, exact: false });
    await db.execute(sql.raw(`ANALYZE ${T}`));
    expect(await boundedCount(sql.raw(`SELECT 1 FROM ${T}`), 7, { table: T })).toEqual({ total: 25, exact: true });
    // A table never analyzed (reltuples -1) falls through to the exact count.
    expect(await boundedCount(sql.raw(`SELECT 1 FROM ${T}`), 7, { table: 'no_such_table_xyz' })).toEqual({ total: 25, exact: true });
  } finally {
    await db.execute(sql.raw(`DROP TABLE IF EXISTS ${big}`));
  }
});

// A filtered request must not pay for a count at all: the search predicate is
// `lower(col) LIKE '%q%'`, which the current B-tree indexes cannot serve, so
// counting it scans the table — the exact cost this change removes.
dbTest('a filtered request declines to count rather than scanning', async () => {
  const { total, exact } = await boundedCount(null, 50);
  expect(total).toBe(50);          // what this page proves exists
  expect(exact).toBe(false);
});

// DEPLOY-SAFETY INVARIANT. `total` must never be null on the wire: the admin
// panel deploys on a separate pipeline, and the bundle currently in production
// renders `total.toLocaleString()` guarded only by `total === 0`, with no error
// boundary anywhere in apps/web. A null would white-screen the whole panel the
// moment anyone typed into the audit search box. A number is always safe — the
// old bundle understates, the new one renders "50+".
dbTest('a declined count still returns a NUMBER, never null', async () => {
  for (const atLeast of [0, 1, 50, 12345]) {
    const { total, exact } = await boundedCount(null, atLeast);
    expect(typeof total).toBe('number');
    expect(total).toBe(atLeast);
    expect(exact).toBe(false);
  }
});

dbTest('a declined count can report the over-fetched next row in its lower bound', async () => {
  const { rows, hasMore } = await pageRows(all(), 10, 0);
  const { total, exact } = await boundedCount(
    null,
    rows.length + (hasMore ? 1 : 0),
  );
  expect(hasMore).toBe(true);
  expect(total).toBe(11);          // ten returned rows plus the proven next row
  expect(exact).toBe(false);
});

test('the cap is a real bound, not a formality', () => {
  expect(COUNT_CAP).toBeGreaterThan(0);
  expect(COUNT_CAP).toBeLessThanOrEqual(50_000);
});

// Pagination over a NON-TOTAL order is not stable: rows sharing the ORDER BY key
// can land on either side of a page boundary between queries, so a walk both
// duplicates and silently SKIPS rows. Found by a 42k-row walk against a 227k-row
// audit table at ~4.9 rows per distinct timestamp: 52 duplicates, and therefore
// 52 rows that a reader paging through an audit log would never have seen.
// Every paginated admin query now carries `id` as a tiebreaker.
dbTest('ties in the sort key do not duplicate or drop rows across pages', async () => {
  const TT = 'pt_tiebreak_probe';
  await db.execute(sql.raw(`DROP TABLE IF EXISTS ${TT}`));
  await db.execute(sql.raw(`CREATE TABLE ${TT} (id text primary key, created_at timestamptz)`));
  // 120 rows over just 3 timestamps — 40-way ties, far denser than production.
  await db.execute(sql.raw(
    `INSERT INTO ${TT} SELECT 'r'||lpad(g::text,4,'0'), now() - ((g % 3) || ' hours')::interval
       FROM generate_series(1, 120) g`));
  try {
    const seen: string[] = [];
    let offset = 0;
    for (;;) {
      const { rows, hasMore } = await pageRows(
        sql.raw(`SELECT id FROM ${TT} ORDER BY created_at DESC, id DESC`), 7, offset);
      seen.push(...rows.map((r: any) => r.id));
      if (!hasMore) break;
      offset += 7;
    }
    expect(seen.length).toBe(120);
    expect(new Set(seen).size).toBe(120);   // no duplicates AND nothing skipped
  } finally {
    await db.execute(sql.raw(`DROP TABLE IF EXISTS ${TT}`));
  }
});
