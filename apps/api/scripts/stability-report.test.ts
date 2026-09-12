// The classification is the whole product here, so it is what gets tested.
//
// A stability report is only worth having if its number is honest in BOTH
// directions: it must not flatter itself by excusing real failures, and it must
// not panic over work we did to ourselves. Getting either wrong is worse than
// having no report — one hides an outage, the other sends you chasing a ghost.

import { test, expect, describe } from 'bun:test';
import { classifyFailure, summarize, CUSTOMER_FACING } from './stability-report';

describe('classifyFailure', () => {
  // The two real cases that made this file necessary, verbatim from prod.
  test('an operator bulk re-drive is not a product failure', () => {
    expect(classifyFailure(
      '[throttled: queued behind archiveGate past visibility timeout; re-driven at a paced rate]'
    )).toBe('operator');
  });

  test('an e2e fixture teardown is not traffic', () => {
    expect(classifyFailure('e2e cleanup: orphaned build for deleted template')).toBe('test');
  });

  test('a reconciler terminalising on purpose is operator work', () => {
    expect(classifyFailure('[reconcile: in_progress past visibility_timeout, host-agent crash?]')).toBe('operator');
  });

  // ── The direction that matters more: nothing real may be excused ──────────

  test('a real host failure counts against us', () => {
    for (const e of [
      'archive tar: exit status 2: tar: sbx_01ABC: Cannot stat: No such file or directory',
      'podman build: exit status 125',
      'guest vsock unreachable after 5s: connect: no such file or directory',
      'read unix @->/var/platinum/data/vms/sbx_01X/vsock.sock: i/o timeout',
    ]) {
      expect(classifyFailure(e), e).toBe('customer');
    }
  });

  test('an EMPTY reason counts against us — absence of evidence is not innocence', () => {
    // The tempting default is "unknown ⇒ ignore". That is exactly how a silent
    // failure mode disappears from a dashboard.
    expect(classifyFailure(null)).toBe('customer');
    expect(classifyFailure('')).toBe('customer');
    expect(classifyFailure(undefined)).toBe('customer');
  });

  test('a customer command that merely MENTIONS cleanup is not excused', () => {
    // Anchors are our own wording, not a loose keyword: a user's build that
    // fails while running a script called cleanup.sh is still a real failure.
    expect(classifyFailure('podman build: exit status 1 — RUN ./cleanup.sh failed')).toBe('customer');
  });
});

describe('summarize', () => {
  const row = (op: string, status: string, error_message: string | null = null, dur = 1) =>
    ({ op, status, error_message, dur });

  test('success rate excludes operator/test from the DENOMINATOR too', () => {
    // 8 ok, 2 real failures, 90 operator rows. Counting the operator rows as
    // attempts would report 9.7% — a fake outage. Ignoring them entirely would
    // lose the audit trail. They are excluded from the rate and REPORTED.
    const rows = [
      ...Array(8).fill(0).map(() => row('sandbox.create', 'done')),
      ...Array(2).fill(0).map(() => row('sandbox.create', 'failed', 'boom')),
      ...Array(90).fill(0).map(() => row('sandbox.create', 'failed', '[throttled: queued behind x]')),
    ];
    const [s] = summarize(rows);
    expect(s.successPct).toBeCloseTo(80, 5);   // 8 / (8+2)
    expect(s.customer).toBe(2);
    expect(s.operator).toBe(90);               // still visible
    expect(s.total).toBe(100);                 // nothing vanished
  });

  test('an all-noise op reports 100%, not a divide-by-zero', () => {
    const [s] = summarize([row('sandbox.archive', 'failed', 'e2e cleanup')]);
    expect(s.successPct).toBe(100);
    expect(Number.isFinite(s.successPct)).toBe(true);
    expect(s.test).toBe(1);
  });

  test('percentiles come from real durations and survive a single sample', () => {
    const rows = Array.from({ length: 100 }, (_, i) => row('sandbox.start', 'done', null, i + 1));
    const [s] = summarize(rows);
    expect(s.p50).toBeGreaterThanOrEqual(50);
    expect(s.p50).toBeLessThanOrEqual(52);
    expect(s.p95).toBeGreaterThanOrEqual(95);
    expect(summarize([row('sandbox.stop', 'done', null, 7)])[0].p50).toBe(7);
  });

  test('a null duration does not poison the percentiles', () => {
    const [s] = summarize([
      row('sandbox.stop', 'done', null, null as any),
      row('sandbox.stop', 'done', null, 4),
    ]);
    expect(s.p50).toBe(4);
  });

  test('ops are ranked by volume so the busiest path is read first', () => {
    const s = summarize([
      row('sandbox.exec', 'done'),
      ...Array(5).fill(0).map(() => row('sandbox.create', 'done')),
    ]);
    expect(s[0].op).toBe('sandbox.create');
  });
});

