// The prepared-statement decision: direct endpoints on, PgBouncer off, env wins.
import { test, expect } from 'bun:test';
import { dbPrepareFor } from './prepare';

test('a direct endpoint (5432) prepares', () => {
  expect(dbPrepareFor('postgresql://u:p@eu-central-1.pg.psdb.cloud:5432/postgres', undefined)).toBe(true);
  expect(dbPrepareFor('postgres://u:p@127.0.0.1:5432/platinum', undefined)).toBe(true);
});

test('an implicit port (no :port) prepares', () => {
  expect(dbPrepareFor('postgres://u:p@db.internal/platinum', undefined)).toBe(true);
});

test('PgBouncer (6432) does not prepare — a transaction pooler cannot serve prepared statements', () => {
  expect(dbPrepareFor('postgresql://u:p@eu-central-1.pg.psdb.cloud:6432/postgres', undefined)).toBe(false);
});

test('PT_DB_PREPARE overrides the port rule in both directions', () => {
  expect(dbPrepareFor('postgresql://u:p@h:6432/db', '1')).toBe(true);
  expect(dbPrepareFor('postgresql://u:p@h:5432/db', '0')).toBe(false);
});

test('an unparseable URL prepares (the driver will reject the URL itself)', () => {
  expect(dbPrepareFor('not a url', undefined)).toBe(true);
});

import { withPreparedStatements } from './prepare';

function fakeClient() {
  const calls: Array<{ who: string; text: string; opts: any }> = [];
  const mk = (who: string): any => {
    const c: any = () => 'tagged';
    c.unsafe = (text: string, _params?: unknown[], opts?: any) => { calls.push({ who, text, opts }); return Promise.resolve([]); };
    c.begin = (...args: any[]) => { const fn = args[args.length - 1]; return fn(mk(who + '>tx')); };
    c.savepoint = (...args: any[]) => { const fn = args[args.length - 1]; return fn(mk(who + '>sp')); };
    c.options = { parsers: {}, serializers: {} };
    return c;
  };
  return { client: mk('root'), calls };
}

test('unsafe() gets prepare defaulted in; an explicit option still wins', async () => {
  const { client, calls } = fakeClient();
  const p = withPreparedStatements(client, true);
  await p.unsafe('select $1', [1]);
  await p.unsafe('select $1', [1], { prepare: false });
  expect(calls.map((c) => c.opts.prepare)).toEqual([true, false]);
});

test('the transaction client from begin() and the nested one from savepoint() are wrapped too', async () => {
  const { client, calls } = fakeClient();
  const p = withPreparedStatements(client, true);
  await p.begin(async (tx: any) => {
    await tx.unsafe('update x', []);
    await tx.savepoint(async (sp: any) => { await sp.unsafe('insert y', []); });
  });
  expect(calls.map((c) => [c.who, c.opts.prepare])).toEqual([['root>tx', true], ['root>tx>sp', true]]);
});

test('prepare=false is forwarded as false (pooler mode keeps the old behaviour)', async () => {
  const { client, calls } = fakeClient();
  await withPreparedStatements(client, false).unsafe('select 1', []);
  expect(calls[0].opts.prepare).toBe(false);
});

test('everything else passes through untouched', () => {
  const { client } = fakeClient();
  const p = withPreparedStatements(client, true);
  expect(p.options.parsers).toBe(client.options.parsers);
  expect((p as any)()).toBe('tagged');
});
