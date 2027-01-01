// applyEachInItsOwnTransaction (applyEach.ts) against a recording client: one transaction per pending migration,
// drizzle's pending rule and ledger row, and a failure that keeps the migrations before it.
import { expect, test } from 'bun:test';
import { applyEachInItsOwnTransaction, pendingMigrations, type Migration } from './applyEach';

const m = (n: number, sql: string[] = [`select ${n}`]): Migration => ({ sql, folderMillis: 1000 + n, hash: `h${n}` });

function client(lastCreatedAt?: number, failOn?: string) {
  const log: string[] = [];
  let tx = 0;
  const c = {
    log,
    unsafe: async (q: string, params?: any[]) => {
      log.push(`outside: ${q.split(' ').slice(0, 3).join(' ')}`);
      if (q.startsWith('select created_at')) return lastCreatedAt === undefined ? [] : [{ created_at: String(lastCreatedAt) }];
      return [];
    },
    begin: async <T>(fn: (t: any) => Promise<T>) => {
      const id = ++tx;
      log.push(`begin ${id}`);
      const t = {
        unsafe: async (q: string, params?: any[]) => {
          if (failOn && q === failOn) { log.push(`rollback ${id}`); throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); }
          log.push(`tx ${id}: ${q.startsWith('insert') ? `ledger ${params?.[0]} ${params?.[1]}` : q}`);
          return [];
        },
      };
      const r = await fn(t);
      log.push(`commit ${id}`);
      return r;
    },
  };
  return c;
}

const setup = async (tx: any) => { await tx.unsafe('set local lock_timeout'); };

test('each pending migration gets its own transaction: setup first, its statements, its ledger row, commit', async () => {
  const c = client(undefined);
  const applied = await applyEachInItsOwnTransaction(c, [m(1, ['a1', 'a2']), m(2, ['b1'])], setup);
  expect(applied).toEqual(['h1', 'h2']);
  expect(c.log.filter((l) => !l.startsWith('outside'))).toEqual([
    'begin 1', 'tx 1: set local lock_timeout', 'tx 1: a1', 'tx 1: a2', 'tx 1: ledger h1 1001', 'commit 1',
    'begin 2', 'tx 2: set local lock_timeout', 'tx 2: b1', 'tx 2: ledger h2 1002', 'commit 2',
  ]);
});

test('drizzle\'s pending rule: only migrations newer than the newest ledger row run', async () => {
  expect(pendingMigrations([m(1), m(2), m(3)], 1002).map((x) => x.hash)).toEqual(['h3']);
  expect(pendingMigrations([m(1), m(2)], undefined).map((x) => x.hash)).toEqual(['h1', 'h2']);
  const c = client(1001);
  expect(await applyEachInItsOwnTransaction(c, [m(1), m(2), m(3)], setup)).toEqual(['h2', 'h3']);
});

test('nothing pending: no transaction at all', async () => {
  const c = client(1009);
  expect(await applyEachInItsOwnTransaction(c, [m(1), m(2)], setup)).toEqual([]);
  expect(c.log.some((l) => l.startsWith('begin'))).toBe(false);
});

test('a failure rolls back that migration only: the one before it stays committed, the one after never starts', async () => {
  const c = client(undefined, 'b1');
  const err: any = await applyEachInItsOwnTransaction(c, [m(1, ['a1']), m(2, ['b1']), m(3, ['c1'])], setup).catch((e) => e);
  expect(err.code).toBe('40P01');
  expect(c.log).toContain('commit 1');
  expect(c.log).toContain('rollback 2');
  expect(c.log).not.toContain('commit 2');
  expect(c.log.some((l) => l.includes('c1'))).toBe(false);
});

test('blank statements between breakpoints are skipped', async () => {
  const c = client(undefined);
  await applyEachInItsOwnTransaction(c, [m(1, ['a1', '  \n', ''])], setup);
  expect(c.log.filter((l) => l.startsWith('tx 1:'))).toEqual(['tx 1: set local lock_timeout', 'tx 1: a1', 'tx 1: ledger h1 1001']);
});

test('a ledger name that is not a plain identifier is refused before any SQL', async () => {
  const c = client(undefined);
  await expect(applyEachInItsOwnTransaction(c, [m(1)], setup, { schema: 'x"; drop', table: 't' })).rejects.toThrow('bad ledger name');
  expect(c.log).toEqual([]);
});
