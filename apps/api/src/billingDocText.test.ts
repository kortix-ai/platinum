// The words on a Platinum invoice. Pure functions, no mocks.
import { test, expect } from 'bun:test';
import { CREDIT_LINE_NAME, TOPUP_LINE, fmtUsd, orgCustomFields, purchaseLine } from './billingDocText';

test('every payment line names the same product', () => {
  expect(CREDIT_LINE_NAME).toBe('Platinum compute credits');
  expect(TOPUP_LINE).toBe('Platinum compute credits (auto top-up)');
  expect(purchaseLine({ custom: true })).toBe('Platinum compute credits (custom amount)');
  expect(purchaseLine({ packId: 'starter', creditUsd: 10 })).toBe('Platinum compute credits (starter pack, $10 credit)');
});

test('amounts print like a price: no stray decimals, thousands grouped', () => {
  expect(fmtUsd(55)).toBe('$55');
  expect(fmtUsd(54.5)).toBe('$54.50');
  expect(fmtUsd(1113.55)).toBe('$1,113.55');
});

test('the organization field stays inside Stripe\'s custom-field limits', () => {
  const [f] = orgCustomFields('x'.repeat(500));
  expect(f.name.length).toBeLessThanOrEqual(40);
  expect(f.value.length).toBe(140);
  expect(orgCustomFields('org_1')).toEqual([{ name: 'Organization ID', value: 'org_1' }]);
});
