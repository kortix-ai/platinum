// The payment comparator, exhaustively. It is pure so every ordering and every
// contradiction can be driven without a network or a database — which is the
// point, since the provider side of a reconciliation is exactly where a fake is
// more honest than a live call.
import { test, expect } from 'bun:test';
import { reconcilePayments, type ProviderTxn, type LedgerCashRow } from './billingReconcile';

const row = (id: string, ref: string | null, cents: number, type = 'purchase'): LedgerCashRow =>
  ({ id, ref, cents, type, orgId: 'org_a' });
const txn = (ref: string, cents: number, kind: ProviderTxn['kind'] = 'charge'): ProviderTxn => ({ ref, cents, kind });

test('a matched charge is not a finding', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 5000)]);
  expect(r.findings).toEqual([]);
  expect(r.matched).toBe(1);
});

// The one that costs a customer their money: they paid and received nothing.
test('money the provider took with no ledger row is ungranted', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], []);
  expect(r.findings).toEqual([
    { ref: 'pi_1', providerCents: 5000, ledgerCents: null, kind: 'ungranted', ledgerIds: [] },
  ]);
  expect(r.matched).toBe(0);
});

test('a ledger row with no provider transaction is unbacked', () => {
  const r = reconcilePayments([], [row('cl_1', 'pi_ghost', 5000)]);
  expect(r.findings.map((f) => [f.kind, f.ref, f.ledgerCents]))
    .toEqual([['unbacked', 'pi_ghost', 5000]]);
});

test('two ledger rows claiming one provider object is a duplicate, not an amount mismatch', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 5000), row('cl_2', 'pi_1', 5000)]);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0].kind).toBe('duplicated');
  expect(r.findings[0].ledgerIds).toEqual(['cl_1', 'cl_2']);
  // The sum is reported so an operator can see how much was double-granted.
  expect(r.findings[0].ledgerCents).toBe(10_000);
});

test('the same object at a different amount is an amount finding', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 4900)]);
  expect(r.findings[0]).toMatchObject({ kind: 'amount', providerCents: 5000, ledgerCents: 4900 });
});

// Refunds and disputes are negative cash and must reconcile in the same pass, or
// a clawback that never landed looks like a healthy account.
test('a refund reconciles by sign, not by magnitude', () => {
  const ok = reconcilePayments([txn('re_1', -5000, 'refund')], [row('cl_1', 're_1', -5000, 'refund')]);
  expect(ok.findings).toEqual([]);
  // The clawback the provider made and we did not.
  const bad = reconcilePayments([txn('re_1', -5000, 'refund')], []);
  expect(bad.findings[0].kind).toBe('ungranted');
  // A clawback we applied twice.
  const twice = reconcilePayments([txn('re_1', -5000, 'refund')],
    [row('cl_1', 're_1', -5000, 'refund'), row('cl_2', 're_1', -5000, 'refund')]);
  expect(twice.findings[0].kind).toBe('duplicated');
  expect(twice.findings[0].ledgerCents).toBe(-10_000);
});

// A backfill could not attribute historical grants. Calling every one of them a
// finding would make the check useless on day one, so they are counted instead —
// the blind spot is stated rather than hidden.
test('rows with no external reference are counted, never reported as findings', () => {
  const r = reconcilePayments([txn('pi_1', 5000)],
    [row('cl_1', 'pi_1', 5000), row('cl_old', null, 9900), row('cl_old2', null, 100)]);
  expect(r.findings).toEqual([]);
  expect(r.unattributableLedgerRows).toBe(2);
});

