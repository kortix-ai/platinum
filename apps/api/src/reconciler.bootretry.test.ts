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

// ── Guard 2: boot-health auto-drain on template diversity ──────────────────
const BOOTDRAIN = (() => {
  const anchor = SRC.indexOf('BOOT-HEALTH auto-drain');
  expect(anchor, 'boot-health drain block must exist').toBeGreaterThan(-1);
  const start = SRC.indexOf('WITH bad AS', anchor);
  const end = SRC.indexOf('RETURNING', start);
  return SRC.slice(start, end);
})();

test('boot-health drain fires on DISTINCT-template diversity, not raw count', () => {
  // The whole point: distinguish a host defect (fails many templates) from one
  // bad image (fails one template) — must count DISTINCT templateId.
  expect(/count\(DISTINCT \(context->>'templateId'\)\)/.test(BOOTDRAIN),
    'drain must key on the number of DISTINCT failing templates').toBe(true);
  expect(BOOTDRAIN.includes("kind = 'failed_start'"),
    'the diversity drain reads failed_start events').toBe(true);
  expect(/HAVING count\(DISTINCT \(context->>'templateId'\)\) >=/.test(BOOTDRAIN),
    'the HAVING must threshold on distinct templates').toBe(true);
});

test('boot-health drain is tunable and defaults conservative', () => {
  expect(SRC.includes('PT_HOST_BOOT_DRAIN_TEMPLATES'),
    'the distinct-template threshold must be configurable').toBe(true);
  expect(SRC.includes("PT_HOST_BOOT_DRAIN_TEMPLATES ?? '3'"),
    'default threshold is 3 distinct templates').toBe(true);
});
