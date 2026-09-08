// The payment comparator, exhaustively. It is pure so every ordering and every
// contradiction can be driven without a network or a database — which is the
// point, since the provider side of a reconciliation is exactly where a fake is
// more honest than a live call.
import { test, expect } from 'bun:test';
import { reconcilePayments, COMPARED_KINDS,
         type ProviderTxn, type LedgerCashRow, type ProviderCoverage } from './billingReconcile';

const row = (id: string, ref: string | null, cents: number, type = 'purchase'): LedgerCashRow =>
  ({ id, ref, cents, type, orgId: 'org_a' });
const txn = (ref: string, cents: number, kind: ProviderTxn['kind'] = 'charge'): ProviderTxn => ({ ref, cents, kind });

// Both sides read to the end. Every classification below is only licensed by
// this: an absence is evidence of a discrepancy ONLY when the other side was
// exhausted, which is why the comparator takes coverage as an argument instead
// of assuming it.
const COMPLETE: ProviderCoverage = { kinds: COMPARED_KINDS, providerComplete: true, ledgerComplete: true };
const partial = (p: Partial<ProviderCoverage>): ProviderCoverage => ({ ...COMPLETE, ...p });

test('a matched charge is not a finding', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 5000)], COMPLETE);
  expect(r.findings).toEqual([]);
  expect(r.matched).toBe(1);
});

// The one that costs a customer their money: they paid and received nothing.
test('money the provider took with no ledger row is ungranted', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [], COMPLETE);
  expect(r.findings).toEqual([
    { ref: 'pi_1', providerCents: 5000, ledgerCents: null, kind: 'ungranted', ledgerIds: [] },
  ]);
  expect(r.matched).toBe(0);
});

test('a ledger row with no provider transaction is unbacked', () => {
  const r = reconcilePayments([], [row('cl_1', 'pi_ghost', 5000)], COMPLETE);
  expect(r.findings.map((f) => [f.kind, f.ref, f.ledgerCents]))
    .toEqual([['unbacked', 'pi_ghost', 5000]]);
});

test('two ledger rows claiming one provider object is a duplicate, not an amount mismatch', () => {
  const r = reconcilePayments([txn('pi_1', 5000)],
    [row('cl_1', 'pi_1', 5000), row('cl_2', 'pi_1', 5000)], COMPLETE);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0].kind).toBe('duplicated');
  expect(r.findings[0].ledgerIds).toEqual(['cl_1', 'cl_2']);
  // The sum is reported so an operator can see how much was double-granted.
  expect(r.findings[0].ledgerCents).toBe(10_000);
});

test('the same object at a different amount is an amount finding', () => {
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 4900)], COMPLETE);
  expect(r.findings[0]).toMatchObject({ kind: 'amount', providerCents: 5000, ledgerCents: 4900 });
});

// Refunds and disputes are negative cash and must reconcile in the same pass, or
// a clawback that never landed looks like a healthy account.
test('a refund reconciles by sign, not by magnitude', () => {
  const ok = reconcilePayments([txn('re_1', -5000, 'refund')], [row('cl_1', 're_1', -5000, 'refund')], COMPLETE);
  expect(ok.findings).toEqual([]);
  // The clawback the provider made and we did not.
  const bad = reconcilePayments([txn('re_1', -5000, 'refund')], [], COMPLETE);
  expect(bad.findings[0].kind).toBe('ungranted');
  // A clawback we applied twice.
  const twice = reconcilePayments([txn('re_1', -5000, 'refund')],
    [row('cl_1', 're_1', -5000, 'refund'), row('cl_2', 're_1', -5000, 'refund')], COMPLETE);
  expect(twice.findings[0].kind).toBe('duplicated');
  expect(twice.findings[0].ledgerCents).toBe(-10_000);
});

// A topup and a purchase are the same provider object — one PaymentIntent — so
// a topup row must reconcile against a charge, not fall out as uncovered.
test('a topup is compared as a charge', () => {
  const r = reconcilePayments([txn('pi_t', 2500)], [row('cl_1', 'pi_t', 2500, 'topup')], COMPLETE);
  expect(r.findings).toEqual([]);
  expect(r.matched).toBe(1);
  expect(r.notCoveredLedgerRows).toBe(0);
});

// A backfill could not attribute historical grants. Calling every one of them a
// finding would make the check useless on day one, so they are counted instead —
// the blind spot is stated rather than hidden.
test('rows with no external reference are counted, never reported as findings', () => {
  const r = reconcilePayments([txn('pi_1', 5000)],
    [row('cl_1', 'pi_1', 5000), row('cl_old', null, 9900), row('cl_old2', null, 100)], COMPLETE);
  expect(r.findings).toEqual([]);
  expect(r.unattributableLedgerRows).toBe(2);
});

