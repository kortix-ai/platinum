// A draining control plane must not make the FLEET look dead.
//
// 2026-07-27, prod: two real kortix-dev creates failed with `no capacity` while
// both hosts sat idle at 12-15% CPU. Chain:
//
//   14:12:05  old CP gets SIGTERM, starts draining
//   14:12:05→34  EVERY host poll/heartbeat answered 503 shutting_down (60 of them
//                across both hosts — they hold keep-alive connections, so they stay
//                pinned to the dying instance instead of being re-balanced onto the
//                new color by SO_REUSEPORT)
//   14:12:36-37  POST /v1/sandboxes → no_capacity
//
// The scheduler requires last_heartbeat < 30 s. A 29 s heartbeat blackout puts
// every host past it, so the placement query matches zero rows and a create fails
// on a fleet that is almost entirely idle. Every deploy did this.
//
// Serving heartbeats while draining is safe — the handler stamps liveness and
// capacity counters, starts nothing, owns no lease.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const SCHED = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

// The exemption predicate, lifted from the drain middleware so the test exercises
// the REAL expression rather than a copy that can drift.
const drainExemptSrc = (() => {
  const m = SERVER.match(/const drainExempt\s*=\s*([\s\S]*?);\n/);
  expect(m, 'the drain middleware must compute a drainExempt predicate').toBeTruthy();
  return m![1];
})();

const isExempt = (path: string): boolean =>
  new Function('path', `return (${drainExemptSrc});`)(path) as boolean;

test('a draining CP still answers host heartbeats', () => {
  expect(isExempt('/internal/hosts/host_64C819JXWMPWYE3FKG4AESPMMQ/heartbeat')).toBe(true);
  expect(isExempt('/internal/hosts/host_HVMX1VVNJ98MBGZHZHMYH6T4M4/heartbeat')).toBe(true);
});

test('/health stays exempt so the LB does not tear down draining connections', () => {
  expect(isExempt('/health')).toBe(true);
});

test('everything else still drains — a dying CP must not take new work', () => {
  // commands/poll especially: a draining instance handing out host commands would
  // claim work it is about to abandon.
  expect(isExempt('/internal/hosts/host_ABC/commands/poll')).toBe(false);
  expect(isExempt('/internal/hosts/host_ABC/commands/complete')).toBe(false);
  expect(isExempt('/v1/sandboxes')).toBe(false);
  expect(isExempt('/internal/admin/config.json')).toBe(false);
  expect(isExempt('/')).toBe(false);
  // Near-misses must not slip through the pattern.
  expect(isExempt('/internal/hosts/a/b/heartbeat')).toBe(false);
  expect(isExempt('/internal/hosts/heartbeat')).toBe(false);
  expect(isExempt('/v1/sandboxes/heartbeat')).toBe(false);
});

test('the heartbeat freshness window the scheduler demands is still wider than a drain', () => {
  // Why the exemption is load-bearing: the placement query filters on
  // last_heartbeat < N seconds, and the drain deadline is 30 s. If N ever drops
  // to or below the drain window, a deploy can blank the fleet again even with
  // heartbeats served — this fence catches that pairing.
  const m = SCHED.match(/last_heartbeat\)\s*<\s*(\d+)/);
  expect(m, 'scheduler must gate placement on heartbeat freshness').toBeTruthy();
  const freshnessS = Number(m![1]);
  const drainMs = Number((SERVER.match(/deadline=\$\{(\d+)\}ms|SHUTDOWN_DRAIN_MS\s*=\s*(\d+)/) || [])[1] ?? 30000);
  expect(freshnessS).toBeGreaterThan(0);
  expect(freshnessS * 1000).toBeGreaterThanOrEqual(drainMs);
});
