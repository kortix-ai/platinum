import { describe, expect, test } from 'bun:test';
import { classifySample, DEAD_FRESH_GRACE_MS, summariseL1 } from './cacheNodeInsight';

const sha = (c: string) => c.repeat(64);

describe('cache node insight', () => {
  test('dead = not in the sweep live set; volume frames and fresh writes are never judged', () => {
    const sampledAt = 10_000_000_000;
    const frozenAt = sampledAt + 60_000;
    const sample = [
      { sha: sha('a'), size: 10, age_s: 7200, idle_s: 0, hits: 0, vol: false },  // live
      { sha: sha('b'), size: 20, age_s: 7200, idle_s: 0, hits: 0, vol: false },  // dead
      { sha: sha('c'), size: 40, age_s: 60, idle_s: 0, hits: 0, vol: false },    // too new to judge
      { sha: sha('d'), size: 80, age_s: 7200, idle_s: 0, hits: -1, vol: true },  // volume frame
    ];
    const live = new Set([sha('a')]);
    expect(DEAD_FRESH_GRACE_MS).toBe(3_600_000);
    expect(classifySample(sample, sampledAt, live, frozenAt)).toEqual({
      checked: 2, checked_bytes: 30, dead: 1, dead_bytes: 20, vol: 1, vol_bytes: 80, too_new: 1,
      by_class: { unknown: { checked_bytes: 30, dead_bytes: 20 } },
    });
  });

  test('L1 duplication counts holders per sampled index across answering hosts', () => {
    const sample = [{ size: 1, vol: false }, { size: 2, vol: false }, { size: 4, vol: true }, { size: 8, vol: false }];
    const l1 = {
      h1: { checked: 3, present: [0, 1] },
      h2: { checked: 3, present: [0] },
      h3: { sent_at: '2026-10-08T00:00:00Z' }, // asked, not answered: not a holder and not in the denominator
    };
    expect(summariseL1(sample, l1, ['h1', 'h2'])).toEqual({
      hosts: 2, expected: 2, full: true, checked: 3, checked_bytes: 11, in_any: 2, in_any_bytes: 3, in_all: 1, in_all_bytes: 1,
    });
  });

  test('one responding host of several is not "every L1": coverage is reported and full stays false', () => {
    const sample = [{ size: 1, vol: false }, { size: 2, vol: false }];
    const l1 = { h1: { checked: 2, present: [0, 1] }, gone: { checked: 2, present: [] } };
    const s = summariseL1(sample, l1, ['h1', 'h2', 'h3']);
    expect(s.hosts).toBe(1);
    expect(s.expected).toBe(3);
    expect(s.full).toBe(false);
    expect(s.in_all_bytes).toBe(3); // all RESPONDING hosts, not every L1
  });
});
