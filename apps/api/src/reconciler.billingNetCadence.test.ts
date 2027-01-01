import { expect, test, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { billingNetDue, BILLING_NET_EVERY_MS, __resetBillingNetForTest } from './reconciler';

beforeEach(() => __resetBillingNetForTest());

test('the billing nets are due on the first cycle, then once per interval', () => {
  const t0 = 1_000_000;
  expect(billingNetDue(t0)).toBe(true);
  expect(billingNetDue(t0 + 10_000)).toBe(false);
  expect(billingNetDue(t0 + BILLING_NET_EVERY_MS - 1)).toBe(false);
  expect(billingNetDue(t0 + BILLING_NET_EVERY_MS)).toBe(true);
  expect(billingNetDue(t0 + BILLING_NET_EVERY_MS + 10_000)).toBe(false);
});

// Prod 2026-10-28: each net read the whole open-watermark or deleted set and hit
// the 30 s statement_timeout every 10 s cycle. Pin that all three stay gated.
test('the close-outs and the watermark repair run only when the net is due', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  expect(src).toMatch(/const billingNet = billingNetDue\(\);\s+if \(billingNet\) \{\s+await closeDeletedWatermarks\(\);[\s\S]{0,120}await closeParkedSegments\(\);\s+\}/);
  expect(src).toMatch(/if \(billingNet\) try \{\s+const adopted = await db\.execute\(sql`\s+INSERT INTO sandbox_billing_watermark/);
});
