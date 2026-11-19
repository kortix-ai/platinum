import { expect, test } from 'bun:test';
import { allocationHeadroom, rejectionSummary } from './adminCapacity';

const host = (ramGiB = 100) => ({ cpu_total: 240, cpu_allocated: 50,
  ram_total_mb: 386303, ram_allocated_mb: ramGiB * 1024, placement_healthy: true });

test('reported fleet snapshot has room despite one nearly full host', () => {
  const result = allocationHeadroom([350, 296, 235, 228, 188.5].map(host), 0.95, 1, 16384, 4);
  expect(result.recommendation.action).toBe('ok');
  expect(result.hosts.map(h => h.headroom_std)).toEqual([0, 3, 7, 8, 10]);
  expect(result.headroom).toBe(28);
});

test('RAM reserve and per-host fragmentation matter even with low real usage', () => {
  const result = allocationHeadroom([host(355), host(355)], 0.95, 1, 16384, 4);
  expect(result.headroom).toBe(0);
  expect(result.recommendation.action).toBe('buy_now');
  expect(result.hosts[0].ram_limit_mb).toBeCloseTo(366987.85);
  expect(result.hosts[0].ram_headroom_mb).toBeCloseTo(3467.85);
});

test('CPU on one host cannot be combined with RAM on another', () => {
  const result = allocationHeadroom([{ ...host(0), cpu_allocated: 240 }, host(380)], 0.95, 1, 256, 1);
  expect(result.headroom).toBe(0);
  expect(result.hosts.every(h => h.headroom_std === 0)).toBe(true);
});

test('unhealthy inventory never contributes slots or a hardware recommendation', () => {
  const unhealthy = { ...host(0), placement_healthy: false };
  const result = allocationHeadroom([unhealthy], 0.95, 1, 256, 1);
  expect(result.headroom).toBe(0);
  expect(result.recommendation.action).toBe('consider');
  expect(result.recommendation.reason).toContain('health');
  expect(allocationHeadroom([], 0.95, 1, 256, 1).recommendation.action).toBe('consider');
});

test('headroom respects live CPU overcommit and RAM ratios', () => {
  const h = { ...host(0), cpu_total: 4, cpu_allocated: 4, ram_total_mb: 10000, ram_allocated_mb: 7000 };
  expect(allocationHeadroom([h], 0.8, 2, 1024, 1).headroom).toBe(0);
  expect(allocationHeadroom([h], 0.95, 2, 1024, 1).headroom).toBe(2);
});

test('51st row distinguishes exactly 50 from a capped rejection count', () => {
  const now = Date.parse('2026-09-29T00:00:00Z');
  const rows = Array.from({ length: 50 }, () => ({ created_at: new Date(now - 60_000) }));
  expect(rejectionSummary(rows, now)).toEqual({ last_hour: 50, last_hour_exact: true, last_5_min: 50, last_5_min_exact: true, last_5_min_opted_out: 0 });
  expect(rejectionSummary([...rows, rows[0]], now)).toEqual({ last_hour: 50, last_hour_exact: false, last_5_min: 50, last_5_min_exact: false, last_5_min_opted_out: 0 });
  expect(rejectionSummary([...rows, { created_at: new Date(now - 6 * 60_000) }], now))
    .toEqual({ last_hour: 50, last_hour_exact: false, last_5_min: 50, last_5_min_exact: true, last_5_min_opted_out: 0 });
  expect(rejectionSummary([], now).last_hour).toBe(0);
});

test('a dedicated-pool refusal the caller declined to spill is counted apart', () => {
  const now = Date.parse('2026-10-27T19:35:00Z');
  const at = (ms: number, pool_fallback?: string | null) => ({ created_at: new Date(now - ms), pool_fallback });
  const s = rejectionSummary([at(10_000, 'none'), at(20_000, 'any'), at(30_000, null), at(40_000, 'none'), at(6 * 60_000, 'none')], now);
  expect(s.last_5_min).toBe(4);
  expect(s.last_5_min_opted_out).toBe(2);
  expect(s.last_hour).toBe(5);
});

test('warm spares: off by default, and a fleet short of them is a consider, never a buy', () => {
  const busy = host(100);
  const idle = { ...host(0), cpu_allocated: 0 };
  expect(allocationHeadroom([busy, busy], 0.95, 1, 16384, 4).recommendation.action).toBe('ok');
  const short = allocationHeadroom([busy, idle], 0.95, 1, 16384, 4, 2);
  expect(short.warm_spares).toEqual({ want: 2, have: 1 });
  expect(short.recommendation.action).toBe('consider');
  expect(allocationHeadroom([busy, idle, idle], 0.95, 1, 16384, 4, 2).recommendation.action).toBe('ok');
  // An unhealthy idle host is no spare.
  expect(allocationHeadroom([busy, { ...idle, placement_healthy: false }], 0.95, 1, 16384, 4, 1).warm_spares.have).toBe(0);
});
