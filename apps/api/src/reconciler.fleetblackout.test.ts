// The reconciler must never evacuate the entire fleet at once.
//
// 2026-08-08: the database ran out of connections, heartbeat writes stopped
// landing, and all three production hosts crossed the five-minute silence line
// inside the same second. The reconciler marked every one of them 'lost' and
// began restoring every running sandbox from backup — onto a fleet that was
// completely healthy. Those restores queued on the same exhausted pool that was
// blocking the heartbeats, so the recovery action fed the fault that triggered
// it. A customer's /start?wait_ms=15000 failed in the middle of it.
//
// The decision is a pure function so the arithmetic can be pinned here; the
// population it counts is pinned against real Postgres in the .int sibling.

import { test, expect } from 'bun:test';
import { isFleetWideBlackout } from './reconciler';

test('the incident: every in-service host silent in the same cycle is refused', () => {
  // The exact shape of 2026-08-08 — three ready hosts, all silent at once.
  expect(isFleetWideBlackout({ silent: 3, expected: 3 })).toBe(true);
});

test('one host of three going silent is a genuine host failure', () => {
  // The common case, and the one failover exists for. Must still act.
  expect(isFleetWideBlackout({ silent: 1, expected: 3 })).toBe(false);
});

test('a majority going silent still fails over — only TOTALITY is suspicious', () => {
  // Two of three is survivable and plausibly real (a rack, a switch). The
  // remaining host proves the CP can still see heartbeats, so the observation
  // is trustworthy and the sandboxes on the dead two should move.
  expect(isFleetWideBlackout({ silent: 2, expected: 3 })).toBe(false);
});

test('a single-host fleet still fails over when it goes silent', () => {
  // With one host, "all hosts are silent" and "the host died" are the same
  // observation. Refusing here would disable failover exactly when a fleet has
  // no redundancy — the case where it matters most.
  expect(isFleetWideBlackout({ silent: 1, expected: 1 })).toBe(false);
});

test('two hosts is the smallest fleet where simultaneity carries information', () => {
  expect(isFleetWideBlackout({ silent: 2, expected: 2 })).toBe(true);
});

test('a quiet fleet with nothing silent is not a blackout', () => {
  expect(isFleetWideBlackout({ silent: 0, expected: 3 })).toBe(false);
});

test('an empty fleet is not a blackout', () => {
  // No hosts registered yet (fresh control plane). 0 >= 0 must not trip the
  // guard into paging on every cycle of an idle install.
  expect(isFleetWideBlackout({ silent: 0, expected: 0 })).toBe(false);
});

test('a fleet of one that is not silent is not a blackout', () => {
  expect(isFleetWideBlackout({ silent: 0, expected: 1 })).toBe(false);
});

test('silent can never exceed expected, but the guard holds if it does', () => {
  // Defensive: the two counts come from one survey over one snapshot, so this
  // is unreachable today. If a future refactor ever counts them separately,
  // the guard must fail SAFE (refuse to evacuate) rather than fall through.
  expect(isFleetWideBlackout({ silent: 4, expected: 3 })).toBe(true);
});

test('scales to a large fleet', () => {
  // The rule is proportional, not a hardcoded fleet size.
  expect(isFleetWideBlackout({ silent: 30, expected: 30 })).toBe(true);
  expect(isFleetWideBlackout({ silent: 29, expected: 30 })).toBe(false);
});
