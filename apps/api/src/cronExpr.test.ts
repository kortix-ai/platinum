import { describe, expect, test } from 'bun:test';
import { CronError, nextCronRun, parseCron } from './cronExpr';

const next = (expr: string, after: string) => nextCronRun(parseCron(expr), new Date(after))?.toISOString() ?? null;

describe('nextCronRun', () => {
  test('every minute is the next whole minute, strictly after', () => {
    expect(next('* * * * *', '2026-11-27T10:00:00Z')).toBe('2026-11-27T10:01:00.000Z');
    expect(next('* * * * *', '2026-11-27T10:00:59.999Z')).toBe('2026-11-27T10:01:00.000Z');
  });
  test('steps, ranges and lists', () => {
    expect(next('*/15 * * * *', '2026-11-27T10:07:00Z')).toBe('2026-11-27T10:15:00.000Z');
    expect(next('*/15 * * * *', '2026-11-27T10:45:00Z')).toBe('2026-11-27T11:00:00.000Z');
    expect(next('5,35 9-17/4 * * *', '2026-11-27T13:36:00Z')).toBe('2026-11-27T17:05:00.000Z');
    expect(next('10/20 * * * *', '2026-11-27T10:31:00Z')).toBe('2026-11-27T10:50:00.000Z');
  });
  test('rolls hours, days, months and years', () => {
    expect(next('0 0 * * *', '2026-12-31T23:59:00Z')).toBe('2027-01-01T00:00:00.000Z');
    expect(next('30 6 1 * *', '2026-11-27T10:00:00Z')).toBe('2026-12-01T06:30:00.000Z');
    expect(next('0 12 29 2 *', '2026-03-01T00:00:00Z')).toBe('2028-02-29T12:00:00.000Z');
  });
  test('weekdays by number and name; 7 is Sunday', () => {
    // 2026-11-27 is a Friday.
    expect(next('0 9 * * MON-FRI', '2026-11-27T10:00:00Z')).toBe('2026-11-30T09:00:00.000Z');
    expect(next('0 9 * * 7', '2026-11-27T10:00:00Z')).toBe('2026-11-29T09:00:00.000Z');
    expect(next('0 9 * * sun', '2026-11-27T10:00:00Z')).toBe('2026-11-29T09:00:00.000Z');
  });
  test('both day fields restricted: either matches (Vixie cron)', () => {
    // The 1st of the month OR a Monday, whichever comes first after Fri 27th.
    expect(next('0 0 1 * 1', '2026-11-27T10:00:00Z')).toBe('2026-11-30T00:00:00.000Z');
    expect(next('0 0 1 * 1', '2026-11-30T10:00:00Z')).toBe('2026-12-01T00:00:00.000Z');
  });
  test('aliases', () => {
    expect(next('@hourly', '2026-11-27T10:00:00Z')).toBe('2026-11-27T11:00:00.000Z');
    expect(next('@daily', '2026-11-27T10:00:00Z')).toBe('2026-11-28T00:00:00.000Z');
    expect(next('@weekly', '2026-11-27T10:00:00Z')).toBe('2026-11-29T00:00:00.000Z');
    expect(next('@MONTHLY', '2026-11-27T10:00:00Z')).toBe('2026-12-01T00:00:00.000Z');
  });
});

describe('parseCron refuses what it cannot run', () => {
  for (const [expr, why] of [
    ['* * * *', '5 fields'],
    ['* * * * * *', '5 fields'],
    ['60 * * * *', 'outside 0-59'],
    ['* 24 * * *', 'outside 0-23'],
    ['* * 0 * *', 'outside 1-31'],
    ['* * * 13 *', 'outside 1-12'],
    ['* * * * 8', 'outside 0-7'],
    ['*/0 * * * *', 'step'],
    ['5-1 * * * *', 'backwards'],
    ['a * * * *', 'not a number'],
    ['1,,2 * * * *', 'empty list item'],
    ['0 0 30 2 *', 'never matches'],
    ['@often', 'unknown alias'],
    ['0 0 L * *', 'not a number'],
  ] as const) {
    test(`${expr} (${why})`, () => {
      expect(() => parseCron(expr)).toThrow(CronError);
      expect(() => parseCron(expr)).toThrow(why);
    });
  }
});