test('ordering does not change the verdict', () => {
  const provider = [txn('pi_1', 5000), txn('re_1', -1000, 'refund'), txn('pi_2', 250)];
  const ledger = [row('cl_3', 'pi_2', 250), row('cl_1', 'pi_1', 5000)];
  const a = reconcilePayments(provider, ledger);
  const b = reconcilePayments([...provider].reverse(), [...ledger].reverse());
  expect(a.matched).toBe(b.matched);
  expect(a.findings.map((f) => `${f.kind}:${f.ref}`).sort())
    .toEqual(b.findings.map((f) => `${f.kind}:${f.ref}`).sort());
  expect(a.findings.map((f) => `${f.kind}:${f.ref}`)).toEqual(['ungranted:re_1']);
});

test('zero-amount rows still reconcile', () => {
  expect(reconcilePayments([txn('pi_0', 0)], [row('cl_1', 'pi_0', 0)]).findings).toEqual([]);
  expect(reconcilePayments([txn('pi_0', 0)], [row('cl_1', 'pi_0', 1)]).findings[0].kind).toBe('amount');
});

test('an empty comparison is clean, not a failure', () => {
  expect(reconcilePayments([], [])).toEqual({ findings: [], matched: 0, unattributableLedgerRows: 0 });
});

// ── the provider reader, against a deterministic fake ──────────────────────
// A fake rather than Stripe test mode for these: every one of these shapes is a
// real Stripe response and none of them can be produced on demand from a live
// account. The signature boundary is tested where it belongs, in the webhook.
import { fetchProviderCashTxns, type StripeCashLister } from './billingReconcile';

const fake = (charges: any[], refunds: any[] = [], more = false): StripeCashLister => ({
  charges: { list: async () => ({ data: charges, has_more: more }) },
  refunds: { list: async () => ({ data: refunds, has_more: false }) },
});

test('a charge is keyed by its payment intent, which is what the ledger stores', async () => {
  const r = await fetchProviderCashTxns(
    fake([{ paid: true, status: 'succeeded', id: 'ch_1', payment_intent: 'pi_1', amount: 5000, amount_captured: 5000 }]),
    0);
  expect(r.txns).toEqual([{ ref: 'pi_1', cents: 5000, kind: 'charge' }]);
});

test('an expanded payment_intent object is unwrapped, not stringified', async () => {
  const r = await fetchProviderCashTxns(
    fake([{ paid: true, status: 'succeeded', payment_intent: { id: 'pi_2' }, amount_captured: 100 }]), 0);
  expect(r.txns[0].ref).toBe('pi_2');
});

test('a partial capture reconciles against what was actually captured', async () => {
  const r = await fetchProviderCashTxns(
    fake([{ paid: true, status: 'succeeded', payment_intent: 'pi_3', amount: 5000, amount_captured: 2000 }]), 0);
  expect(r.txns[0].cents).toBe(2000);
});

test('charges that moved no money are not transactions', async () => {
  const r = await fetchProviderCashTxns(fake([
    { paid: false, status: 'failed', payment_intent: 'pi_f', amount: 5000 },
    { paid: true, status: 'pending', payment_intent: 'pi_p', amount: 5000 },
  ]), 0);
  expect(r.txns).toEqual([]);
});

// Inventing a key the ledger cannot match would manufacture findings, which is
// worse than missing one. The gap is counted instead.
test('a charge with no payment intent is skipped and counted, never keyed by its charge id', async () => {
  const r = await fetchProviderCashTxns(
    fake([{ paid: true, status: 'succeeded', id: 'ch_orphan', amount_captured: 900 }]), 0);
  expect(r.txns).toEqual([]);
  expect(r.skippedUnkeyed).toBe(1);
});

test('refunds arrive negative and keyed by the refund id', async () => {
  const r = await fetchProviderCashTxns(fake([], [
    { id: 're_1', status: 'succeeded', amount: 1500 },
    { id: 're_2', status: 'pending', amount: 900 },
  ]), 0);
  expect(r.txns).toEqual([{ ref: 're_1', cents: -1500, kind: 'refund' }]);
});

test('a truncated provider page is reported rather than silently short', async () => {
  const r = await fetchProviderCashTxns(fake([], [], true), 0);
  expect(r.truncated).toBe(true);
});
