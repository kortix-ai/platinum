// A single timed-out edge probe must not page or cordon a healthy host.
//
// Platinum dev error 324bc337 (KRTX-3472): `[edge_unreachable] host edge proxy
// (:80) not answering … cordoned`. The edge probe runs every ~33s; a planned
// host roll restarts the edge for seconds, so at N=1 that single failed sample
// was booked as severity='error' and cordoned the host. The :18048 probe next
// to it already debounces at N=2 for the same reason (hostHealth.rollnoise).
//
// This tests the REAL exported decision, not a copy, and the last test proves
// it honours the constant declared in the source.
import { describe, test, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideEdgeHealth, __resetProxyDebounce } from './hostHealth';

const WAS_FINE = true;
const WAS_DOWN = false;
const NEVER_SEEN = null;

beforeEach(() => __resetProxyDebounce());

describe('a planned roll', () => {
  test('THE CASE: one failed edge probe neither cordons nor pages', () => {
    expect(decideEdgeHealth('h1', false, WAS_FINE)).toEqual({ down: false, speak: false });
    expect(decideEdgeHealth('h1', true, WAS_FINE)).toEqual({ down: false, speak: false });
  });

  test('a roll across three hosts produces zero events', () => {
    const spoke: string[] = [];
    for (const h of ['h121', 'h124', 'h125']) {
      if (decideEdgeHealth(h, false, WAS_FINE).speak) spoke.push(`${h}:down`);
      if (decideEdgeHealth(h, true, WAS_FINE).speak) spoke.push(`${h}:up`);
    }
    expect(spoke).toEqual([]);
  });
});

describe('a real outage', () => {
  test('the second consecutive failure confirms it and says so once', () => {
    expect(decideEdgeHealth('h1', false, WAS_FINE)).toEqual({ down: false, speak: false });
    expect(decideEdgeHealth('h1', false, WAS_FINE)).toEqual({ down: true, speak: true });
    // A longer outage (measured: 259s ≈ 8 probes) still announces one event.
    for (let i = 0; i < 6; i++) {
      expect(decideEdgeHealth('h1', false, WAS_FINE)).toEqual({ down: true, speak: false });
    }
  });

  test('recovery is reported once, after the confirmed outage', () => {
    decideEdgeHealth('h1', false, WAS_FINE);
    expect(decideEdgeHealth('h1', false, WAS_FINE)).toEqual({ down: true, speak: true });
    expect(decideEdgeHealth('h1', true, WAS_DOWN)).toEqual({ down: false, speak: true });
    expect(decideEdgeHealth('h1', true, WAS_FINE)).toEqual({ down: false, speak: false });
  });

  test('hosts are independent', () => {
    expect(decideEdgeHealth('a', false, WAS_FINE)).toEqual({ down: false, speak: false });
    expect(decideEdgeHealth('b', false, WAS_FINE)).toEqual({ down: false, speak: false });
    expect(decideEdgeHealth('a', false, WAS_FINE)).toEqual({ down: true, speak: true });
    expect(decideEdgeHealth('b', true, WAS_FINE)).toEqual({ down: false, speak: false });
  });
});

describe('a CP restart', () => {
  test('a host already durably down is adopted, not re-announced', () => {
    for (let probe = 0; probe < 3; probe++) {
      expect(decideEdgeHealth('down1', false, WAS_DOWN)).toEqual({ down: true, speak: false });
    }
    // Its recovery is still news.
    expect(decideEdgeHealth('down1', true, WAS_DOWN)).toEqual({ down: false, speak: true });
  });

  test('a first sighting that fails twice confirms down without inventing an outage event transition', () => {
    expect(decideEdgeHealth('new1', false, NEVER_SEEN)).toEqual({ down: false, speak: false });
    expect(decideEdgeHealth('new1', false, NEVER_SEEN)).toEqual({ down: true, speak: false });
  });
});

describe('the test actually tests the shipped code', () => {
  test('the threshold under test is the one the source declares', () => {
    const src = readFileSync(join(import.meta.dir, 'hostHealth.ts'), 'utf8');
    const m = src.match(/UNREACHABLE_PROBES_TO_ALERT\s*=\s*(\d+)/);
    expect(m).not.toBeNull();
    const declared = Number(m![1]);
    expect(declared).toBe(2);
    __resetProxyDebounce();
    for (let i = 1; i < declared; i++) {
      expect(decideEdgeHealth('mut', false, WAS_FINE).down).toBe(false);
    }
    expect(decideEdgeHealth('mut', false, WAS_FINE)).toEqual({ down: true, speak: true });
  });
});
