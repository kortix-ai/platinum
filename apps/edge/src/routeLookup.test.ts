// The bounded database route lookup (routeLookup.ts). The incident it answers:
// kortix-ai/platinum#3249, 2026-11-11 — a pooled Postgres query hung 490 s on
// two prod hosts and every preview on them hung with it. These pin the contract:
// an answer within the deadline, never a hang; one pool reset per burst; a short
// breaker that sheds instead of queueing.

import { describe, expect, test } from 'bun:test';
import { makeRouteLookup, msFromEnv, withDeadline, isTimedOut } from './routeLookup';

type R = { id: string };
const never = <T>() => new Promise<T>(() => {});

function harness(query: (id: string) => Promise<R | null>, timeoutMs = 30, breakerMs = 200) {
  let t = 0;
  const resets: number[] = [];
  const logs: string[] = [];
  const lk = makeRouteLookup<R>({
    query, timeoutMs, breakerMs,
    resetPool: () => { resets.push(t); },
    now: () => t, log: (l) => logs.push(l),
  });
  return { lk, resets, logs, advance: (ms: number) => { t += ms; } };
}

describe('routeLookup', () => {
  test('a row is a route, an empty result is none, and nothing is reset', async () => {
    const h = harness(async (id) => (id === 'a' ? { id } : null));
    expect(await h.lk.lookup('a')).toEqual({ kind: 'route', route: { id: 'a' } });
    expect(await h.lk.lookup('b')).toEqual({ kind: 'none' });
    expect(h.resets).toEqual([]);
  });

  test('a query that never answers is unavailable within the deadline, not a hang', async () => {
    const h = harness(() => never<R | null>(), 30);
    const t0 = performance.now();
    const r = await h.lk.lookup('a');
    const took = performance.now() - t0;
    expect(r).toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(took).toBeLessThan(500);
    expect(h.resets.length).toBe(1);
    expect(h.logs.join('\n')).toContain('route-lookup-unavailable');
  });

  test('a burst that times out together resets the pool once', async () => {
    const h = harness(() => never<R | null>(), 30);
    const all = await Promise.all([h.lk.lookup('a'), h.lk.lookup('b'), h.lk.lookup('c')]);
    expect(all.every((r) => r.kind === 'unavailable')).toBe(true);
    expect(h.resets.length).toBe(1);
  });

  test('the breaker sheds at once while open, then the database is tried again', async () => {
    let answer: () => Promise<R | null> = () => never();
    const h = harness((id) => answer().then((r) => r ?? null), 30, 200);
    expect((await h.lk.lookup('a')).kind).toBe('unavailable');
    const t0 = performance.now();
    expect(await h.lk.lookup('a')).toEqual({ kind: 'unavailable', reason: 'breaker-open' });
    expect(performance.now() - t0).toBeLessThan(20);
    h.advance(201);
    answer = async () => ({ id: 'a' });
    expect(await h.lk.lookup('a')).toEqual({ kind: 'route', route: { id: 'a' } });
    const s = h.lk.drainStats();
    expect(s).toEqual({ db: 2, none: 0, timeouts: 1, errors: 0, shed: 1 });
    expect(h.lk.drainStats()).toEqual({ db: 0, none: 0, timeouts: 0, errors: 0, shed: 0 });
  });

  test('a failing query is unavailable, does not open the breaker, and does not reset', async () => {
    let fail = true;
    const h = harness(async (id) => { if (fail) throw new Error('connection reset'); return { id }; });
    expect(await h.lk.lookup('a')).toEqual({ kind: 'unavailable', reason: 'error' });
    expect(h.resets).toEqual([]);
    fail = false;
    expect(await h.lk.lookup('a')).toEqual({ kind: 'route', route: { id: 'a' } });
  });

  test('a rejection that lands after the deadline is not an unhandled rejection', async () => {
    let reject!: (e: Error) => void;
    const h = harness(() => new Promise<R | null>((_, rj) => { reject = rj; }), 20);
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      expect((await h.lk.lookup('a')).kind).toBe('unavailable');
      reject(new Error('CONNECTION_DESTROYED'));
      await Bun.sleep(20);
      expect(unhandled).toBe(0);
    } finally { process.off('unhandledRejection', onUnhandled); }
  });

  test('withDeadline returns the value when it is first, and leaves no timer behind', async () => {
    expect(await withDeadline(Promise.resolve(7), 1000)).toBe(7);
    expect(isTimedOut(await withDeadline(never<number>(), 10))).toBe(true);
  });

  test('msFromEnv keeps the default for anything that is not a positive integer', () => {
    expect(msFromEnv(undefined, 1500)).toBe(1500);
    expect(msFromEnv('', 1500)).toBe(1500);
    expect(msFromEnv('abc', 1500)).toBe(1500);
    expect(msFromEnv('0', 1500)).toBe(1500);
    expect(msFromEnv('-5', 1500)).toBe(1500);
    expect(msFromEnv('2.5', 1500)).toBe(1500);
    expect(msFromEnv('800', 1500)).toBe(800);
  });
});