test('ordering does not change the verdict', () => {
  const provider = [txn('pi_1', 5000), txn('re_1', -1000, 'refund'), txn('pi_2', 250)];
  const ledger = [row('cl_3', 'pi_2', 250), row('cl_1', 'pi_1', 5000)];
  const a = reconcilePayments(provider, ledger, COMPLETE);
  const b = reconcilePayments([...provider].reverse(), [...ledger].reverse(), COMPLETE);
  expect(a.matched).toBe(b.matched);
  expect(a.findings.map((f) => `${f.kind}:${f.ref}`).sort())
    .toEqual(b.findings.map((f) => `${f.kind}:${f.ref}`).sort());
  expect(a.findings.map((f) => `${f.kind}:${f.ref}`)).toEqual(['ungranted:re_1']);
});

test('zero-amount rows still reconcile', () => {
  expect(reconcilePayments([txn('pi_0', 0)], [row('cl_1', 'pi_0', 0)], COMPLETE).findings).toEqual([]);
  expect(reconcilePayments([txn('pi_0', 0)], [row('cl_1', 'pi_0', 1)], COMPLETE).findings[0].kind).toBe('amount');
});

test('an empty comparison is clean, not a failure', () => {
  expect(reconcilePayments([], [], COMPLETE)).toEqual({
    findings: [], matched: 0, unattributableLedgerRows: 0,
    notCoveredLedgerRows: 0, notCoveredProviderTxns: 0,
  });
});

// ── coverage: what an absence is allowed to prove ──────────────────────────
//
// Both inputs are samples. The comparator used to treat "not in the other list"
// as proof of a discrepancy regardless, which meant the size of the page cap
// decided how much stolen money it reported. These are the three ways that lied.

// 101 real purchases against a provider listing that stopped at 100: the 101st
// was reported `unbacked` — money we granted that nobody paid for — purely
// because the page ended.
test('a ledger row unmatched against a TRUNCATED provider sample is unknown, not unbacked', () => {
  const provider = Array.from({ length: 100 }, (_, i) => txn(`pi_${i}`, 100));
  const ledger = Array.from({ length: 101 }, (_, i) => row(`cl_${i}`, `pi_${i}`, 100));

  const short = reconcilePayments(provider, ledger, partial({ providerComplete: false }));
  expect(short.matched).toBe(100);
  expect(short.findings).toHaveLength(1);
  expect(short.findings[0]).toMatchObject({ ref: 'pi_100', kind: 'unknown', ledgerCents: 100, providerCents: null });
  expect(short.findings[0].why).toContain('provider');
  // The verdict it must NOT reach.
  expect(short.findings.some((f) => f.kind === 'unbacked')).toBe(false);

  // Same rows, listing finished: now the absence means something.
  const full = reconcilePayments(provider, ledger, COMPLETE);
  expect(full.findings).toHaveLength(1);
  expect(full.findings[0]).toMatchObject({ ref: 'pi_100', kind: 'unbacked' });
  expect(full.findings[0].why).toBeUndefined();
});

// The dangerous direction. `ungranted` reads as "they paid and got nothing",
// which is the finding an operator drops everything for — and a ledger read that
// hit its LIMIT produced it for every correctly-granted payment past the cap.
test('a provider transaction unmatched against a TRUNCATED ledger sample is unknown, not ungranted', () => {
  const provider = [txn('pi_1', 5000), txn('pi_beyond_the_limit', 7500)];
  const ledger = [row('cl_1', 'pi_1', 5000)];

  const short = reconcilePayments(provider, ledger, partial({ ledgerComplete: false }));
  expect(short.matched).toBe(1);
  expect(short.findings).toHaveLength(1);
  expect(short.findings[0]).toMatchObject({
    ref: 'pi_beyond_the_limit', kind: 'unknown', providerCents: 7500, ledgerCents: null,
  });
  expect(short.findings[0].why).toContain('ledger');
  expect(short.findings.some((f) => f.kind === 'ungranted')).toBe(false);

  const full = reconcilePayments(provider, ledger, COMPLETE);
  expect(full.findings).toHaveLength(1);
  expect(full.findings[0]).toMatchObject({ ref: 'pi_beyond_the_limit', kind: 'ungranted' });
});

// Nothing lists disputes, and a dispute could not be compared even if something
// did: refunds.ts writes the withdrawal AND the reinstatement under one `dp_`
// external_ref, so the pair is two rows for one reference by design. Compared,
// a healthy chargeback reads as `duplicated`; uncompared and unlisted, it read
// as `unbacked`. Neither is a real finding.
test('dispute rows are counted as not covered, never compared', () => {
  const disputes = [
    row('cl_w', 'dp_1', -5000, 'dispute'),   // funds withdrawn
    row('cl_r', 'dp_1', 5000, 'dispute'),    // funds reinstated, same ref, nets to zero
  ];
  const r = reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 5000), ...disputes], COMPLETE);

  expect(r.findings).toEqual([]);
  expect(r.notCoveredLedgerRows).toBe(2);
  expect(r.matched).toBe(1);
  // Named explicitly because these are the two lies the old comparator told
  // about every dispute in the window.
  expect(r.findings.some((f) => f.kind === 'duplicated')).toBe(false);
  expect(r.findings.some((f) => f.kind === 'unbacked')).toBe(false);
  // Not compared is not the same blind spot as not attributable.
  expect(r.unattributableLedgerRows).toBe(0);
  // And a dispute row is out of scope whether or not it carries a reference.
  const noRef = reconcilePayments([], [row('cl_x', null, -100, 'dispute')], COMPLETE);
  expect(noRef.notCoveredLedgerRows).toBe(1);
  expect(noRef.unattributableLedgerRows).toBe(0);
});

