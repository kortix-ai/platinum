import { expect, test } from 'bun:test';
import { migrateRetrying, type LockHolder } from './migrateRetry';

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

const holder = (over: Partial<LockHolder> = {}): LockHolder => ({
  pid: 7, app: 'platinum-cp-catalog-1', state: 'idle in transaction', xactS: 3900, idleS: 3900,
  tables: 'host_commands,volume_mounts', ...over,
});
const timedOut = () => pgErr('55P03', 'canceling statement due to lock timeout');
const logged = async <T>(f: () => Promise<T>) => {
  const lines: string[] = [];
  const { warn, error } = console;
  console.warn = (...a: any[]) => { lines.push(a.join(' ')); };
  console.error = (...a: any[]) => { lines.push(a.join(' ')); };
  try { return { out: await f().then((v) => v, (e) => e), lines }; }
  finally { console.warn = warn; console.error = error; }
};

test('a lock timeout behind a stuck idle transaction fails at once and names it (prod 2026-11-07)', async () => {
  let runs = 0;
  const { out, lines } = await logged(() => migrateRetrying(async () => { runs++; throw timedOut(); },
    [1, 1], noSleep, async () => [holder()]));
  expect((out as any).code).toBe('55P03');
  expect(runs).toBe(1);
  expect(lines.join('\n')).toContain('pid=7 app=platinum-cp-catalog-1');
  expect(lines.join('\n')).toContain('tables=host_commands,volume_mounts');
  expect(lines.join('\n')).toContain('not retrying: pid 7');
});

test('a holder that is busy or only briefly idle does not stop the retry', async () => {
  for (const h of [holder({ state: 'active' }), holder({ idleS: 59 })]) {
    let runs = 0;
    const { out } = await logged(() => migrateRetrying(async () => {
      if (++runs === 1) throw timedOut();
      return 'applied';
    }, [1, 1], noSleep, async () => [h]));
    expect(out as any).toBe('applied');
    expect(runs).toBe(2);
  }
});

test('the last attempt still names the holders', async () => {
  const { out, lines } = await logged(() => migrateRetrying(async () => { throw timedOut(); },
    [1], noSleep, async () => [holder({ state: 'active' })]));
  expect((out as any).code).toBe('55P03');
  expect(lines.filter((l) => l.includes('lock holder: pid=7'))).toHaveLength(2);
});

test('a failed holder lookup changes nothing: the retry and the original error stand', async () => {
  let runs = 0;
  const { out } = await logged(() => migrateRetrying(async () => { runs++; throw timedOut(); },
    [1, 1], noSleep, async () => { throw new Error('lookup failed'); }));
  expect((out as any).code).toBe('55P03');
  expect(runs).toBe(3);
});

test('a deadlock does not ask who holds locks: Postgres already ended the cycle', async () => {
  let asked = 0, runs = 0;
  await logged(() => migrateRetrying(async () => {
    if (++runs === 1) throw pgErr('40P01', 'deadlock detected');
    return 'applied';
  }, [1], noSleep, async () => { asked++; return [holder()]; }));
  expect(asked).toBe(0);
  expect(runs).toBe(2);
});
