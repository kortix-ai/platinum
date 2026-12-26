// A busy app keeps some of its traces all day long, whole ones, and one that is not busy keeps them all.
import { expect, test } from 'bun:test';
import type { Span } from '../apps/otlp';
import { DAY, MiB } from './limits';
import { type Left, oneOf, pace } from './pace';

const HOUR = 3_600_000, day = DAY.spans.app;
let id = 0;
/** Ids whose end is as good as random, the same ones in every run. */
const traceId = () => { let n = ++id; for (let i = 0; i < 2; i++) n = Math.imul(n ^ (n >>> 16), 0x45d9f3b); return ((n ^ (n >>> 16)) >>> 0).toString(16).padStart(32, '0'); };
const span = (trace: string) => ({ traceId: trace }) as Span;
const left = (usedBytes: number, by: Left['by'] = 'app_day'): Left => { const d = DAY.spans[by === 'org_day' ? 'org' : 'app']; return { rows: d.rows, bytes: Math.max(0, d.bytes - usedBytes), by }; };

/** A day of an app that sends `times` a day's amount: MiB kept in each hour, and in how many hours a trace was. `paced` false: as they come, until the day is used up. */
function aDay(times: (hour: number) => number, paced = true) {
  let used = 0, now = 0;
  const thin = pace(() => left(used), () => now), hours = Array(24).fill(0) as number[], PER = 60;
  const size = (hour: number) => day.bytes * times(hour) / (24 * 60 * PER);
  for (; now < 24 * HOUR; now += 60_000) {
    const hour = Math.floor(now / HOUR), spans = Array.from({ length: PER }, () => span(traceId()));
    for (const _ of paced ? thin('o', 'a', spans).spans : spans) if (used + size(hour) <= day.bytes) { used += size(hour); hours[hour]! += size(hour) / MiB; }
  }
  return { used: used / day.bytes, hours, with: hours.filter((h) => h > 0).length };
}

test('an app that sends 10 or 100 times a day\'s amount has traces in every hour of the day', () => {
  // As they come the day is over early.
  expect([aDay(() => 10, false).with, aDay(() => 100, false).with]).toEqual([3, 1]);
  for (const times of [2, 10, 100]) {
    const d = aDay(() => times);
    expect([times, d.with]).toEqual([times, 24]);
    expect(d.used).toBeGreaterThan(0.8); expect(d.used).toBeLessThan(1);
    // After the head start no hour has less than half of an even share.
    expect(Math.min(...d.hours.slice(3))).toBeGreaterThan(0.5 * 0.75 * day.bytes / MiB / 24);
  }
});

test('an app within its day keeps every trace, and so does one that was busy once it has waited', () => {
  expect(aDay(() => 0.7).used).toBeCloseTo(0.7, 2);
  // Ten times as much for the first three hours, then a quiet day: at the end all of it is kept again.
  const busy = aDay((h) => (h < 3 ? 10 : 0.3));
  expect(busy.hours[23]!).toBeCloseTo(0.3 * day.bytes / MiB / 24, 1);
});

test('all batches of a trace are kept or none, also while the share changes', () => {
  let used = 0;
  const thin = pace(() => left(used), () => 0), traces = Array.from({ length: 400 }, traceId), kept = traces.map(() => 0);
  for (const at of [0, 0.12, 0.16, 0.19, 0.12, 0]) {
    used = at * day.bytes;
    const r = thin('o', 'a', traces.map(span)), here = new Set(r.spans.map((s) => s.traceId));
    traces.forEach((t, i) => { if (here.has(t)) kept[i]!++; });
  }
  expect(kept).toEqual(traces.map(() => 6));
  // New ones have the share of now, and say so.
  used = 0.12 * day.bytes;
  const fresh = thin('o', 'a', Array.from({ length: 4_000 }, () => span(traceId())));
  expect(new Set(fresh.of)).toEqual(new Set([4]));
  expect(fresh.spans.length).toBeGreaterThan(850); expect(fresh.spans.length).toBeLessThan(1_150);
});

test('an org near the end of its day slows down an app that is not', () => {
  expect(oneOf(left(0), 0)).toBe(1);
  expect(oneOf(left(0.9 * DAY.spans.org.bytes, 'org_day'), 12 * HOUR)).toBe(128);
  expect(oneOf({ rows: 0, bytes: day.bytes, by: 'app_day' }, 0)).toBe(128);
});
