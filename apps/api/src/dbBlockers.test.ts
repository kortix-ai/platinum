import { describe, expect, test } from 'bun:test';
import { isBlockerWorthyError, makeRateLimiter, maybeLogDbBlockers } from './dbBlockers';

describe('isBlockerWorthyError', () => {
  test('matches 57014 and 55P03, including on a cause', () => {
    expect(isBlockerWorthyError({ code: '57014' })).toBe(true);
    expect(isBlockerWorthyError({ code: '55P03' })).toBe(true);
    expect(isBlockerWorthyError({ code: 'X', cause: { code: '57014' } })).toBe(true);
  });
  test('ignores everything else', () => {
    expect(isBlockerWorthyError({ code: '57P01' })).toBe(false);
    expect(isBlockerWorthyError({ code: '23505' })).toBe(false);
    expect(isBlockerWorthyError(null)).toBe(false);
    expect(isBlockerWorthyError(new Error('x'))).toBe(false);
  });
});

describe('makeRateLimiter', () => {
  test('allows one per interval', () => {
    let t = 1_000_000;
    const ok = makeRateLimiter(30_000, () => t);
    expect(ok()).toBe(true);
    t += 29_999; expect(ok()).toBe(false);
    t += 1; expect(ok()).toBe(true);
    expect(ok()).toBe(false);
  });
});

describe('maybeLogDbBlockers', () => {
  test('does not consult the limiter for unrelated errors and never throws', () => {
    let calls = 0;
    const limiter = () => { calls++; return false; };
    expect(() => maybeLogDbBlockers({ code: '23505' }, limiter)).not.toThrow();
    expect(calls).toBe(0);
    expect(() => maybeLogDbBlockers({ code: '57014' }, limiter)).not.toThrow();
    expect(calls).toBe(1);
    expect(() => maybeLogDbBlockers(undefined, () => { throw new Error('boom'); })).not.toThrow();
  });
});
