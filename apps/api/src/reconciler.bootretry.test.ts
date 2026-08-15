// Fence for the NEVER-502 boot-reliability guard (2026-07-06). An intermittent
// guest-boot failure ("in-VM agent didn't respond within 30s" — vsock never
// bound) left cold-boot sandboxes terminal-failed on a bad host (node-2 /
// kernel 6.8.0-134) while comp polled forever / the proxy 502'd. Two additive
// guards, both cause-independent:
//   1. reconcileFailedColdBoots — re-drives a boot-timeout failed-start onto a
//      DIFFERENT host up to PT_BOOT_MAX_ATTEMPTS, then fails FAST + terminal.
//   2. a boot-health auto-drain — when cold-boots fail across N DISTINCT
//      templates on one host (a host defect, not one bad image), drain it.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

// ── Guard 1: cold-boot auto-retry on a different host ──────────────────────
const RETRY = (() => {
  const start = SRC.indexOf('async function reconcileFailedColdBoots');
  expect(start, 'reconcileFailedColdBoots must exist').toBeGreaterThan(-1);
  const end = SRC.indexOf('\n}', start);
  return SRC.slice(start, end);
})();

test('boot-retry runs in the reconcile loop', () => {
  expect(SRC.includes('await reconcileFailedColdBoots()'),
    'reconcileFailedColdBoots must be called from the reconcile cycle').toBe(true);
});

test('boot-retry only re-homes host-transient boot-liveness failures', () => {
  // The error gate must match the in-VM-agent boot timeout, NOT template/data
  // errors (retrying "template materialize failed" elsewhere is pointless).
  expect(/BOOT_RETRYABLE_RE\s*=/.test(SRC),
    'a retryable-error regex must gate the retry').toBe(true);
  const re = /in-VM agent didn.?t respond/i;
  expect(re.test(SRC), 'the timeout signature must be retryable').toBe(true);
  expect(RETRY.includes('BOOT_RETRYABLE_RE.test'),
    'the retry loop must test the error against the gate before retrying').toBe(true);
});

// The gate is a regex in module scope, so evaluate the REAL literal rather than
// grepping for a phrase — a substring test passes against a regex that has been
// broken by an unescaped character.
test('boot-retry classifies host-saturation as retryable and data errors as terminal', () => {
  const m = SRC.match(/const BOOT_RETRYABLE_RE = (\/.*\/i);/);
  expect(m, 'BOOT_RETRYABLE_RE must be a single-line regex literal this test can evaluate').not.toBe(null);
  const body = m![1].slice(1, -2);
  const re = new RegExp(body, 'i');

  // A host-agent that REFUSES a spawn clone because its disk is saturated is
  // making a statement about the host, and the retry excludes that host. Before
  // 2026-08-14 there was no refusal at all: the clone queued, and one create
  // waited 1,274.6 s on prod ams-3 and then SUCCEEDED, which is why nobody knew.
  expect(re.test(
    'host reflink capacity exhausted: spawn sbx_01ABC waited 1m0s for one of the ' +
    "host's 2 reflink slots (2 in flight, 1 background, 3 foreground queued)"
  ), 'a refused spawn clone must re-home onto a host that is not saturated').toBe(true);

  expect(re.test("in-VM agent didn't respond within 30s")).toBe(true);

  // Still terminal: nothing about these gets better on another host.
  for (const terminal of [
    'template materialize failed: no such manifest',
    'clone rootfs (reflink then copy): exit status 1: cp: cannot stat',
    'disk quota exceeded',
  ]) {
    expect(re.test(terminal), `"${terminal}" must NOT be retried elsewhere`).toBe(false);
  }
});

test('boot-retry excludes hosts that already failed the boot', () => {
  expect(RETRY.includes('bootFailedHosts'),
    'failed hosts must be tracked so the retry lands on a DIFFERENT host').toBe(true);
  expect(RETRY.includes('excludeHostIds: failedHosts'),
    'the reschedule must exclude the already-failed hosts').toBe(true);
});

test('boot-retry is bounded and fails-fast (never infinite provisioning)', () => {
  expect(RETRY.includes('PT_BOOT_MAX_ATTEMPTS'),
    'retries must be bounded by a max-attempts budget').toBe(true);
  expect(/failedHosts\.length\s*>=\s*maxAttempts/.test(RETRY),
    'once the budget is spent the row must go terminal').toBe(true);
  expect(RETRY.includes("kind: 'boot_failed_terminal'"),
    'exhaustion must record a clear terminal event').toBe(true);
  expect(/deletedAt:\s*new Date\(\)/.test(RETRY),
    'a terminal exhausted boot must stamp deleted_at so it stops rescanning and reads as terminal').toBe(true);
});

test('boot-retry only touches plain cold-boot creates', () => {
  // Restore/clone/fork have their own failover; this must not double-drive them.
  expect(RETRY.includes("l.op = 'sandbox.create'"),
    'only the cold-boot create op is retried here').toBe(true);
  expect(RETRY.includes("op: 'sandbox.create'"),
    'the re-enqueued command must be a fresh cold-boot create').toBe(true);
});

// ── Guard 2: boot-health auto-cordon on template diversity ─────────────────
const BOOTCORDON = (() => {
  const anchor = SRC.indexOf('BOOT-HEALTH auto-cordon');
  expect(anchor, 'boot-health cordon block must exist').toBeGreaterThan(-1);
  const start = SRC.indexOf('WITH bad AS', anchor);
  const end = SRC.indexOf('RETURNING', start);
  return SRC.slice(start, end);
})();

test('boot-health cordon fires on DISTINCT-template diversity, not raw count', () => {
  // The whole point: distinguish a host defect (fails many templates) from one
  // bad image (fails one template) — must count DISTINCT templateId.
  expect(/count\(DISTINCT \(context->>'templateId'\)\)/.test(BOOTCORDON),
    'cordon must key on the number of DISTINCT failing templates').toBe(true);
  expect(BOOTCORDON.includes("kind = 'failed_start'"),
    'the diversity cordon reads failed_start events').toBe(true);
  expect(/HAVING count\(DISTINCT \(context->>'templateId'\)\) >=/.test(BOOTCORDON),
    'the HAVING must threshold on distinct templates').toBe(true);
});

test('boot-health CORDONS (reversible), never drains — draining cold-migrates over broken SSH and wedges', () => {
  // 2026-07-22: state='draining' cold-migrated a healthy host over host→host SSH
  // that was broken (publickey) → wedged forever. Must set the reversible cordon
  // flag, never state='draining'.
  expect(BOOTCORDON.includes("'cordoned', 'true'"),
    'boot-health must set the reversible cordon flag').toBe(true);
  expect(BOOTCORDON.includes("'cordonReason', 'boot_health'"),
    'the cordon must be tagged boot_health').toBe(true);
  expect(/SET state\s*=\s*'draining'/.test(BOOTCORDON),
    'boot-health must NEVER drain (drain cold-migrates → SSH wedge)').toBe(false);
});

test('boot-health cordon is tunable and defaults conservative', () => {
  expect(SRC.includes('PT_HOST_BOOT_DRAIN_TEMPLATES'),
    'the distinct-template threshold must be configurable').toBe(true);
  expect(SRC.includes("PT_HOST_BOOT_DRAIN_TEMPLATES ?? '3'"),
    'default threshold is 3 distinct templates').toBe(true);
});
