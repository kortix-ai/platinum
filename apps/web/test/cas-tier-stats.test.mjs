// Contract tests for the Cache nodes tab's chunk-source panel maths
// (lib/cas-tier-stats.ts).
//
// Run: cd apps/web && bun test test/cas-tier-stats.test.mjs

import { describe, expect, test } from 'bun:test';
import { casTierPct, casTierShares, formatCasTierPct } from '../lib/cas-tier-stats.ts';

describe('casTierShares', () => {
  test('tier shares are over chunks served; zeroed chunks sit beside the bar', () => {
    const s = casTierShares({ l1: 850, l2: 140, s3: 10, trash: 0, zeroed: 5000 });
    expect(s.served).toBe(1000);
    expect(s.zeroed).toBe(5000);
    expect(s.tiers.map((t) => [t.key, Math.round(t.pct * 10) / 10])).toEqual([['l1', 85], ['l2', 14], ['s3', 1], ['trash', 0]]);
  });

  test('L2 outcomes are over requests, and timeouts + errors are the fall-through', () => {
    const s = casTierShares({ l2_attempts: 1000, l2_hits: 952, l2_misses: 10, l2_timeouts: 11, l2_errors: 27 });
    expect(s.l2.hits.pct).toBeCloseTo(95.2);
    expect(s.l2.fallthroughPct).toBeCloseTo(3.8);
    expect(s.l2.fallthroughTone).toBe('warn');
  });

  test('fall-through tone: under 1% ok, 5% and over bad', () => {
    expect(casTierShares({ l2_attempts: 1000, l2_timeouts: 5 }).l2.fallthroughTone).toBe('ok');
    expect(casTierShares({ l2_attempts: 100, l2_errors: 5 }).l2.fallthroughTone).toBe('bad');
  });

  test('no traffic is no data, not 0%', () => {
    const s = casTierShares({});
    expect(s.served).toBe(0);
    expect(s.tiers.every((t) => t.pct === null)).toBe(true);
    expect(s.l2.fallthroughPct).toBeNull();
    expect(s.l2.fallthroughTone).toBe('ok');
  });

  test('garbage and negative values read as zero', () => {
    const s = casTierShares({ l1: -4, l2: 'x', s3: 2 });
    expect(s.served).toBe(2);
    expect(s.tiers.find((t) => t.key === 's3').pct).toBe(100);
  });
});

describe('formatCasTierPct', () => {
  test('keeps a tiny real share visible', () => {
    expect(formatCasTierPct(null)).toBe('—');
    expect(formatCasTierPct(0)).toBe('0%');
    expect(formatCasTierPct(casTierPct(1, 5000))).toBe('<0.1%');
    expect(formatCasTierPct(84.987)).toBe('85.0%');
  });
});
