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

dbTest('an unfiltered count is exact below the cap', async () => {
  const { total, exact } = await boundedCount(sql.raw(`SELECT 1 FROM ${T}`));
  expect(total).toBe(25);
  expect(exact).toBe(true);
});

// A filtered request must not pay for a count at all: the search predicate is
// `lower(col) LIKE '%q%'`, which no index can serve, so counting it is a
// guaranteed full scan of the table — the exact cost this change removes.
dbTest('a filtered request refuses to count rather than scanning', async () => {
  const { total, exact } = await boundedCount(null);
  expect(total).toBeNull();
  expect(exact).toBe(false);
});

test('the cap is a real bound, not a formality', () => {
  expect(COUNT_CAP).toBeGreaterThan(0);
  expect(COUNT_CAP).toBeLessThanOrEqual(50_000);
});
