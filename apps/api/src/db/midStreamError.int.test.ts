// A statement that fails after some of its rows arrived must not leave its row
// count behind (patches/postgres@3.4.9.patch, ReadyForQuery). CommandComplete
// clears `rows`, and a statement that errors never gets one: statement_timeout
// mid-result, a division by zero on row 3. The connection stays up, and the next
// statement on it wrote its rows from the old count, so it resolved with empty
// slots ahead of its own: rows[0] undefined, an existing row read as missing.
// Prod, 2026-11-02 23:55: GET /v1/volumes/:v after a 30 s timeout, "undefined is
// not an object (evaluating 'r.p')" in folderUsage.ts.
import { expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';

const FAILS_ON_ROW_3 = 'SELECT CASE WHEN i < 3 THEN i ELSE 1 / (i - 3) END AS v FROM generate_series(1, 5) i';

for (const prepare of [false, true]) {
  dbTest(`a statement after one that failed mid-result gets exactly its own rows (prepare=${prepare})`, async () => {
    const pg = postgres(url, { max: 1, prepare, onnotice() {} });   // one connection: the next statement lands on it
    try {
      const e: any = await pg.unsafe(FAILS_ON_ROW_3).then(() => null, (err) => err);
      expect(e?.code).toBe('22012');
      const rows = await pg.unsafe(`SELECT 'mine' AS v`);
      expect(rows.length).toBe(1);
      expect(rows[0]?.v).toBe('mine');
      expect(Object.keys(rows)).toEqual(['0']);          // no empty slots ahead of it
    } finally {
      await pg.end({ timeout: 1 });
    }
  });
}

dbTest('the same through .values(), which is how drizzle reads', async () => {
  const pg = postgres(url, { max: 1, onnotice() {} });
  try {
    await pg.unsafe(FAILS_ON_ROW_3).values().then(() => null, () => null);
    const rows = await pg.unsafe(`SELECT 'mine' AS v`).values();
    expect(rows.map((r: any) => r?.[0])).toEqual(['mine']);
  } finally {
    await pg.end({ timeout: 1 });
  }
});
