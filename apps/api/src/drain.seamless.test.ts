// A deploy must not fail sandbox starts.
//
// Caddy proxies to 127.0.0.1:3000 over KEEP-ALIVE. SO_REUSEPORT balances NEW
// connections across the blue/green pair; it never re-balances ESTABLISHED
// ones. So for the whole drain, Caddy's pooled connections stay pinned to the
// dying colour — and the drain gate answered every one of them with
// `503 shutting_down`. Caddy does not retry a 503, so it reached the user.
//
// Heartbeats were exempted on 2026-07-27 after exactly this (60 rejected
// heartbeats pushed last_heartbeat past the scheduler's 30 s window and two
// real creates failed with `no capacity` while both hosts sat at 12-15% CPU).
// POST /v1/sandboxes and /start were left on the failing path.
//
// The rule this file pins: a draining CP that can still serve MUST still serve,
// and must tell the client not to reuse the connection so the pool migrates to
// the new colour by attrition. Refusal starts only once we can no longer
// promise to finish, i.e. past the drain deadline.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';

/**
 * The gate's decision, extracted so it can be asserted without booting a
 * server. Mirrors server.ts's middleware exactly — see the source guard below,
 * which fails if the real gate stops matching this shape.
 */
function drainDecision(args: {
  shuttingDown: boolean; path: string; now: number; drainDeadline: number;
}): { serve: boolean; status: number; connectionClose: boolean } {
  const { shuttingDown, path, now, drainDeadline } = args;
  const drainExempt = path === '/health' || /^\/internal\/hosts\/[^/]+\/heartbeat$/.test(path);
  if (shuttingDown && !drainExempt) {
    if (now >= drainDeadline) return { serve: false, status: 503, connectionClose: true };
    return { serve: true, status: 200, connectionClose: true };
  }
  return { serve: true, status: 200, connectionClose: false };
}

const T0 = 1_000_000;
const DEADLINE = T0 + 30_000;
const draining = (path: string, now = T0) =>
  drainDecision({ shuttingDown: true, path, now, drainDeadline: DEADLINE });

test('THE BUG: a sandbox START during a deploy is served, not 503d', () => {
  const d = draining('/v1/sandboxes/sbx_01ABC/start');
  expect(d.serve).toBe(true);
  expect(d.status).toBe(200);
});

test('THE BUG: a sandbox CREATE during a deploy is served, not 503d', () => {
  const d = draining('/v1/sandboxes');
  expect(d.serve).toBe(true);
  expect(d.status).toBe(200);
});

test('every served drain response closes the connection', () => {
  // This is what actually drains Caddy's keep-alive pool. Without it the client
  // reuses the same pinned socket and never migrates to the new colour, so the
  // dying process keeps taking traffic until it exits.
  expect(draining('/v1/sandboxes').connectionClose).toBe(true);
  expect(draining('/v1/templates').connectionClose).toBe(true);
});

test('past the deadline it DOES refuse — we can no longer promise to finish', () => {
  const d = draining('/v1/sandboxes', DEADLINE + 1);
  expect(d.serve).toBe(false);
  expect(d.status).toBe(503);
  // Still closes: a refused client must reconnect to the new colour, not retry
  // into the same dying socket.
  expect(d.connectionClose).toBe(true);
});

test('exactly at the deadline it refuses (boundary is inclusive)', () => {
  expect(draining('/v1/sandboxes', DEADLINE).status).toBe(503);
  expect(draining('/v1/sandboxes', DEADLINE - 1).status).toBe(200);
});

test('heartbeats stay exempt — the 2026-07-27 fix must not regress', () => {
  // A drained fleet reads as a DEAD fleet: last_heartbeat goes stale, the
  // scheduler finds zero eligible hosts, and creates fail with `no capacity`.
  const d = draining('/internal/hosts/host_A3Z35W12AZT0JSNPAEZ5D7PXEF/heartbeat');
  expect(d.serve).toBe(true);
  expect(d.connectionClose).toBe(false); // exempt path is untouched
});

test('/health stays exempt so the LB does not yank draining connections', () => {
  expect(draining('/health').serve).toBe(true);
  expect(draining('/health').connectionClose).toBe(false);
});

test('normal operation is completely unaffected', () => {
  const d = drainDecision({
    shuttingDown: false, path: '/v1/sandboxes', now: T0, drainDeadline: Infinity,
  });
  expect(d).toEqual({ serve: true, status: 200, connectionClose: false });
});

test('SOURCE GUARD: the real gate still serves during drain', () => {
  // A local re-implementation can drift from the thing it claims to describe.
  // The 503 was previously UNCONDITIONAL here; if it ever returns to that, the
  // tests above would still pass while production went back to failing starts.
  const src = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  // End the slice at the count gate: the drain branch (both Connection: close
  // headers) lives BEFORE it. The memory-admission valve that follows adds its
  // own, unrelated Connection: close, and including it here would make this
  // guard count three and fail on a change it is not meant to police.
  const gate = src.slice(src.indexOf('const drainExempt ='), src.indexOf('if (inFlight >= MAX_INFLIGHT'));
  const code = gate.split('\n').filter((l: string) => !l.trim().startsWith('//')).join('\n');
  // It must refuse only behind a deadline check, and must set Connection: close
  // on BOTH paths — the refusal AND the served one. Asserting merely that the
  // header appears somewhere is not enough: dropping it from the served path
  // alone leaves the header in the refuse branch, and that is the version that
  // silently reintroduces the bug. Without it on the served path, Caddy reuses
  // the pinned socket and its pool never migrates to the new colour, so the
  // dying process keeps taking traffic right up to exit.
  expect(code).toContain('drainDeadline');
  const closeHeaders = code.match(/Connection['"]?\s*,\s*['"]close/g) ?? [];
  expect(closeHeaders.length).toBe(2);
  // ...and the refusal must be conditional, not the first thing in the branch.
  const refuseAt = code.indexOf('shutting_down');
  const deadlineAt = code.indexOf('drainDeadline');
  expect(deadlineAt).toBeGreaterThan(-1);
  expect(deadlineAt).toBeLessThan(refuseAt);
});

test('SOURCE GUARD: the listener is closed BEFORE the drain flag is set', () => {
  // Ordering is load-bearing: while the listener is bound, SO_REUSEPORT keeps
  // handing this dying colour a share of every NEW connection. Flipping the
  // flag first meant accepting fresh connections purely to fail them.
  const src = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  const fn = src.slice(src.indexOf('async function gracefulShutdown'));
  const stopAt = fn.indexOf('server as any).stop');
  const flagAt = fn.indexOf('shuttingDown = true');
  expect(stopAt).toBeGreaterThan(-1);
  expect(flagAt).toBeGreaterThan(-1);
  expect(stopAt).toBeLessThan(flagAt);
});
