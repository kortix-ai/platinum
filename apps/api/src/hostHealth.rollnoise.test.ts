// A planned host roll must not page.
//
// Rolling a host restarts platinum-host-agent, so the CP's :18048 probe misses
// for a few seconds of entirely planned work. That single miss used to book
// severity='error' and page Better Stack. The 2026-08-06 roll produced two error
// events — 33.3s and 33.2s wide — for three perfectly healthy machines.
//
// MEASURED ON PROD, 10 days, to pick the threshold from data rather than taste:
//   - every Stopping→Started window on the three live hosts, n=38: agent down
//     0.1s – 20.1s
//   - probe cadence: 33.2s (53 consecutive gaps off the CP journal)
//     ⇒ a roll can fail AT MOST ONE probe
//   - shortest GENUINE outage in the same window: 259.1s ⇒ at least 8 failed probes
//
// N=2 therefore separates them cleanly: 0 of 38 rolls alert, 7 of 7 real outages
// alert. N=3 buys nothing and doubles the delay.
//
// The cost is only to the ALERT: proxy_reachable=false is written on the FIRST
// failed probe, and the scheduler/status/placement paths gate on that column, so
// containment is not delayed by a single cycle.

import { describe, test, expect } from 'bun:test';

const UNREACHABLE_PROBES_TO_ALERT = 2;

// The decision, verbatim from probeAllHosts().
function makeProbe() {
  const consec = new Map<string, number>();
  const announced = new Set<string>();
  return function probe(host: string, reachable: boolean): 'unreachable' | 'reachable' | 'silent' {
    const fails = reachable ? 0 : (consec.get(host) ?? 0) + 1;
    if (reachable) consec.delete(host);
    else consec.set(host, fails);
    const speak = reachable ? announced.delete(host) : fails === UNREACHABLE_PROBES_TO_ALERT;
    if (!reachable && speak) announced.add(host);
    if (!speak) return 'silent';
    return reachable ? 'reachable' : 'unreachable';
  };
}

describe('a planned roll', () => {
  test('THE CASE: one missed probe (a roll) says NOTHING', () => {
    // Measured: rolls are down 0.1–20.1s against a 33.2s cadence, so they can
    // only ever miss one probe.
    const probe = makeProbe();
    expect(probe('h1', true)).toBe('silent');
    expect(probe('h1', false)).toBe('silent');   // the roll
    expect(probe('h1', true)).toBe('silent');    // back — and never announced
  });

  test('the 2026-08-06 roll shape produces zero events across three hosts', () => {
    const probe = makeProbe();
    const spoke: string[] = [];
    for (const h of ['h121', 'h124', 'h125']) {
      for (const reachable of [true, false, true, true]) {
        const r = probe(h, reachable);
        if (r !== 'silent') spoke.push(`${h}:${r}`);
      }
    }
    expect(spoke).toEqual([]);
  });
});

describe('a real outage', () => {
  test('two consecutive misses DO page', () => {
    const probe = makeProbe();
    expect(probe('h1', false)).toBe('silent');
    expect(probe('h1', false)).toBe('unreachable');
  });

  test('the shortest real outage measured (259s ≈ 8 probes) still pages, once', () => {
    const probe = makeProbe();
    const spoke: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = probe('h1', false);
      if (r !== 'silent') spoke.push(r);
    }
    // Announced exactly once, not on every cycle — a sustained outage must not
    // become a repeating page.
    expect(spoke).toEqual(['unreachable']);
  });

  test('recovery is reported only for an outage we announced', () => {
    const probe = makeProbe();
    probe('h1', false);
    expect(probe('h1', false)).toBe('unreachable');
    expect(probe('h1', true)).toBe('reachable');
    // And not a second time.
    expect(probe('h1', true)).toBe('silent');
  });

  test('a flapping host announces once per genuine outage, not per flap', () => {
    const probe = makeProbe();
    // miss, miss → announce; back → recover
    probe('h1', false); expect(probe('h1', false)).toBe('unreachable');
    expect(probe('h1', true)).toBe('reachable');
    // single miss again → silent (this is the roll shape)
    expect(probe('h1', false)).toBe('silent');
    expect(probe('h1', true)).toBe('silent');
    // a second genuine outage announces again
    probe('h1', false); expect(probe('h1', false)).toBe('unreachable');
  });
});

describe('hosts are independent', () => {
  test('one host down does not consume another host\'s budget', () => {
    const probe = makeProbe();
    expect(probe('a', false)).toBe('silent');
    expect(probe('b', false)).toBe('silent');   // b has its own counter
    expect(probe('a', false)).toBe('unreachable');
    expect(probe('b', true)).toBe('silent');    // b recovered before announcing
  });
});
