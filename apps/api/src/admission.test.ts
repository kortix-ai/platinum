// Admission control: refuse work we are already too far behind to do.
//
// This is the CURE for the eight OOM kills of 2026-08-07/08, of which the
// cgroup ceiling is only the containment. When the database stalled, every
// request, timer and reconciler tick parked waiting for a connection and
// NOTHING bounded that queue. The process grew to ~15.8 GB of a 16 GB node and
// the kernel's GLOBAL OOM killer took the whole box — sshd could not fork a
// session, so recovery needed a Scaleway power-cycle.
//
// A queued request is not free: it holds its parsed body, headers and closure
// graph. Measured on prod the CP costs ~0.7 MB per request, so an unbounded
// queue converts a slow database directly into node death.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';

/**
 * The gate's admission decision, mirrored so it can be asserted without booting
 * a server. The source guard at the bottom fails if server.ts stops matching.
 */
function admit(args: {
  inFlight: number; max: number; drainExempt: boolean;
}): { admit: boolean; status: number } {
  const { inFlight, max, drainExempt } = args;
  if (inFlight >= max && !drainExempt) return { admit: false, status: 503 };
  return { admit: true, status: 200 };
}

const MAX = 1000;
const at = (inFlight: number, drainExempt = false) => admit({ inFlight, max: MAX, drainExempt });

test('normal operation is untouched — single-digit in-flight', () => {
  // The 2026-08-08 drain logged inFlight=1. A legitimate burst is tens.
  expect(at(1).admit).toBe(true);
  expect(at(50).admit).toBe(true);
  expect(at(500).admit).toBe(true);
});

test('THE OOM MECHANISM: an unbounded queue is refused instead of accumulated', () => {
  // 15.8 GB at ~0.7 MB/request is ~24,000 queued requests. The ceiling stops
  // that at 1000, bounding the queue to well under a gigabyte.
  expect(at(1000).admit).toBe(false);
  expect(at(1000).status).toBe(503);
  expect(at(24_000).admit).toBe(false);
});

test('the boundary is inclusive — MAX in flight means full', () => {
  expect(at(999).admit).toBe(true);
  expect(at(1000).admit).toBe(false);
});

test('heartbeats are NEVER shed', () => {
  // Shedding them makes the fleet read as dead: last_heartbeat goes stale, the
  // scheduler finds zero eligible hosts, and a slow database becomes
  // `no capacity` on top of itself. That is the 2026-07-27 failure arriving by
  // a different road.
  expect(at(24_000, true).admit).toBe(true);
  expect(at(1000, true).admit).toBe(true);
});

test('the ceiling is far above healthy, so it cannot fire on a busy afternoon', () => {
  // An admission limit that trips in normal operation is an outage generator.
  // 1000 is ~20x the largest legitimate burst we have observed.
  expect(MAX).toBeGreaterThanOrEqual(500);
  // ...and low enough that the queue it permits stays well under the cgroup
  // limit: 1000 * ~0.7 MB is under a gigabyte, against a 7 GB ceiling.
  expect(MAX).toBeLessThanOrEqual(5000);
});

test('SOURCE GUARD: the real gate sheds, and sheds AFTER the drain gate', () => {
  // Ordering matters: a draining CP is finishing work, not taking more, and its
  // in-flight count is meaningless for admission. Shedding before the drain
  // branch would also strip the Connection: close that migrates keep-alives.
  const src = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  const gate = src.slice(src.indexOf('const drainExempt ='), src.indexOf('try { await next(); }'));
  const code = gate.split('\n').filter((l: string) => !l.trim().startsWith('//')).join('\n');
  expect(code).toContain('MAX_INFLIGHT');
  expect(code).toContain('overloaded');
  // heartbeats keep their exemption on this path too
  expect(code).toMatch(/inFlight >= MAX_INFLIGHT && !drainExempt/);
  // shed BEFORE taking a slot, or a refused request occupies one it never got
  expect(code.indexOf('MAX_INFLIGHT')).toBeLessThan(code.indexOf('inFlight++'));
  // and AFTER the drain branch
  expect(code.indexOf('shutting_down')).toBeLessThan(code.indexOf('MAX_INFLIGHT'));
});

test('SOURCE GUARD: the peak is recorded so the ceiling can be tightened', () => {
  // The threshold above is my estimate. Guessing one from a fresh-boot
  // measurement is exactly how the memory watch shipped miscalibrated and paged
  // on healthy steady state — so the evidence needed to correct it is emitted
  // from the start, not added after the next incident.
  const src = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  expect(src).toContain('inFlightPeak');
  expect(src).toContain('registerInFlightProbe');
});

// ── The memory-admission valve — the OTHER dimension of admission control ────
//
// MAX_INFLIGHT above bounds the COUNT of in-flight requests. It did not stop
// the 2026-09-18 OOM shape and structurally cannot: the retained bytes were
// INCOMING request bodies buffered in Socket._readableState (Bun has no
// server-side body backpressure), and the growth was driven by allocation
// CHURN, not by the in-flight count — the cgroup climbed 0.23 → 5.45 GB in four
// seconds with inFlight in single digits. So a second gate keys on MEMORY: once
// the cgroup is over the engage fraction, customer WRITES (the body flood) are
// shed with a braked 503 + Connection: close so the armed handover can land
// before the kill. Pure logic is covered in memoryAdmission.test.ts; here we
// guard the WIRING in server.ts, which the unit tests cannot see.

test('SOURCE GUARD: the memory valve sheds writes AFTER MAX_INFLIGHT and BEFORE the slot', () => {
  const src = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  const gate = src.slice(src.indexOf('const drainExempt ='), src.indexOf('try { await next(); }'));
  const code = gate.split('\n').filter((l: string) => !l.trim().startsWith('//')).join('\n');
  // The valve is wired on the real admission path, gated on both the latch and
  // the write-shape predicate (never sheds reads or fleet control).
  expect(code).toContain('memoryShedEngaged()');
  expect(code).toContain('isShedableWrite(c.req.method, path)');
  expect(code).toMatch(/memoryShedEngaged\(\)\s*&&\s*isShedableWrite/);
  // Connection: close — tear the flood's keep-alive sockets down so their
  // buffered bodies are freed instead of reused for the next write.
  expect(code).toMatch(/c\.header\('Connection',\s*'close'\)/);
  // Ordering: the memory shed comes AFTER the count gate (memory is the more
  // urgent, last-line refusal) and BEFORE the counter, so a shed request — like
  // a count-shed one — occupies no admission slot it was refused.
  expect(code.indexOf('MAX_INFLIGHT')).toBeLessThan(code.indexOf('memoryShedEngaged()'));
  expect(code.indexOf('memoryShedEngaged()')).toBeLessThan(code.indexOf('inFlight++'));
  // It counts each refusal for the metric/counter.
  expect(code).toContain('countMemoryShed()');
});

test('SOURCE GUARD: the fast loop is the single writer of the valve latch', () => {
  // The request path only READS memoryShedEngaged(); the latch is updated in one
  // place — the memory sample loop — so there is no per-request race to set it.
  const mw = require('fs').readFileSync(`${import.meta.dir}/memoryWatch.ts`, 'utf8');
  expect(mw).toContain('updateMemoryShedLatch(');
  const srv = require('fs').readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  expect(srv).not.toContain('updateMemoryShedLatch');
});
