// A planned host roll must not page — and neither must a CP restart.
//
// This tests the REAL exported decision, not a copy of it. The first version of
// this file re-implemented the logic locally, and that is precisely how a
// regression reached production: changing UNREACHABLE_PROBES_TO_ALERT from 2 to
// 5 left the suite green at 7/7. The mutation test at the bottom now makes that
// impossible.
//
// WHY N=2, measured on prod over 10 days:
//   - every Stopping→Started window on the three live hosts, n=38: down 0.1–20.1s
//   - probe cadence 33.2s (53 consecutive gaps) ⇒ a roll fails AT MOST ONE probe
//   - shortest genuine outage: 259.1s ⇒ at least 8 failed probes
//   ⇒ 0 of 38 rolls alert, 7 of 7 real outages alert.
//
// THE REGRESSION THIS FILE EXISTS TO PREVENT (prod 2026-08-06, 5 min after
// deploy): the debounce counters are in-process and wiped on every CP restart,
// while two hosts sit permanently in state='lost' with proxy_reachable=false —
// still probed ('lost' is not 'gone'), not planned ('lost' is not 'quarantined').
// So every fresh CP counted them from zero, hit N=2, and paged. Two error events
// 44s after the deploy; two more on the blue-green swap. At 53 CP restarts a week
// that is ~106 spurious errors to remove ~5 roll events.

import { describe, test, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideProxySpeak, __resetProxyDebounce } from './hostHealth';

// prevReachable is hosts.proxy_reachable — durable, written by whichever CP
// probed last. true = "was fine", false = "already known unreachable".
const WAS_FINE = true;
const WAS_DOWN = false;

beforeEach(() => __resetProxyDebounce());

describe('a planned roll', () => {
  test('THE CASE: one missed probe says nothing', () => {
    expect(decideProxySpeak('h1', false, WAS_FINE)).toBe(false);   // the roll
    expect(decideProxySpeak('h1', true, WAS_FINE)).toBe(false);    // back, never announced
  });

  test('the 2026-08-06 roll shape produces zero events across three hosts', () => {
    const spoke: string[] = [];
    for (const h of ['h121', 'h124', 'h125']) {
      if (decideProxySpeak(h, false, WAS_FINE)) spoke.push(`${h}:down`);
      if (decideProxySpeak(h, true, WAS_FINE)) spoke.push(`${h}:up`);
    }
    expect(spoke).toEqual([]);
  });
});

describe('a CP restart', () => {
  test('THE REGRESSION: a chronically-lost host is NOT re-announced by a fresh CP', () => {
    // Fresh process (empty maps), host already known unreachable in the DB.
    // Under the broken version this returned true on the second probe.
    expect(decideProxySpeak('lost122', false, WAS_DOWN)).toBe(false);
    expect(decideProxySpeak('lost122', false, WAS_DOWN)).toBe(false);
    expect(decideProxySpeak('lost122', false, WAS_DOWN)).toBe(false);
  });

  test('53 CP restarts × 2 lost hosts produces ZERO events', () => {
    // The measured restart rate over 7 days. This is the whole cost of the bug.
    let events = 0;
    for (let restart = 0; restart < 53; restart++) {
      __resetProxyDebounce();
      for (const h of ['lost119', 'lost122']) {
        for (let probe = 0; probe < 3; probe++) {
          if (decideProxySpeak(h, false, WAS_DOWN)) events++;
        }
      }
    }
    expect(events).toBe(0);
  });

  test('a host that comes back after a restart still reports recovery', () => {
    // Adopted as already-announced, so the recovery IS news — an operator who
    // never saw the outage still needs to see it end.
    expect(decideProxySpeak('lost122', false, WAS_DOWN)).toBe(false);
    expect(decideProxySpeak('lost122', true, WAS_DOWN)).toBe(true);
  });
});

describe('a real outage', () => {
  test('two consecutive misses DO page', () => {
    expect(decideProxySpeak('h1', false, WAS_FINE)).toBe(false);
    expect(decideProxySpeak('h1', false, WAS_FINE)).toBe(true);
  });

  test('the shortest real outage measured (259s ≈ 8 probes) pages exactly once', () => {
    let n = 0;
    for (let i = 0; i < 8; i++) if (decideProxySpeak('h1', false, WAS_FINE)) n++;
    expect(n).toBe(1);
  });

  test('recovery is reported once, and only for an announced outage', () => {
    decideProxySpeak('h1', false, WAS_FINE);
    expect(decideProxySpeak('h1', false, WAS_FINE)).toBe(true);
    expect(decideProxySpeak('h1', true, WAS_FINE)).toBe(true);
    expect(decideProxySpeak('h1', true, WAS_FINE)).toBe(false);
  });

  test('hosts are independent', () => {
    expect(decideProxySpeak('a', false, WAS_FINE)).toBe(false);
    expect(decideProxySpeak('b', false, WAS_FINE)).toBe(false);
    expect(decideProxySpeak('a', false, WAS_FINE)).toBe(true);
    expect(decideProxySpeak('b', true, WAS_FINE)).toBe(false);
  });
});

describe('the test actually tests the shipped code', () => {
  test('the threshold under test is the one the source declares', () => {
    // The guard that would have caught the original mistake: the previous
    // version of this file carried its own copy of the logic, so mutating the
    // real constant changed nothing and the suite stayed green.
    const src = readFileSync(join(import.meta.dir, 'hostHealth.ts'), 'utf8');
    const m = src.match(/UNREACHABLE_PROBES_TO_ALERT\s*=\s*(\d+)/);
    expect(m).not.toBeNull();
    const declared = Number(m![1]);
    expect(declared).toBe(2);
    // And prove the imported function really honours it: exactly `declared`
    // consecutive misses to speak, no more, no fewer.
    __resetProxyDebounce();
    for (let i = 1; i < declared; i++) expect(decideProxySpeak('mut', false, WAS_FINE)).toBe(false);
    expect(decideProxySpeak('mut', false, WAS_FINE)).toBe(true);
  });
});
