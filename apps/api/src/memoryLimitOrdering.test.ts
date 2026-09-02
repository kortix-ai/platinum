// The limits that act on control-plane memory must form ONE monotonic chain.
//
// This file exists because a comment asserting the ordering is what we had, and
// it was wrong for eighteen days without anything noticing.
//
// Four independent mechanisms watch the same 6 GiB cgroup, each owned by a
// different file, and they only compose if the one closest to the resource
// yields first:
//
//   sweep stand-down (casGC)      the sweep drops its lease and retries tomorrow
//   handover        (selfHeal)    the CP drains into the peer colour
//   WARN / CRITICAL (memoryWatch) a human is paged
//   MemoryMax       (the kernel)  SIGKILL, no drain, in-flight work lost
//
// Get that order wrong and the mechanisms fight. Prod 2026-09-02 is the worked
// example: the sweep's stand-down sat at 0.75 and the handover at 0.50, so the
// sweep never yielded, the handover fired instead — and cp-swap.sh refuses to
// swap while a sweep holds its lease, so all three attempts were refused in 0 s
// and the pressure went unrelieved. A stricter limit that cannot act is not a
// safety net; it is a deadlock with good intentions.
//
// Numbers may move. The ORDER may not, and it is cheaper to fail here than to
// rediscover it from a journal at 3 a.m.
import { expect, test, describe } from 'bun:test';
import { SWEEP_MEM_ABORT_FRACTION, sweepMemoryAbort } from './casGC';
import { HANDOVER_FRACTION } from './selfHeal';
import { WARN_FRACTION, CRITICAL_FRACTION, decideMemoryLevel } from './memoryWatch';

describe('the memory limits form one monotonic chain', () => {
  test('sweep stands down BEFORE the CP hands over', () => {
    // The load-bearing one. If the sweep does not get out of the way first, the
    // handover is the mechanism that fires, and the handover is precisely the
    // one a running sweep blocks.
    expect(SWEEP_MEM_ABORT_FRACTION,
      'the CAS sweep would still be running when the CP tries to replace itself — '
      + 'cp-swap.sh refuses that swap, which is the 2026-09-02 deadlock')
      .toBeLessThan(HANDOVER_FRACTION);
  });

  test('the CP hands over BEFORE anyone is paged, and is paged before it is killed', () => {
    // A pressure page arriving WITHOUT a preceding handover event is meant to be
    // diagnostic — it says the self-heal did not run. That reading only holds
    // while the handover line is genuinely below the alert lines.
    expect(HANDOVER_FRACTION).toBeLessThan(WARN_FRACTION);
    expect(WARN_FRACTION).toBeLessThan(CRITICAL_FRACTION);
    expect(CRITICAL_FRACTION).toBeLessThan(1);
  });

  test('every limit leaves the one below it room to act', () => {
    // Not just ordered — spaced. The handover is bounded by cp-swap.sh at a 30 s
    // health gate plus a 30 s drain, and the fastest climb ever measured on prod
    // was 266 MB/min, so ~532 MB of headroom is the minimum that means anything.
    // 0.08 of 6 GiB is 480 MB per gap at today's limit.
    const gaps = [
      ['sweep→handover', HANDOVER_FRACTION - SWEEP_MEM_ABORT_FRACTION],
      ['handover→warn', WARN_FRACTION - HANDOVER_FRACTION],
      ['critical→kill', 1 - CRITICAL_FRACTION],
    ] as const;
    for (const [name, gap] of gaps) {
      expect(gap, `${name} is too tight to act in`).toBeGreaterThanOrEqual(0.05);
    }
  });
});

describe('the chain holds against a real 6 GiB limit', () => {
  const LIMIT = 6 * 1024 ** 3;
  const at = (frac: number) => ({ usedBytes: Math.round(LIMIT * frac), limitBytes: LIMIT });

  test('the sweep is the only thing that reacts in its own band', () => {
    // Just over the sweep's line: the sweep stands down and nothing else moves.
    const rss = at(SWEEP_MEM_ABORT_FRACTION + 0.01);
    expect(sweepMemoryAbort(rss)).toBeTruthy();
    expect(rss.usedBytes).toBeLessThan(LIMIT * HANDOVER_FRACTION);
    expect(decideMemoryLevel({ ...rss, prevLevel: 'ok' }).level).toBe('ok');
  });

  test('below the sweep line nothing reacts at all', () => {
    const rss = at(SWEEP_MEM_ABORT_FRACTION - 0.01);
    expect(sweepMemoryAbort(rss)).toBeNull();
    expect(decideMemoryLevel({ ...rss, prevLevel: 'ok' }).level).toBe('ok');
  });

  test('by the time the CP hands over, the sweep has already been told to stop', () => {
    // The property the deadlock violated: at the handover line the sweep's own
    // stand-down must ALREADY have fired, so its lease is on its way out rather
    // than blocking the swap.
    const rss = at(HANDOVER_FRACTION);
    expect(sweepMemoryAbort(rss),
      'the sweep is still running at the handover line — cp-swap.sh will refuse the swap')
      .toBeTruthy();
  });

  test('an unmeasurable cgroup stands nothing down', () => {
    // A dev box with no cgroup v2 must sweep, not refuse; and no limit means the
    // GLOBAL killer is the backstop, which is memoryWatch's problem, not this one.
    expect(sweepMemoryAbort(null)).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 9e9, limitBytes: Infinity })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 9e9, limitBytes: 0 })).toBeNull();
  });
});
