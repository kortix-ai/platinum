// A busy app keeps some of its traces all day long, whole ones, and one that is not busy keeps them all.
import { expect, test } from 'bun:test';
import type { Span } from '../apps/otlp';
import { DAY, MiB } from './limits';
import { type Left, oneOf, pace } from './pace';
import { keptTo } from './sampling';

const HOUR = 3_600_000, MIN = 60_000, day = DAY.spans.app;
let id = 0;
const traceId = () => (++id).toString(16).padStart(32, '0');
const span = (trace: string) => ({ traceId: trace }) as Span;
const left = (usedBytes: number, by: Left['by'] = 'app_day'): Left => { const d = DAY.spans[by === 'org_day' ? 'org' : 'app']; return { rows: d.rows, bytes: Math.max(0, d.bytes - usedBytes), by }; };

/** A day of an app that sends `times` a day's amount, each trace in two batches a minute apart: MiB kept in each hour, in how many
 *  hours a trace was, and the share of the traces of which only a part was. `paced` false: as they come, until the day is used up. */
function aDay(times: (hour: number) => number, paced = true) {
  let used = 0, now = 0, before: string[] = [];
  const thin = pace(() => left(used), () => now), hours = Array(24).fill(0) as number[], PER = 60, parts = new Map<string, number>();
  const size = (hour: number) => day.bytes * times(hour) / (24 * 60 * PER) / 2;
  for (; now < 24 * HOUR; now += MIN) {
    const hour = Math.floor(now / HOUR), fresh = Array.from({ length: PER }, traceId), spans = [...before, ...fresh].map(span);
    for (const s of paced ? thin('o', 'a', spans).spans : spans) if (used + size(hour) <= day.bytes) { used += size(hour); hours[hour]! += size(hour) / MiB; parts.set(s.traceId, (parts.get(s.traceId) ?? 0) + 1); }
    before = fresh;
  }
  for (const t of before) parts.delete(t);
  return { used: used / day.bytes, hours, with: hours.filter((h) => h > 0).length, in_part: [...parts.values()].filter((n) => n < 2).length / parts.size };
}

test('an app that sends 10 or 100 times a day\'s amount has traces in every hour of the day, and few of them in part', () => {
  // As they come the day is over early.
  expect([aDay(() => 10, false).with, aDay(() => 100, false).with]).toEqual([3, 1]);
  for (const times of [2, 10, 100]) {
    const d = aDay(() => times);
    expect([times, d.with, d.in_part < (times < 100 ? 0.05 : 0.08)]).toEqual([times, 24, true]);
    expect(d.used).toBeGreaterThan(0.7); expect(d.used).toBeLessThan(1);
    // After the head start no hour has less than a third of an even share.
    expect(Math.min(...d.hours.slice(3))).toBeGreaterThan(0.33 * 0.75 * day.bytes / MiB / 24);
  }
});

test('an app within its day keeps every trace, and so does one that was busy once it has waited', () => {
  expect(aDay(() => 0.7).used).toBeCloseTo(0.7, 2);
  // Ten times as much for the first three hours, then a quiet day: at the end all of it is kept again.
  const busy = aDay((h) => (h < 3 ? 10 : 0.3));
  expect(busy.hours[23]!).toBeCloseTo(0.3 * day.bytes / MiB / 24, 1);
});

test('a second process, or the same one after a restart, keeps the same traces; what a strict one keeps a loose one keeps', () => {
  const traces = Array.from({ length: 4_000 }, traceId), spans = traces.map(span), kept = (at: number) => { const r = pace(() => left(at * day.bytes), () => 0)('o', 'a', spans); return { n: r.oneOf, ids: r.spans.map((s) => s.traceId) }; };
  const loose = kept(0.12), strict = kept(0.155);
  expect([loose.n, strict.n]).toEqual([4, 16]);
  expect(kept(0.12)).toEqual(loose);
  expect(strict.ids.filter((t) => !loose.ids.includes(t))).toEqual([]);
  expect(loose.ids).toEqual(traces.filter((t) => keptTo(t) >= 4));
  expect(loose.ids.length).toBeGreaterThan(850); expect(loose.ids.length).toBeLessThan(1_150);
});

test('more are left out at once, and fewer only after a while: near a limit it does not go back and forth', () => {
  let used = 0.12, now = 0;
  const thin = pace(() => left(used * day.bytes), () => now), n = () => thin('o', 'a', [span('a')]).oneOf;
  expect(n()).toBe(4);
  used = 0.155; now += 1_000; expect(n()).toBe(16);
  used = 0.135; now += 29 * MIN; expect(n()).toBe(16);
  now += 2 * MIN; expect(n()).toBe(4);
  used = 0; now += 31 * MIN; expect(n()).toBe(1);
});

test('an org near the end of its day slows down an app that is not', () => {
  expect(oneOf(left(0), 0)).toBe(1);
  expect(oneOf(left(0.9 * DAY.spans.org.bytes, 'org_day'), 12 * HOUR)).toBe(128);
  expect(oneOf({ rows: 0, bytes: day.bytes, by: 'app_day' }, 0)).toBe(128);
});
