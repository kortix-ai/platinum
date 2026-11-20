// GET /v1/volumes/limits used_stored_bytes: a read past the statement timeout must not 503 the whole answer
// and must not be re-run on every poll (prod 2026-11-13 22:26/22:29: 35 s, 503, for Kortix).
import { describe, expect, test } from 'bun:test';
import { LIMITS_FAIL_BACKOFF_MS, LIMITS_STORED_TTL_MS, storedBytesCache } from './limitsStoredCache';

function harness() {
  let t = 1_000_000;
  const calls: string[] = [];
  let next: () => Promise<number> = async () => 100;
  const get = storedBytesCache(async (org) => { calls.push(org); return next(); }, () => t);
  return { get, calls, advance: (ms: number) => { t += ms; }, answer: (f: () => Promise<number>) => { next = f; } };
}
/** Let a read that already answered (or failed) settle, as it has long before the next poll. */
const settled = () => new Promise((r) => setTimeout(r, 0));
const timeout = () => Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));

describe('limits stored-bytes cache', () => {
  test('one read per TTL, shared', async () => {
    const h = harness();
    expect(await Promise.all([h.get('o'), h.get('o')])).toEqual([100, 100]);
    h.advance(LIMITS_STORED_TTL_MS - 1); expect(await h.get('o')).toBe(100);
    expect(h.calls).toEqual(['o']);
  });

  test('a failed read serves the last good answer and is not re-run until the backoff ends', async () => {
    const h = harness();
    expect(await h.get('o')).toBe(100);
    h.advance(LIMITS_STORED_TTL_MS); h.answer(timeout);
    expect(await h.get('o')).toBe(100);            // the failing read answers the last good figure, not an error
    expect(h.calls.length).toBe(2);
    await settled();
    for (let i = 0; i < 4; i++) { h.advance(LIMITS_STORED_TTL_MS); expect(await h.get('o')).toBe(100); }
    expect(h.calls.length).toBe(2);                 // no read in the backoff: polls cost nothing
    h.advance(LIMITS_FAIL_BACKOFF_MS); h.answer(async () => 250);
    expect(await h.get('o')).toBe(100);             // asked again after it: the last good figure at once...
    expect(h.calls.length).toBe(3);
    await settled();
    expect(await h.get('o')).toBe(250);             // ...and the read's success ends the backoff for the next caller
    expect(h.calls.length).toBe(3);
  });

  test('without a last good answer a failure still fails, and fails at once inside the backoff', async () => {
    // prod 2026-11-14 01:47-01:50: a deploy emptied the cache, Kortix's read never succeeded, every poll re-ran it
    const h = harness();
    h.answer(timeout);
    await expect(h.get('o')).rejects.toThrow('statement timeout');
    await Promise.resolve();
    h.answer(async () => 7);
    h.advance(LIMITS_STORED_TTL_MS);
    const e = await h.get('o').catch((x) => x);    // inside the backoff: the same error, no read
    expect(e?.code).toBe('57014');
    expect(h.calls.length).toBe(1);
    h.advance(LIMITS_FAIL_BACKOFF_MS);
    expect(await h.get('o')).toBe(7);              // after it, the next caller asks again
    expect(h.calls.length).toBe(2);
  });

  test('past the TTL nobody with a last good answer waits on the read; the next caller gets the new figure', async () => {
    // prod 2026-11-19: an org polling every ~3 min (TTL 2 min) waited on every poll, 16 of 63 over 1 s, up to 7.4 s,
    // whenever a sweep or delete sent the bounded read to the exact org-wide sum
    const h = harness();
    expect(await h.get('o')).toBe(100);
    let release!: (n: number) => void;
    h.answer(() => new Promise<number>((r) => { release = r; }));      // a read that does not answer until released
    h.advance(LIMITS_STORED_TTL_MS);
    expect(await h.get('o')).toBe(100);             // answered while the read is still running
    expect(await h.get('o')).toBe(100);             // a second caller does not start another read, nor wait on it
    expect(h.calls.length).toBe(2);
    release(300); await settled();
    expect(await h.get('o')).toBe(300);
    expect(h.calls.length).toBe(2);
  });

  test('an org\'s first ask still waits on its read: nothing invents a number', async () => {
    const h = harness();
    let release!: (n: number) => void;
    h.answer(() => new Promise<number>((r) => { release = r; }));
    let got = null as number | null;
    const first = h.get('o').then((n) => { got = n; });
    const second = h.get('o');
    await Promise.resolve();
    expect(got).toBeNull();
    release(42); await first;
    expect(got).toBe(42);
    expect(await second).toBe(42);
    expect(h.calls.length).toBe(1);
  });

  test('orgs are independent', async () => {
    const h = harness();
    expect(await h.get('a')).toBe(100);
    h.answer(timeout); h.advance(LIMITS_STORED_TTL_MS);
    expect(await h.get('a')).toBe(100);
    await settled();
    h.answer(async () => 5);
    expect(await h.get('b')).toBe(5);
  });
});