test('a ledger type this module has never heard of is not covered, not accused', () => {
  const r = reconcilePayments([], [row('cl_1', 'xx_1', 900, 'some_future_cash_type')], COMPLETE);
  expect(r.findings).toEqual([]);
  expect(r.notCoveredLedgerRows).toBe(1);
});

test('a provider transaction of an uncovered kind is counted, not compared', () => {
  const r = reconcilePayments([txn('dp_1', -5000, 'dispute')], [], COMPLETE);
  expect(r.findings).toEqual([]);
  expect(r.notCoveredProviderTxns).toBe(1);
  expect(r.matched).toBe(0);
});

// Incompleteness downgrades only the verdicts that rest on an ABSENCE. A row
// present on both sides at two different amounts is wrong no matter how many
// pages went unread, and demoting it would trade one false alarm for a silence.
test('amount and duplicated still fire when a sample is incomplete', () => {
  const both = partial({ providerComplete: false, ledgerComplete: false });
  expect(reconcilePayments([txn('pi_1', 5000)], [row('cl_1', 'pi_1', 4900)], both).findings[0].kind)
    .toBe('amount');
  expect(reconcilePayments([txn('pi_1', 5000)],
    [row('cl_1', 'pi_1', 5000), row('cl_2', 'pi_1', 5000)], both).findings[0].kind).toBe('duplicated');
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
  expect(r.complete.charge).toBe(false);
  expect(r.complete.refund).toBe(true);
});

// ── pagination ─────────────────────────────────────────────────────────────
// One page of 100 could never cover a window the ledger read 500 rows of, so
// completeness was unreachable and the comparison ran permanently blind. It is
// reachable now, and still bounded: this runs behind an admin request.

/** A lister that pages by `starting_after` the way Stripe does. */
const pagedCharges = (pages: any[][], alwaysMore = false): StripeCashLister => ({
  charges: {
    list: async (p: any) => {
      const idx = p.starting_after
        ? pages.findIndex((pg) => pg[pg.length - 1]?.id === p.starting_after) + 1
        : 0;
      const data = pages[idx] ?? [];
      return { data, has_more: alwaysMore || idx < pages.length - 1 };
    },
  },
  refunds: { list: async () => ({ data: [], has_more: false }) },
});

const charge = (n: number) => ({ id: `ch_${n}`, paid: true, status: 'succeeded',
                                 payment_intent: `pi_${n}`, amount_captured: 100 });

test('pagination follows starting_after to the end and reports the walk complete', async () => {
  const r = await fetchProviderCashTxns(
    pagedCharges([[charge(1), charge(2)], [charge(3), charge(4)]]), 0, { pageSize: 2, maxPages: 10 });
  expect(r.txns.map((t) => t.ref)).toEqual(['pi_1', 'pi_2', 'pi_3', 'pi_4']);
  expect(r.complete.charge).toBe(true);
  expect(r.pagesRead.charge).toBe(2);
  expect(r.truncated).toBe(false);
});

test('a listing that never ends stops at maxPages and reports itself incomplete', async () => {
  const r = await fetchProviderCashTxns(
    pagedCharges([[charge(1)], [charge(2)], [charge(3)], [charge(4)], [charge(5)]], true),
    0, { pageSize: 1, maxPages: 3 });
  expect(r.pagesRead.charge).toBe(3);
  expect(r.txns).toHaveLength(3);
  // The whole point: it stopped, and it says so, so no verdict rests on it.
  expect(r.complete.charge).toBe(false);
  expect(r.truncated).toBe(true);
});

// has_more with nothing to cursor from cannot be advanced. Re-requesting the
// same page would spin against a live provider until the request timed out.
test('a page that claims more but hands back nothing to cursor from stops, incomplete', async () => {
  let calls = 0;
  const spinner: StripeCashLister = {
    charges: { list: async () => { calls++; return { data: [], has_more: true }; } },
    refunds: { list: async () => ({ data: [], has_more: false }) },
  };
  const r = await fetchProviderCashTxns(spinner, 0, { pageSize: 100, maxPages: 10 });
  expect(calls).toBe(1);
  expect(r.complete.charge).toBe(false);
});

test('the window filter is carried onto every page, not just the first', async () => {
  const seen: any[] = [];
  const lister: StripeCashLister = {
    charges: {
      list: async (p: any) => {
        seen.push(p);
        return { data: [charge(seen.length)], has_more: seen.length < 2 };
      },
    },
    refunds: { list: async () => ({ data: [], has_more: false }) },
  };
  await fetchProviderCashTxns(lister, 1_700_000_000_000, { pageSize: 1, maxPages: 5 });
  expect(seen).toHaveLength(2);
  expect(seen.every((p) => p.created.gte === 1_700_000_000)).toBe(true);
  // Cursored by the charge's OWN id, not by the payment_intent we key on.
  expect(seen[1].starting_after).toBe('ch_1');
});
