// The volume retention setting as a request names it (vol/retention.ts): one
// of two shapes, integers in bounds, no other key; anything else is a 400 that
// names the rule, and nothing is coerced.
import { describe, expect, test } from 'bun:test';
import { canonical, openMatches, parseRetention, retentionOpts, sameRetention } from './retention';
import { volumeStoredBudget } from './limits';
import { __setConfigValueForTest, K } from '../config';

const GIB = 1024 ** 3;
const code = (v: unknown) => { try { return parseRetention(v); } catch (e: any) { return `${e.status} ${e.code}: ${e.message}`; } };

describe('parseRetention', () => {
  test('absent is not named, null is the default', () => {
    expect(parseRetention(undefined)).toBeUndefined();
    expect(parseRetention(null)).toBeNull();
  });
  test('the two shapes', () => {
    expect(code({ mode: 'never_expire' })).toEqual({ mode: 'never_expire' });
    expect(code({ mode: 'never_expire', max_stored_bytes: 2 * GIB })).toEqual({ mode: 'never_expire', max_stored_bytes: 2 * GIB });
    expect(code({ mode: 'never_expire', max_stored_bytes: null })).toEqual({ mode: 'never_expire' });
    expect(code({ mode: 'window', days: 30, keep_last: 200 })).toEqual({ mode: 'window', days: 30, keep_last: 200 });
    expect(code({ mode: 'window', days: 3650, keep_last: 100_000 })).toEqual({ mode: 'window', days: 3650, keep_last: 100_000 });
    expect(code({ mode: 'window', days: 1, keep_last: 1 })).toEqual({ mode: 'window', days: 1, keep_last: 1 });
  });
  const refused: Array<[string, unknown, RegExp]> = [
    ['a string', 'never_expire', /retention must be null/],
    ['an array', [], /retention must be null/],
    ['an unknown mode', { mode: 'forever' }, /retention must be null/],
    ['no mode', { days: 7, keep_last: 50 }, /retention must be null/],
    ['a window without keep_last', { mode: 'window', days: 7 }, /keep_last must be an integer from 1 to 100000/],
    ['a window without days', { mode: 'window', keep_last: 5 }, /days must be an integer from 1 to 3650/],
    ['days 0', { mode: 'window', days: 0, keep_last: 5 }, /days must be/],
    ['days 3651', { mode: 'window', days: 3651, keep_last: 5 }, /days must be/],
    ['days as a string', { mode: 'window', days: '7', keep_last: 5 }, /days must be/],
    ['days fractional', { mode: 'window', days: 7.5, keep_last: 5 }, /days must be/],
    ['keep_last 0', { mode: 'window', days: 7, keep_last: 0 }, /keep_last must be/],
    ['keep_last 100001', { mode: 'window', days: 7, keep_last: 100_001 }, /keep_last must be/],
    ['a window with max_stored_bytes', { mode: 'window', days: 7, keep_last: 5, max_stored_bytes: GIB }, /unknown key "max_stored_bytes"/],
    ['never_expire with days', { mode: 'never_expire', days: 7 }, /unknown key "days"/],
    ['max_stored_bytes under 1 GiB', { mode: 'never_expire', max_stored_bytes: GIB - 1 }, /max_stored_bytes must be an integer from 1073741824 to 429496729600/],
    ['max_stored_bytes over the ceiling', { mode: 'never_expire', max_stored_bytes: 400 * GIB + 1 }, /max_stored_bytes must be/],
    ['max_stored_bytes as a string', { mode: 'never_expire', max_stored_bytes: '2147483648' }, /max_stored_bytes must be/],
  ];
  for (const [name, v, re] of refused) {
    test(`refused: ${name}`, () => {
      const got = code(v);
      expect(typeof got).toBe('string');
      expect(got as string).toStartWith('400 bad_request: ');
      expect(got as string).toMatch(re);
    });
  }
});

test('same rule and canonical form', () => {
  expect(sameRetention(null, undefined)).toBe(true);
  expect(sameRetention({ mode: 'never_expire' }, { mode: 'never_expire' })).toBe(true);
  expect(sameRetention({ mode: 'never_expire' }, { mode: 'never_expire', max_stored_bytes: GIB })).toBe(false);
  // A stored row's key order does not matter.
  expect(sameRetention({ keep_last: 5, days: 7, mode: 'window' } as any, { mode: 'window', days: 7, keep_last: 5 })).toBe(true);
  expect(sameRetention({ mode: 'window', days: 7, keep_last: 5 }, null)).toBe(false);
  expect(canonical(null)).toBeNull();
});

