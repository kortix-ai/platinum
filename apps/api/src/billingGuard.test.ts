// billingGuard — now an ADVISORY boot log, not a refusal. The enforcement
// wiring the old guard waited for exists (billingGate.ts spend gates, trial
// grant, negative-balance reaper), so flipping flags.billing_enforced must NOT
// prevent boot in any configuration. These tests pin exactly that: the guard
// never throws, flag on or off, and needs no override env var.

import { test, expect, afterEach } from 'bun:test';
import { guardBillingEnforcement, ledgerDedupReady, setLedgerGuardProbeSource } from './billingGuard';
import { LEDGER_GUARDS } from './billingLedgerGuards';

const off = () => false;
const on  = () => true;

afterEach(() => setLedgerGuardProbeSource(null));

test('flag off → guard no-ops', () => {
  expect(() => guardBillingEnforcement(off)).not.toThrow();
});

test('flag on → guard logs but never throws (enforcement wiring exists)', () => {
  expect(() => guardBillingEnforcement(on)).not.toThrow();
});

test('flag on needs no override env var (the old escape hatch is obsolete)', () => {
  delete process.env.PT_BILLING_ENFORCEMENT_OVERRIDE;
  expect(() => guardBillingEnforcement(on)).not.toThrow();
});

test('a missing checkout lookup index is visible but never makes the dedup gate refuse money', async () => {
  // This is the actual gate consumed by webhook/settlement callers, not just
  // the lower-level report: all uniqueness guards are healthy while the
  // deliberately non-unique compatibility lookup is absent.
  const rows = LEDGER_GUARDS
    .filter((g) => g.index !== 'credit_ledger_purchase_checkout_session_idx')
    .map((g) => ({ tbl: g.table, idx: g.index, is_unique: true, is_ready: true, is_live: true, is_valid: true }));
  setLedgerGuardProbeSource({ execute: async () => rows });
  expect(await ledgerDedupReady()).toBe(true);
});
