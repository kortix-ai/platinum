// Fence for the health auto-drain blast-radius fix (2026-06-14). A bad image
// that panics guests (-> ch_died) or wedges invm-agents (-> invm_unreachable)
// emits one error host_event PER sandbox; both kinds are severity='error' and
// neither is deduped. The old auto-drain used a DENY-list (`kind NOT IN
// ('failed_start','cmd_failed')`) which let those two slip through, so ~10 bad
// guests on one host crossed the 10-errors/5min threshold and STICKY-drained
// the whole host for every tenant -> cluster scheduling outage. This is the
// same class as the 'workload failures must never auto-drain a host' fix, only
// half-applied. The gate is now a POSITIVE allow-list of host-health kinds, so
// a newly-added per-sandbox error kind can never silently re-open the hole.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

// Isolate the auto-drain SQL query (the `bad` CTE) so we match only its kind
// filter — NOT the `kind NOT IN` clauses elsewhere in the reconciler, and NOT
// the `kind: 'host_lost'` event the drain itself records on success.
const AUTODRAIN = (() => {
  const anchor = SRC.indexOf('Health-based auto-drain');
  expect(anchor, 'auto-drain block must exist').toBeGreaterThan(-1);
  const start = SRC.indexOf('WITH bad AS', anchor);
  const end = SRC.indexOf('RETURNING', start);
  expect(start, 'auto-drain query must exist').toBeGreaterThan(-1);
  expect(end, 'auto-drain query must terminate').toBeGreaterThan(start);
  return SRC.slice(start, end);
})();

test('auto-drain gates on a POSITIVE allow-list, never a deny-list', () => {
  expect(/kind IN \(/.test(AUTODRAIN),
    "auto-drain must use `kind IN (...)` (allow-list)").toBe(true);
  expect(/kind NOT IN \(/.test(AUTODRAIN),
    "auto-drain must NOT use `kind NOT IN (...)` — a deny-list silently re-opens the outage when a new per-sandbox error kind is added").toBe(false);
});

test('per-sandbox WORKLOAD error kinds are never counted toward auto-drain', () => {
  // These are per-sandbox outcomes — a tenant's broken image must not drain a
  // host shared by other tenants. None may appear in the allow-list.
  for (const k of ['failed_start', 'cmd_failed', 'ch_died', 'invm_unreachable', 'warm_pool_fail', 'restore_failed_terminal', 'vm_disk_pressure']) {
    expect(AUTODRAIN.includes(`'${k}'`),
      `'${k}' is a per-sandbox kind and must NOT be in the auto-drain allow-list`).toBe(false);
  }
});

test('genuine host-health kinds remain drain-worthy', () => {
  // At least the heartbeat-loss and proxy-reachability signals must still count.
  for (const k of ['host_lost', 'proxy_unreachable']) {
    expect(AUTODRAIN.includes(`'${k}'`),
      `'${k}' is a host-level health signal and must stay in the auto-drain allow-list`).toBe(true);
  }
});
