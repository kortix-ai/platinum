// Contract tests for the date picker's value plumbing (lib/date-value.ts).
//
// The picker replaced native <input type="date"> / <input type="datetime-local">
// fields whose emitted strings existing callers already parse. These tests pin
// that format and the local-time arithmetic behind it, because the failure mode
// is silent: an off-by-one-day expiry or a promotion window shifted by the
// operator's UTC offset both look plausible in the UI.
//
// Run: cd apps/web && bun test test/date-value.test.mjs
//
// .mjs, not .ts, to match test/agent-discovery.test.mjs: tsconfig includes
// **/*.ts, so a .ts test would put `bun:test` (no @types/bun installed) and the
// explicit .ts import extension into `bun run typecheck` — the CI-gated script.

import { describe, expect, test } from 'bun:test';
import {
  addDays,
  addMonths,
  clampIntoBounds,
  clampTime,
  dateFromStr,
  dateStr,
  dayBlocked,
  formatValue,
  isRealDate,
  monthMatrix,
  parseValue,
  timeStr,
} from '../lib/date-value.ts';

describe('dateStr — local calendar fields, never UTC', () => {
  test('formats zero-padded YYYY-MM-DD', () => {
    expect(dateStr(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(dateStr(new Date(2026, 11, 31))).toBe('2026-12-31');
  });

  test('reports the LOCAL day late at night, where toISOString would roll over', () => {
    // 23:30 local. In any zone west of UTC this instant is already "tomorrow" in
    // UTC, so toISOString().slice(0,10) would report the wrong day — that is the
    // exact bug this helper exists to avoid.
    const late = new Date(2026, 6, 30, 23, 30);
    expect(dateStr(late)).toBe('2026-07-30');
    expect(late.getDate()).toBe(30);
  });

  test('agrees with toISOString only when the offset cannot move the date', () => {
    const noon = new Date(2026, 6, 30, 12, 0);
    // Midday is far enough from either midnight that no real offset shifts it,
    // so this is the one case where the naive UTC slice happens to be right.
    expect(dateStr(noon)).toBe('2026-07-30');
  });
});

describe('timeStr', () => {
  test('formats zero-padded HH:mm in 24h', () => {
    expect(timeStr(new Date(2026, 6, 30, 9, 5))).toBe('09:05');
    expect(timeStr(new Date(2026, 6, 30, 0, 0))).toBe('00:00');
    expect(timeStr(new Date(2026, 6, 30, 23, 59))).toBe('23:59');
  });
});

describe('parseValue', () => {
  test('reads the two native formats', () => {
    expect(parseValue('2026-07-30')).toEqual({ date: '2026-07-30', time: null });
    expect(parseValue('2026-07-30T09:30')).toEqual({ date: '2026-07-30', time: '09:30' });
  });

  test('tolerates seconds, a space separator, and a full ISO timestamp', () => {
    expect(parseValue('2026-07-30T09:30:45')).toEqual({ date: '2026-07-30', time: '09:30' });
    expect(parseValue('2026-07-30 09:30')).toEqual({ date: '2026-07-30', time: '09:30' });
    expect(parseValue('2026-07-30T09:30:00.000Z')).toEqual({ date: '2026-07-30', time: '09:30' });
  });

  test('returns null for empty and junk instead of throwing', () => {
    for (const bad of ['', null, undefined, 'never', '30/07/2026', '2026-7-3', 'T09:30']) {
      expect(parseValue(bad)).toBeNull();
    }
  });

  test('rejects impossible calendar dates', () => {
    expect(parseValue('2026-02-31')).toBeNull();
    expect(parseValue('2026-13-01')).toBeNull();
    expect(parseValue('2025-02-29')).toBeNull();   // 2025 is not a leap year
    expect(parseValue('2024-02-29')).not.toBeNull(); // 2024 is
  });

  test('drops an out-of-range time but keeps the valid date', () => {
    expect(parseValue('2026-07-30T25:00')).toEqual({ date: '2026-07-30', time: null });
    expect(parseValue('2026-07-30T09:75')).toEqual({ date: '2026-07-30', time: null });
  });
});

describe('isRealDate', () => {
  test('accepts real dates and rejects rollovers', () => {
    expect(isRealDate('2026-07-30')).toBe(true);
    expect(isRealDate('2024-02-29')).toBe(true);
    expect(isRealDate('2026-04-31')).toBe(false);
    expect(isRealDate('2026-00-10')).toBe(false);
  });
});

describe('addDays — calendar-aware, not millisecond arithmetic', () => {
  test('moves forward and backward', () => {
    expect(addDays('2026-07-30', 1)).toBe('2026-07-31');
    expect(addDays('2026-07-30', -1)).toBe('2026-07-29');
    expect(addDays('2026-07-30', 0)).toBe('2026-07-30');
  });

  test('crosses month and year boundaries', () => {
    expect(addDays('2026-07-31', 1)).toBe('2026-08-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });

  test('handles leap day', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2025-02-28', 1)).toBe('2025-03-01');
  });

  test('survives a DST transition — ms arithmetic would land on the wrong day', () => {
    // Northern-hemisphere spring-forward weekends. Adding 86_400_000 ms across
    // one of these lands at 23:00 the PREVIOUS day, which then formats wrong;
    // setDate is calendar-aware, so each of these advances exactly one day.
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');   // US spring forward
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDays('2026-03-28', 1)).toBe('2026-03-29');   // EU spring forward
    expect(addDays('2026-03-29', 1)).toBe('2026-03-30');
    expect(addDays('2026-10-24', 1)).toBe('2026-10-25');   // EU fall back
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');   // US fall back
  });

  test('a 365-day preset stays on the same calendar day next year', () => {
    expect(addDays('2026-07-30', 365)).toBe('2027-07-30');
  });
});

describe('addMonths — clamps the day into the target month', () => {
  test('does not roll over a short month', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2026-05-31', 1)).toBe('2026-06-30');
  });

  test('crosses years in both directions', () => {
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
    expect(addMonths('2026-07-30', 12)).toBe('2027-07-30');
    expect(addMonths('2026-07-30', -12)).toBe('2025-07-30');
  });
});

describe('dayBlocked — string compare is chronological on fixed-width dates', () => {
  const min = parseValue('2026-07-10');
  const max = parseValue('2026-07-20');

  test('bounds are inclusive', () => {
    expect(dayBlocked('2026-07-10', min, max)).toBe(false);
    expect(dayBlocked('2026-07-20', min, max)).toBe(false);
    expect(dayBlocked('2026-07-09', min, max)).toBe(true);
    expect(dayBlocked('2026-07-21', min, max)).toBe(true);
  });

  test('an absent bound is unbounded on that side', () => {
    expect(dayBlocked('1999-01-01', null, max)).toBe(false);
    expect(dayBlocked('2999-01-01', min, null)).toBe(false);
    expect(dayBlocked('2999-01-01', null, null)).toBe(false);
  });

  test('a day is open when the bound only narrows its time', () => {
    // The API-key drawer passes a date-only min while the field carries a time;
    // the day itself must stay pickable and the time gets clamped instead.
    const timedMin = parseValue('2026-07-10T14:00');
    expect(dayBlocked('2026-07-10', timedMin, null)).toBe(false);
  });
});

describe('clampTime', () => {
  const min = parseValue('2026-07-10T09:00');
  const max = parseValue('2026-07-20T17:00');

  test('pulls the time into the window on a boundary day', () => {
    expect(clampTime('2026-07-10', '08:00', min, max)).toBe('09:00');
    expect(clampTime('2026-07-20', '18:30', min, max)).toBe('17:00');
  });

  test('leaves interior days alone', () => {
    expect(clampTime('2026-07-15', '00:00', min, max)).toBe('00:00');
    expect(clampTime('2026-07-15', '23:59', min, max)).toBe('23:59');
  });

  test('ignores date-only bounds', () => {
    expect(clampTime('2026-07-10', '00:30', parseValue('2026-07-10'), null)).toBe('00:30');
  });
});

describe('clampIntoBounds', () => {
  test('snaps an out-of-range date onto the nearest bound', () => {
    const min = parseValue('2026-07-10');
    const max = parseValue('2026-07-20');
    expect(clampIntoBounds('2026-07-01', min, max)).toBe('2026-07-10');
    expect(clampIntoBounds('2026-07-30', min, max)).toBe('2026-07-20');
    expect(clampIntoBounds('2026-07-15', min, max)).toBe('2026-07-15');
  });
});

describe('formatValue — native-input parity', () => {
  test('date-only mode emits exactly what type="date" emits', () => {
    expect(formatValue('2026-07-30')).toBe('2026-07-30');
    expect(formatValue('2026-07-30', { time: '09:30' })).toBe('2026-07-30');
  });

  test('withTime emits exactly what type="datetime-local" emits: no seconds, no Z', () => {
    const v = formatValue('2026-07-30', { withTime: true, time: '09:30' });
    expect(v).toBe('2026-07-30T09:30');
    expect(v).not.toContain('Z');
    expect(v.split('T')[1].split(':').length).toBe(2);
  });

  test('withTime defaults to midnight', () => {
    expect(formatValue('2026-07-30', { withTime: true })).toBe('2026-07-30T00:00');
  });

  test('an empty date clears the field', () => {
    expect(formatValue('')).toBe('');
    expect(formatValue('', { withTime: true, time: '09:30' })).toBe('');
  });

  test('respects bounds on the time axis', () => {
    const min = parseValue('2026-07-30T09:00');
    expect(formatValue('2026-07-30', { withTime: true, time: '07:00', min })).toBe('2026-07-30T09:00');
  });

  test('round-trips through parseValue', () => {
    for (const [date, time] of [['2026-07-30', '09:30'], ['2026-01-01', '00:00'], ['2026-12-31', '23:59']]) {
      const v = formatValue(date, { withTime: true, time });
      expect(parseValue(v)).toEqual({ date, time });
    }
  });
});

describe('caller-side parsing still behaves as it did with the native inputs', () => {
  test('the API-key drawer keeps the day it was handed', () => {
    // page.tsx: new Date(expires + 'T23:59:59Z').toISOString()
    const expires = formatValue('2026-07-30');
    const iso = new Date(expires + 'T23:59:59Z').toISOString();
    expect(iso).toBe('2026-07-30T23:59:59.000Z');
  });

  test('the promotion form still reads the value as LOCAL time', () => {
    // admin-app.tsx: new Date(startsAt).toISOString(). A missing 'Z' is what
    // makes this local; adding one would shift every window by the operator's
    // offset, so assert against a locally-constructed Date rather than a literal.
    const startsAt = formatValue('2026-07-30', { withTime: true, time: '09:30' });
    expect(new Date(startsAt).getTime()).toBe(new Date(2026, 6, 30, 9, 30).getTime());
    expect(new Date(startsAt).getHours()).toBe(9);
  });

  test('start-before-expiry ordering survives the round trip', () => {
    const a = formatValue('2026-07-30', { withTime: true, time: '09:30' });
    const b = formatValue('2026-08-30', { withTime: true, time: '09:30' });
    expect(new Date(b).getTime()).toBeGreaterThan(new Date(a).getTime());
    expect(b > a).toBe(true);   // and lexically, which the bounds logic relies on
  });
});

describe('monthMatrix', () => {
  test('is always 6 rows of 7, so the panel never changes height', () => {
    for (const m of ['2026-02-01', '2026-07-01', '2026-08-01', '2027-02-01', '2026-11-01']) {
      const grid = monthMatrix(m);
      expect(grid.length).toBe(6);
      for (const row of grid) expect(row.length).toBe(7);
    }
  });

  test('is contiguous — every cell is the previous day plus one', () => {
    const flat = monthMatrix('2026-07-01').flat();
    expect(flat.length).toBe(42);
    for (let i = 1; i < flat.length; i++) expect(flat[i]).toBe(addDays(flat[i - 1], 1));
  });

  test('week starts on Monday by default and Sunday on request', () => {
    expect(dateFromStr(monthMatrix('2026-07-01', 1)[0][0]).getDay()).toBe(1);
    expect(dateFromStr(monthMatrix('2026-07-01', 0)[0][0]).getDay()).toBe(0);
  });

  test('contains every day of the target month', () => {
    const flat = monthMatrix('2026-02-01').flat();
    for (let d = 1; d <= 28; d++) expect(flat).toContain(`2026-02-${String(d).padStart(2, '0')}`);
  });

  test('accepts any day in the month, not just the first', () => {
    expect(monthMatrix('2026-07-17')).toEqual(monthMatrix('2026-07-01'));
  });

  test('a month starting exactly on the week start still shows leading context', () => {
    // 2027-02-01 is a Monday. With weekStartsOn=1 the lead is 0, so row 0 begins
    // on the 1st and the 6th row spills well into March — still 42 cells.
    const grid = monthMatrix('2027-02-01', 1);
    expect(grid[0][0]).toBe('2027-02-01');
    expect(grid.flat().length).toBe(42);
  });
});
