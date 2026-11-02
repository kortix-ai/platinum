import { expect, test } from 'bun:test';
import { migrateRetrying } from './migrateRetry';

const pgErr = (code: string, message: string) => Object.assign(new Error(message), { code });
const noSleep = async () => {};
const quiet = async <T>(f: () => Promise<T>) => {
  const warn = console.warn; console.warn = () => {};
  try { return await f(); } finally { console.warn = warn; }
};

test('a deadlocked batch is re-run and then applies (prod EU, 2026-10-18)', async () => {
  let runs = 0;
  const out = await quiet(() => migrateRetrying(async () => {
    if (++runs === 1) throw pgErr('40P01', 'deadlock detected');
    return 'applied';
  }, [1, 1], noSleep));
  expect(out).toBe('applied');
  expect(runs).toBe(2);
});

test('a lock timeout is retried too, including when drizzle wraps the error', async () => {
  let runs = 0;
  const out = await quiet(() => migrateRetrying(async () => {
    if (++runs < 3) throw Object.assign(new Error('Failed query'), { cause: pgErr('55P03', 'canceling statement due to lock timeout') });
    return 'applied';
  }, [1, 1], noSleep));
  expect(out).toBe('applied');
  expect(runs).toBe(3);
});

test('it gives up after the last delay and surfaces the original error', async () => {
  let runs = 0;
  const err = await quiet(() => migrateRetrying(async () => { runs++; throw pgErr('40P01', 'deadlock detected'); }, [1, 1], noSleep)
    .then(() => null, (e) => e));
  expect(err?.code).toBe('40P01');
  expect(runs).toBe(3);
});

test('any other failure is not retried: a broken migration must fail the deploy at once', async () => {
  for (const e of [pgErr('42P07', 'relation already exists'), pgErr('23505', 'duplicate key'), new Error('ENOENT')]) {
    let runs = 0;
    const err = await migrateRetrying(async () => { runs++; throw e; }, [1, 1], noSleep).then(() => null, (x) => x);
    expect(err).toBe(e);
    expect(runs).toBe(1);
  }
});
