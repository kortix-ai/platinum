// The rule by which the platform moves an app's number of VMs (autoscale.ts decide): alone, and over load curves with
// the delays there are: a sample every 30 s, averaged over them, a look every 10 s, VMs that take time to come.
import { describe, expect, test } from 'bun:test';
import { SCALE, arriveMs, cpuNow, decide, type Look } from './autoscale';
import type { AppAutoscale, AppAutoscaleNote, AppMetricPoint, ReleaseConfig } from './schema';

const NOW = Date.parse('2026-12-28T12:00:00Z'), MIN = 60_000;
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const calm = (cpu: number, vms: number, n = 10): AppMetricPoint[] => Array.from({ length: n }, (_, i) => ({ t: NOW / 1000 - 30 - i * 60, cpu_pct: cpu, mem_mb: 1, vms, cpu_missing: 0 }));
const look = (x: Partial<Look>): Look => ({ rule: { min: 1, max: 5, cpu: 70 }, replicas: 2, serving: 2, cpu: 50, silent: 0, well: true, points: [], note: {}, arriveMs: SCALE.arriveMs, now: NOW, ...x });
const to = (x: Partial<Look>) => decide(look(x))?.to ?? null;

describe('one decision', () => {
  test('up to what the load needs, at most double, never past the most', () => {
    expect([to({ cpu: 71 }), to({ cpu: 100 }), to({ cpu: 100, replicas: 1, serving: 1 }), to({ cpu: 100, replicas: 4, serving: 4 }), to({ cpu: 100, replicas: 5, serving: 5 })]).toEqual([3, 3, 2, 5, null]);
    expect(to({ cpu: 100, rule: { min: 1, max: 10, cpu: 20 } })).toBe(4);
    expect(to({ cpu: 70 })).toBeNull();
  });
  test('a number outside the range is brought into it, whatever the CPU and whatever came of the last step', () => {
    const rule = { min: 3, max: 5, cpu: 70 };
    for (const x of [{ cpu: 5 }, { cpu: 100 }, { cpu: null }, { serving: 1 }, { well: false }, { note: { gave_up: iso(MIN), last: { at: iso(MIN), from: 3, to: 1, reason: '' } } }]) {
      expect([to({ rule, replicas: 1, ...x }), to({ rule, replicas: 8, ...x })]).toEqual([3, 5]);
    }
  });
  test('a sample from before the newest VM served does not count, for any of them', () => {
    const at = (up: number, agoMs: number, cpu: number | null = 50, lasts = 30_000) => ({ up: NOW - up, since: NOW - agoMs - lasts, at: NOW - agoMs, cpu });
    const cpu = (...vms: ReturnType<typeof at>[]) => cpuNow(vms, NOW).cpu;
    expect([cpu(at(60 * MIN, 5_000, 100), at(MIN, 5_000, 0)), cpu(at(60 * MIN, 40_000, 100), at(MIN, 5_000, 0))]).toEqual([50, null]);
    // A report was missed: the average since the one before, in which the newest was not there.
    expect(cpu(at(60 * MIN, 5_000, 100, 60_000), at(MIN, 5_000, 0))).toBeNull();
    expect([cpu(), cpu(at(MIN, 0, null)), cpu(at(MIN, 20_000))]).toEqual([null, null, null]);
  });
  test('nothing without a sample of every VM, or while one is missing', () => {
    expect(to({ cpu: null, points: calm(1, 2) })).toBeNull();
    expect(to({ cpu: 100, serving: 1 })).toBeNull();
  });
  test('one that fails its check for the first time is no reason not to add, and one not to take away', () => {
    expect([to({ cpu: 100, well: false }), to({ cpu: 5, well: false, points: calm(5, 2) })]).toEqual([3, null]);
  });
  test('down by one, only when ten quiet minutes are known and the others would have had room to spare', () => {
    expect(to({ cpu: 10, replicas: 4, serving: 4, points: calm(10, 4) })).toBe(3);
    expect(to({ cpu: 10, points: calm(10, 2, SCALE.calmPoints - 1) })).toBeNull();
    // 2 x 29 = 58 under 0.85 x 70 = 59.5; 2 x 30 = 60 over it. One minute in ten is enough.
    expect([to({ cpu: 10, points: calm(29, 2) }), to({ cpu: 10, points: [...calm(10, 2, 9), ...calm(30, 2, 1)] })]).toEqual([1, null]);
    // Minutes in which one VM was not heard of do not count as calm, and one that was busy all the same does.
    const part = (pct: number, n: number) => calm(pct, 1, n).map((p) => ({ ...p, cpu_missing: 1 }));
    expect([to({ cpu: 10, points: [...calm(10, 2, 7), ...part(10, 3)] }), to({ cpu: 10, points: [...calm(10, 2, 8), ...part(10, 2)] }), to({ cpu: 10, points: [...calm(10, 2, 9), ...part(65, 1)] })]).toEqual([null, 1, null]);
    // So is one that does not say, as a control plane from before this was kept wrote it: not calm, and busy if it was.
    const old = (pct: number, n: number) => calm(pct, 2, n).map(({ cpu_missing: _, ...p }) => p);
    expect([to({ cpu: 10, points: old(10, 10) }), to({ cpu: 10, points: [...calm(10, 2, 7), ...old(10, 3)] }), to({ cpu: 10, points: [...calm(10, 2, 8), ...old(10, 2)] }), to({ cpu: 10, points: [...calm(10, 2, 9), ...old(65, 1)] })]).toEqual([null, null, 1, null]);
    expect(to({ cpu: 1, points: calm(1, 2), rule: { min: 2, max: 5, cpu: 70 } })).toBeNull();
  });
  test('not down within ten minutes of a step up, nor within two of a step down', () => {
    const after = (ms: number, from: number) => to({ cpu: 5, points: calm(5, 2), note: { last: { at: iso(ms), from, to: 2, reason: '' } } });
    expect([after(9 * MIN, 1), after(10 * MIN, 1), after(MIN, 3), after(2 * MIN, 3)]).toEqual([null, 1, null, 1]);
  });
  test('one that nobody has heard of for five minutes is decided without: up by what the others do, never down', () => {
    const now = 1e9, vm = (x: object) => ({ up: now - 60 * MIN, since: now - 40_000, at: now - 10_000, cpu: 90, ...x }), quiet = (ms: number) => vm({ since: now - ms - 30_000, at: now - ms, cpu: null });
    expect(cpuNow([vm({}), quiet(5 * MIN - 1)], now)).toEqual({ cpu: null, silent: 0 });
    expect(cpuNow([vm({}), quiet(5 * MIN)], now)).toEqual({ cpu: 90, silent: 1 });
    // One that never said anything is waited for from when it, and the newest, began to serve.
    expect(cpuNow([vm({}), vm({ up: now - 4 * MIN, since: 0, at: 0, cpu: null })], now)).toEqual({ cpu: null, silent: 0 });
    expect(cpuNow([quiet(6 * MIN), quiet(7 * MIN)], now)).toEqual({ cpu: null, silent: 2 });
    expect(decide(look({ cpu: 90, silent: 1 }))).toEqual({ to: 3, reason: 'CPU was at 90 % on 1 of 2 VMs' });
    expect(to({ cpu: 1, silent: 1, points: calm(1, 2) })).toBeNull();
  });
  test('VMs that never came are given back, but not below the least, and the next step waits', () => {
    const late = (ms: number, serving: number, min = 1) => to({ replicas: 4, serving, note: { adding: iso(ms) }, rule: { min, max: 5, cpu: 70 } });
    expect([late(4 * MIN, 2), late(5 * MIN, 2), late(5 * MIN, 1, 3), late(5 * MIN, 4)]).toEqual([null, 2, 3, null]);
    expect([to({ cpu: 100, note: { gave_up: iso(4 * MIN) } }), to({ cpu: 100, note: { gave_up: iso(5 * MIN) } })]).toEqual([null, 3]);
  });
  test('those of a release that names a longer time to start have that much longer to come', () => {
    const of = (start_timeout_minutes?: number) => arriveMs({ start_timeout_minutes } as ReleaseConfig) / MIN;
    expect([of(), of(1), of(3), of(15)]).toEqual([5, 5, 5, 17]);
    const late = (ms: number) => decide(look({ replicas: 4, serving: 2, note: { adding: iso(ms) }, arriveMs: 17 * MIN }));
    expect([late(16 * MIN), late(17 * MIN)]).toEqual([null, { to: 2, reason: '2 VMs did not start within 17 minutes', late: true }]);
  });
});