test('the customer-facing set is the things a user waits on', () => {
  // Background work matters, but a slow archive is not a broken product — and
  // if archive were in this set, one operator sweep would "breach the SLO".
  for (const op of ['sandbox.create', 'sandbox.start', 'sandbox.stop', 'sandbox.delete']) {
    expect(CUSTOMER_FACING.has(op), op).toBe(true);
  }
  // exec is deliberately absent — see FALLBACK_ONLY below.
  for (const op of ['sandbox.archive', 'sandbox.backup', 'template.build_from_spec', 'cas.gc']) {
    expect(CUSTOMER_FACING.has(op), op).toBe(false);
  }
});

describe('fallback-only operations', () => {
  test('exec is NOT scored as a rate — its successes never reach the queue', async () => {
    const { FALLBACK_ONLY } = await import('./stability-report');
    // exec goes direct over vsock; only a failed fast path enqueues a command.
    // The first run of this report scored exec 0.000% and called it the worst
    // SLI in the fleet. It was an artifact of where exec is recorded.
    expect(FALLBACK_ONLY.has('sandbox.exec')).toBe(true);
    expect(CUSTOMER_FACING.has('sandbox.exec')).toBe(false);
  });

  test('the two sets never overlap — an op cannot be both a rate and a count', async () => {
    const { FALLBACK_ONLY } = await import('./stability-report');
    for (const op of FALLBACK_ONLY) expect(CUSTOMER_FACING.has(op)).toBe(false);
  });
});

describe('benign races reuse the ingest classifier', () => {
  // hosts.ts already decides these must not page (cmd_failed_benign), but that
  // verdict only reached the host_events timeline — host_commands.status stays
  // 'failed', so every SLI over the queue still counted them. 13 of these in 7
  // days held sandbox.backup at 99.65%.
  test('a backup whose sandbox already stopped is not a product failure', () => {
    expect(classifyFailure('sandbox sbx_01ABC not running on this host', 'sandbox.backup')).toBe('benign');
    expect(classifyFailure('no api.sock for sbx_01ABC', 'sandbox.backup')).toBe('benign');
  });

  test('the SAME message on a user-facing op is NOT excused', () => {
    // The predicate is op-scoped on purpose: a user waiting on start/exec who is
    // told the sandbox is not running has really been failed.
    expect(classifyFailure('sandbox sbx_01ABC not running on this host', 'sandbox.start')).toBe('customer');
    expect(classifyFailure('sandbox sbx_01ABC not running on this host', 'sandbox.exec')).toBe('customer');
  });

  test('a real backup failure still counts', () => {
    expect(classifyFailure(
      'backup pause: exit status 1: ERROR ch_remote Error opening HTTP socket: Connection refused',
      'sandbox.backup')).toBe('customer');
  });

  test('benign rows leave the rate but stay visible in the total', () => {
    const rows = [
      ...Array(9).fill(0).map(() => ({ op: 'sandbox.backup', status: 'done', error_message: null, dur: 1 })),
      { op: 'sandbox.backup', status: 'failed', error_message: 'sandbox sbx_1 not running on this host', dur: 1 },
    ];
    const [s] = summarize(rows);
    expect(s.successPct).toBe(100);   // 9 / (9+0)
    expect(s.benign).toBe(1);
    expect(s.total).toBe(10);         // nothing vanished
  });
});
