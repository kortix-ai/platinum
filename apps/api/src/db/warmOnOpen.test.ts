import { expect, test } from 'bun:test';
import { applyWarmCap, armWarm, warmCapFor, warmOptsFor, WARM_DEFAULT, WARM_MAX } from './warmOnOpen';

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

test('an armed pool starts cold; the live cap opens it up to its env ceiling and closes it again', () => {
  const a = armWarm({ options: { warm: { max: 128 } } });
  const b = armWarm({ options: { warm: { max: 16 } } });
  const off = armWarm({ options: { warm: null } });
  expect(a.options.warm.max).toBe(0); // a process that never applies the cap never warms
  expect(b.options.warm.max).toBe(0);
  applyWarmCap(64);
  expect(a.options.warm.max).toBe(64);
  expect(b.options.warm.max).toBe(16); // the env ceiling wins
  expect(off.options.warm).toBeNull();
  applyWarmCap(0);
  expect(a.options.warm.max).toBe(0);
  expect(b.options.warm.max).toBe(0);
  applyWarmCap(40.9);
  expect(a.options.warm.max).toBe(40);
  applyWarmCap(NaN); // an unreadable config value closes it rather than opening it
  expect(a.options.warm.max).toBe(0);
});
