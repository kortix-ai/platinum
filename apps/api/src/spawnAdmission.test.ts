import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  __resetSpawnAdmissionForTest,
  SpawnAdmissionBusyError,
  spawnAdmissionCounters,
  withSpawnAdmission,
} from './spawnAdmission';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => {
  __resetSpawnAdmissionForTest();
});

describe('sandbox create admission', () => {
  test('serializes the same org/region before entering the body', async () => {
    const releaseFirst = deferred();
    const firstEntered = deferred();
    const order: string[] = [];

    const first = withSpawnAdmission('org-a:us', undefined, async () => {
      order.push('first-enter');
      firstEntered.resolve();
      await releaseFirst.promise;
      order.push('first-exit');
    });
    await firstEntered.promise;

    const second = withSpawnAdmission('org-a:us', undefined, async () => {
      order.push('second-enter');
    });
    await Bun.sleep(0);

    expect(order).toEqual(['first-enter']);
    expect(spawnAdmissionCounters()).toEqual({ active: 1, waiting: 1, shed: 0 });

    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-enter', 'first-exit', 'second-enter']);
    expect(spawnAdmissionCounters()).toEqual({ active: 0, waiting: 0, shed: 0 });
  });

  test('allows different org/region keys to run concurrently', async () => {
    const release = deferred();
    let entered = 0;

    const a = withSpawnAdmission('org-a:us', undefined, async () => {
      entered++;
      await release.promise;
    });
    const b = withSpawnAdmission('org-b:us', undefined, async () => {
      entered++;
      await release.promise;
    });
    await Bun.sleep(0);

    expect(entered).toBe(2);
    expect(spawnAdmissionCounters().active).toBe(2);
    release.resolve();
    await Promise.all([a, b]);
  });

  test('bounds one hot key instead of allowing an unbounded pool convoy', async () => {
    const release = deferred();
    const first = withSpawnAdmission('org-hot:us', undefined, () => release.promise);
    const queued = Array.from({ length: 16 }, () =>
      withSpawnAdmission('org-hot:us', undefined, async () => {}));

    expect(spawnAdmissionCounters()).toEqual({ active: 1, waiting: 16, shed: 0 });
    await expect(withSpawnAdmission('org-hot:us', undefined, async () => {}))
      .rejects.toBeInstanceOf(SpawnAdmissionBusyError);
    expect(spawnAdmissionCounters().shed).toBe(1);

    release.resolve();
    await Promise.all([first, ...queued]);
    expect(spawnAdmissionCounters()).toEqual({ active: 0, waiting: 0, shed: 1 });
  });

  test('releases the lane when the admitted body throws', async () => {
    await expect(withSpawnAdmission('org-a:us', undefined, async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    let entered = false;
    await withSpawnAdmission('org-a:us', undefined, async () => { entered = true; });
    expect(entered).toBe(true);
    expect(spawnAdmissionCounters().active).toBe(0);
  });

  test('removes an aborted waiter and leaves the active request alone', async () => {
    const release = deferred();
    const first = withSpawnAdmission('org-a:us', undefined, () => release.promise);
    const controller = new AbortController();
    const waiting = withSpawnAdmission('org-a:us', controller.signal, async () => {});

    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(SpawnAdmissionBusyError);
    expect(spawnAdmissionCounters()).toEqual({ active: 1, waiting: 0, shed: 1 });

    release.resolve();
    await first;
  });
});

describe('create-route integration guards', () => {
  const source = readFileSync(new URL('./api/sandboxes.ts', import.meta.url), 'utf8');

  test('the admitted body owns transaction checkout; the advisory lock remains inside it', () => {
    expect(source).toContain(
      'const runSpawnTransaction = () => withRetry(() => db.transaction(async (tx) => {');
    expect(source).toContain(
      'withSpawnAdmission(spawnLockKey, c.req.raw.signal, runSpawnTransaction)');
    expect(source).toContain('select pg_advisory_xact_lock(hashtext(${spawnLockKey!}))');
  });

  test('both post-create state loops use the reduced shared poll cadence', () => {
    expect(source).toContain('const SANDBOX_STATE_POLL_MS = 500;');
    expect(source.match(/Bun\.sleep\(SANDBOX_STATE_POLL_MS\)/g)).toHaveLength(2);
  });
});
