// Without PT_DATABASE_URL_GLOBAL the global handle IS the local one.
import { test, expect, mock } from 'bun:test';

const fakeDb = { tag: 'local-db' };
const fakeSql = { tag: 'local-sql' };
mock.module('./client', () => ({ db: fakeDb, sql: fakeSql, url: 'postgres://u:p@h:5432/x', makeClient: () => { throw new Error('must not build a client'); } }));

test('unset → dbGlobal === db, sqlGlobal === sql, not separate', async () => {
  delete process.env.PT_DATABASE_URL_GLOBAL;
  const m = await import('./global');
  expect(m.GLOBAL_DB_IS_SEPARATE).toBe(false);
  expect(m.dbGlobal).toBe(fakeDb as any);
  expect(m.sqlGlobal).toBe(fakeSql as any);
});