/** The app under `load` (100 = what one VM can do) for `minutes`: how many VMs there are, look by look, and every change. `late`: at that second the report of VM `i` does not arrive. */
function run(load: (minute: number) => number, minutes: number, rule: AppAutoscale = { min: 1, max: 10, cpu: 70 }, bootS = 25, late: (s: number, i: number) => boolean = () => false) {
  let n = rule.min, note: AppAutoscaleNote = {}, busy = 0, over = 0;
  let vms = Array.from({ length: n }, () => ({ up: -3600, used: [] as number[], cpu: null as number | null, since: -Infinity, at: -Infinity }));
  const points: AppMetricPoint[] = [], changes: { s: number; from: number; to: number }[] = [];
  for (let s = 0; s < minutes * 60; s++) {
    const up = vms.filter((v) => v.up <= s), each = Math.min(100, load(s / 60) / up.length);
    if (load(s / 60) > up.length * 100) over++;
    busy += vms.length;
    for (const v of up) v.used.push(each);
    if (s % 30 === 7) up.forEach((v, i) => {
      // The host counts on: a report after one that was missed is the average since the last that was not.
      if (v.used.length && !late(s, i)) { v.cpu = v.used.reduce((a, b) => a + b, 0) / v.used.length; v.since = s - v.used.length; v.at = s; v.used = []; }
      if (s - v.at > 95) v.cpu = null; // as liveUtil
    });
    if (s % 10) continue;
    const said = up.filter((v) => v.cpu !== null), now = NOW + s * 1000;
    if (s % 60 === 0 && said.length) points.push({ t: now / 1000, cpu_pct: said.reduce((a, v) => a + v.cpu!, 0) / said.length, mem_mb: 1, vms: said.length, cpu_missing: up.length - said.length });
    if (note.adding && up.length >= n) delete note.adding;
    const step = decide({ rule, replicas: n, serving: up.length, ...cpuNow(up.map((v) => ({ up: v.up * 1000, since: v.since * 1000, at: v.at * 1000, cpu: v.cpu })), s * 1000), well: true, points: points.slice(-60), note, arriveMs: SCALE.arriveMs, now });
    if (!step) continue;
    changes.push({ s, from: n, to: step.to });
    const at = new Date(now).toISOString();
    note = { last: { at, from: n, to: step.to, reason: step.reason }, ...(step.to > n ? { adding: at } : {}) };
    vms = step.to > n ? [...vms, ...Array.from({ length: step.to - n }, () => ({ up: s + bootS, used: [], cpu: null, since: -Infinity, at: -Infinity }))] : vms.slice(0, step.to);
    n = step.to;
  }
  const turns = changes.filter((c, i) => i > 0 && (c.to > c.from) !== (changes[i - 1]!.to > changes[i - 1]!.from)).length;
  return { n, changes, turns, over, vmMinutes: busy / 60 };
}
const ups = (r: ReturnType<typeof run>) => r.changes.filter((c) => c.to > c.from);