test('retention options: the default policy, never_expire and a window', () => {
  const h = { retentionCommits: 50, retentionDays: 7 };
  expect(retentionOpts(null, h)).toEqual({ keepLast: 50, days: 7 });
  expect(retentionOpts({ mode: 'never_expire' }, h)).toEqual({ keepLast: 50, days: 7, neverExpire: true });
  expect(retentionOpts({ mode: 'window', days: 90, keep_last: 1000 }, h)).toEqual({ keepLast: 1000, days: 90 });
});

test('the stored-bytes budget: size x factor; never_expire: the larger of the setting and size x factor, max_stored_bytes only lowers it', () => {
  const v = { maxBytes: 10 * GIB, sizeGb: 10 };
  expect(volumeStoredBudget({ ...v, retention: null }, 4)).toBe(40 * GIB);
  expect(volumeStoredBudget({ ...v, retention: { mode: 'window', days: 30, keep_last: 50 } }, 4)).toBe(40 * GIB);
  expect(volumeStoredBudget({ ...v, retention: { mode: 'never_expire' } }, 4)).toBe(400 * GIB);
  expect(volumeStoredBudget({ ...v, retention: { mode: 'never_expire', max_stored_bytes: 2 * GIB } }, 4)).toBe(2 * GIB);
  // A 1 TiB volume: keeping every commit does not lower its 4 TiB budget.
  const big = { maxBytes: 1024 * GIB, sizeGb: 1024 };
  expect(volumeStoredBudget({ ...big, retention: null }, 4)).toBe(4096 * GIB);
  expect(volumeStoredBudget({ ...big, retention: { mode: 'never_expire' } }, 4)).toBe(4096 * GIB);
  // A smaller max_stored_bytes is the budget, below size x factor too.
  expect(volumeStoredBudget({ ...big, retention: { mode: 'never_expire', max_stored_bytes: 300 * GIB } }, 4)).toBe(300 * GIB);
});

describe('the operator lowers limits.vol_never_expire_stored_bytes to 100 GiB (a max_stored_bytes of 300 GiB was stored under 400 GiB)', () => {
  const lowered = <T>(f: () => T): T => {
    __setConfigValueForTest(K.VOL_NEVER_EXPIRE_STORED_BYTES, 100 * GIB);
    try { return f(); } finally { __setConfigValueForTest(K.VOL_NEVER_EXPIRE_STORED_BYTES, undefined); }
  };
  const small = { maxBytes: 10 * GIB, sizeGb: 10 }; // size x 4 = 40 GiB, below the setting
  const large = { maxBytes: 50 * GIB, sizeGb: 50 }; // size x 4 = 200 GiB, above the setting
  test('a volume whose budget comes from the setting drops at once, also when its max_stored_bytes is higher', () => {
    lowered(() => {
      expect(volumeStoredBudget({ ...small, retention: { mode: 'never_expire', max_stored_bytes: 300 * GIB } }, 4)).toBe(100 * GIB);
      expect(volumeStoredBudget({ ...small, retention: { mode: 'never_expire' } }, 4)).toBe(100 * GIB);
    });
  });
  test('a large volume keeps size x factor, never less', () => {
    lowered(() => {
      expect(volumeStoredBudget({ ...large, retention: { mode: 'never_expire', max_stored_bytes: 300 * GIB } }, 4)).toBe(200 * GIB);
      expect(volumeStoredBudget({ ...large, retention: { mode: 'never_expire' } }, 4)).toBe(200 * GIB);
    });
  });
  test('a large volume with a smaller max_stored_bytes gets that value', () => {
    lowered(() => expect(volumeStoredBudget({ ...large, retention: { mode: 'never_expire', max_stored_bytes: 150 * GIB } }, 4)).toBe(150 * GIB));
  });
});

test('an open matches by mode, a window\'s numbers, and max_stored_bytes only when the open names it', () => {
  const forever = { mode: 'never_expire' as const };
  const capped = { mode: 'never_expire' as const, max_stored_bytes: 2 * GIB };
  const win = { mode: 'window' as const, days: 7, keep_last: 50 };
  expect(openMatches(forever, capped)).toBe(true);
  expect(openMatches(capped, forever)).toBe(false);
  expect(openMatches(capped, capped)).toBe(true);
  expect(openMatches(capped, { ...capped, max_stored_bytes: 3 * GIB })).toBe(false);
  expect(openMatches(win, win)).toBe(true);
  expect(openMatches(win, { ...win, days: 8 })).toBe(false);
  expect(openMatches(win, { ...win, keep_last: 51 })).toBe(false);
  expect(openMatches(forever, win)).toBe(false);
  expect(openMatches(win, null)).toBe(false);
  expect(openMatches(forever, null)).toBe(false);
});
