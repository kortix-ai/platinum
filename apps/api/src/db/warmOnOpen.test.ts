import { expect, test } from 'bun:test';
import { applyWarmCap, warmCapFor, warmOptsFor, WARM_DEFAULT, WARM_MAX } from './warmOnOpen';

test('PT_DB_WARM_ON_OPEN: unset is the default, 0 or junk is off, a number caps it', () => {
  expect(warmCapFor(undefined)).toBe(WARM_DEFAULT);
  expect(warmCapFor('')).toBe(WARM_DEFAULT);
  expect(warmCapFor('0')).toBe(0);
  expect(warmCapFor('off')).toBe(0);
  expect(warmCapFor('-3')).toBe(0);
  expect(warmCapFor('1.5')).toBe(0);
  expect(warmCapFor('64')).toBe(64);
  expect(warmCapFor('100000')).toBe(WARM_MAX);
});

test('an unprepared pool (PgBouncer, PT_DB_PREPARE=0) never warms', () => {
  expect(warmOptsFor('cp', false, '128')).toEqual({});
  expect(warmOptsFor('cp', true, '0')).toEqual({});
  const on = warmOptsFor('cp', true, undefined);
  expect(on.warm_statements).toBe(WARM_DEFAULT);
  expect(typeof on.onwarm).toBe('function');
});

test('the live cap reaches every warming pool, is clamped, and skips pools the env turned off', () => {
  const a = { options: { warm: { max: 128 } } };
  const b = { options: { warm: { max: 128 } } };
  const off = { options: { warm: null } };
  applyWarmCap([a, b, off], 0);
  expect(a.options.warm.max).toBe(0);
  expect(b.options.warm.max).toBe(0);
  expect(off.options.warm).toBeNull();
  applyWarmCap([a], 9999);
  expect(a.options.warm.max).toBe(WARM_MAX);
  applyWarmCap([a], 64.7);
  expect(a.options.warm.max).toBe(64);
  applyWarmCap([a], NaN);
  expect(a.options.warm.max).toBe(WARM_DEFAULT);
});