describe('over a load curve', () => {
  test('a step from 0.4 to 4 VMs of work: enough of them within seven minutes, and down again one by one after ten quiet ones', () => {
    const r = run((m) => (m >= 10 && m < 40 ? 400 : 40), 80);
    expect(ups(r).map((c) => c.to)).toEqual([2, 3, 5, 6]);
    expect(ups(r).at(-1)!.s - 600).toBeLessThan(7 * 60);
    expect(ups(r)[0]!.s - 600).toBeLessThanOrEqual(60);
    const downs = r.changes.filter((c) => c.to < c.from);
    expect(downs.every((c, i) => c.from - c.to === 1 && c.s >= 49 * 60 && (i === 0 || c.s - downs[i - 1]!.s >= 120))).toBe(true);
    expect([r.n, r.turns]).toEqual([1, 1]);
  });
  test('a spike of half a minute costs one step up and one down, a spike of a second none', () => {
    const r = run((m) => (m >= 10 && m < 10.5 ? 300 : 30), 40);
    expect(r.changes.map((c) => c.to)).toEqual([2, 1]);
    expect(run((m) => (m >= 10 && m < 10 + 1 / 60 ? 1000 : 30), 40).changes).toEqual([]);
  });
  test('a spike whose VM is heard of late again: what it did before it had help does not add another', () => {
    const rule = { min: 1, max: 5, cpu: 40 }, silent = (s: number, i: number) => i === 0 && s > 660 && s < 750;
    expect(ups(run((m) => (m >= 10 && m < 11 ? 100 : 5), 30, rule, 25, silent)).map((c) => c.to)).toEqual([2]);
  });
  test('a report that was missed: the next one, long after the new VM came, still has the spike in it and does not add another', () => {
    const rule = { min: 1, max: 5, cpu: 20 }, missed = (s: number, i: number) => i === 0 && s > 640 && s < 720;
    expect(ups(run((m) => (m >= 10 && m < 11 ? 100 : 5), 30, rule, 25, missed)).map((c) => c.to)).toEqual([2]);
  });
  test('a slow ramp up and down: always enough VMs, one step at a time, and one turn', () => {
    const r = run((m) => (m < 90 ? 30 + m * 5 : 480 - (m - 90) * 5), 190);
    expect([r.over, r.turns, r.n]).toEqual([0, 1, 1]);
    expect(r.changes.every((c) => Math.abs(c.to - c.from) === 1)).toBe(true);
  });
  test('noise around the target: it does not go back and forth', () => {
    for (const mean of [55, 70, 120, 140, 200]) {
      let seed = 7;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const at = Array.from({ length: 6 * 60 * 6 }, () => mean * (0.7 + 0.6 * rnd()));
      const r = run((m) => at[Math.floor(m * 6)]!, 6 * 60);
      expect({ mean, turns: r.turns, few: r.changes.length <= 6 }).toEqual({ mean, turns: 0, few: true });
    }
  });
  test('load that comes and goes every six minutes is held, not followed', () => {
    const r = run((m) => (m % 12 < 6 ? 180 : 30), 180);
    expect([r.turns, r.n]).toEqual([0, 3]);
  });
  test('an app with nothing to do, as one whose visitors are all turned away before they reach it, stays at the least', () => {
    expect(run(() => 1, 120)).toMatchObject({ n: 1, changes: [] });
  });
});
