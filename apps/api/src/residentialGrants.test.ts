// Who may use the residential proxy, the pure half: the rule over the signals
// residentialProxyPaidFor reads. The reads themselves (real ledger rows, the
// grant re-check, the routes) are in residentialProxy.paid.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialGrants.test.ts
import { describe, expect, test } from 'bun:test';
import { residentialPayAllows, type ResidentialPaySignals } from './residentialGrants';
import { ResidentialProxyRequiresPayment } from './residentialProxy';

const unpaid: ResidentialPaySignals = { override: undefined, internal: false, postpaid: false, cashPaidCents: 0 };

describe('residentialPayAllows', () => {
  test('an org that never paid is refused, whatever its balance came from', () => {
    expect(residentialPayAllows(unpaid)).toBe(false);
  });

  test('any net real cash paid lets it in; a fully refunded payment does not', () => {
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 1 })).toBe(true);
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 1000 })).toBe(true);
    // Refunds and lost chargebacks carry negative cash, so the sum is net.
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 0 })).toBe(false);
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: -500 })).toBe(false);
  });

  test('internal and postpaid orgs pass without a payment', () => {
    expect(residentialPayAllows({ ...unpaid, internal: true })).toBe(true);
    expect(residentialPayAllows({ ...unpaid, postpaid: true })).toBe(true);
  });

  test('an operator override decides, both ways, ahead of everything else', () => {
    expect(residentialPayAllows({ ...unpaid, override: true })).toBe(true);
    expect(residentialPayAllows({ override: false, internal: true, postpaid: true, cashPaidCents: 10_000 })).toBe(false);
  });
});

test('the refusal has a stable code and tells the caller what to do', () => {
  const e = new ResidentialProxyRequiresPayment();
  expect(e.code).toBe('residential_proxy_requires_payment');
  expect(e.message).toMatch(/buy credits/i);
  expect(e.message).toMatch(/trial/);
});
