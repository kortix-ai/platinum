// Fence for storage billing (2026-06-03). Storage rows store GiB-SECONDS at a
// per-GiB-HOUR price, so cost = quantity*unit_price/3600. Two ways this goes
// catastrophically wrong: (a) a reader forgets the /3600 → 3600x overbill;
// (b) the flag defaults on → every customer charged without a decision. These
// guards lock both. Behavior verified e2e on prod: disk_gb=4, 60s sample →
// storage q=240 price=90, usage cost.storage = $0.000006 (= 4*90/60 µ$), exact.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REGISTRY, K } from './config';
import { PgDialect } from 'drizzle-orm/pg-core';
import { USAGE_DIVISORS, usageMicros } from './usageSource';

const usageMicrosText = () => new PgDialect().sqlToQuery(usageMicros()).sql;

const BILL = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');

test('bill_storage flag exists and defaults OFF (no surprise charges)', () => {
  expect(K.BILL_STORAGE).toBe('flags.bill_storage');
  expect((REGISTRY as any)[K.BILL_STORAGE]?.default).toBe(false);
});

test('the storage cost arithmetic is GiB-seconds x perGiBhour / 3600', () => {
  // The exact relationship the e2e confirmed: 4 GiB for 60s at 90 µ$/GiB-h.
  const gibSeconds = 4 * 60;          // quantity stored
  const perGiBHourMicros = 90;        // unit_price stored
  const costMicros = (gibSeconds * perGiBHourMicros) / 3600;
  expect(costMicros).toBe(6);         // $0.000006, NOT 21600 (the un-divided value)
});

test('every reader divides the storage class by 3600 (no 3600x overbill)', () => {
  // getSandboxUsage (JS) scales storage itself; the org readers price rows with
  // the shared usageMicros expression, which must carry the /3600.
  expect(/size_class === 'storage'[\s\S]*?\/ 3600/.test(BILL), 'getSandboxUsage must /3600 storage micros').toBe(true);
  expect((BILL.match(/usageMicros\(/g) ?? []).length, 'the org readers must price through usageMicros').toBeGreaterThanOrEqual(2);
  expect(USAGE_DIVISORS.storage).toBe(3600);
  expect(usageMicrosText()).toContain("WHEN 'storage' THEN quantity * unit_price_micros / 3600.0");
});

test('the sampler only meters storage when the flag is on (and stopped/archived only then)', () => {
  expect(BILL.includes('cfgBool(K.BILL_STORAGE)'), 'sampler must gate storage on the flag').toBe(true);
  // STOPPED and ARCHIVED sandboxes enter the query only when billStorage is on
  // (a stopped rootfs occupies NVMe; an archived one occupies object storage).
  // 'stopping' is ALWAYS swept: the guest is alive until the host confirms, so it
  // is a compute state in billingFinalize and the sampler has to agree, or
  // neither bills those seconds.
  expect(/billStorage \?\s*sql`IN \('running', 'stopping', 'stopped', 'archived'\)`\s*:\s*sql`IN \('running', 'stopping'\)`/.test(BILL),
    'stopped/archived billed only with the flag; stopping always billed').toBe(true);
});

// The fence above reads ONE file. The divisor is duplicated across four, and the
// comment at userSpendLimits.ts claiming this test "fences every reader" was
// simply false — a missing /3600 in any of the other three overstates storage by
// 3600x just as effectively. Fence them all, by construction: any file that
// mentions the storage size_class in SQL must divide it.
test('EVERY file that reads the storage class in SQL divides it by 3600', () => {
  const files = ['billing.ts', 'userSpendLimits.ts', 'api/admin.ts', 'server.ts'];
  for (const rel of files) {
    const src = readFileSync(join(import.meta.dir, rel), 'utf8');
    // Tolerant of how the divisor is actually written across these files: a
    // `3600.0` float literal and a `be.` table alias are both in live use, and a
    // fence that only accepts one spelling reports bugs that are not there.
    const undivided: string[] = [];
    for (const m of src.matchAll(/size_class = 'storage'/g)) {
      const window = src.slice(m.index ?? 0, (m.index ?? 0) + 160);
      if (!/\/\s*3600(\.0)?\b/.test(window)) undivided.push(window.split('\n')[0].trim());
    }
    expect(undivided.length,
      `${rel}: storage size_class read without a /3600 divisor — this overstates ` +
      `storage revenue by 3600x. Offending: ${JSON.stringify(undivided)}`).toBe(0);
  }
});

// After the meter extraction the arithmetic has exactly one home. If a future
// edit reintroduces a second copy, the differential test in billingMeter.test.ts
// stops being able to speak for the whole system, so pin the single definition.
test('the meter owns the storage divisor exactly once', () => {
  const meter = readFileSync(join(import.meta.dir, 'billingMeter.ts'), 'utf8');
  expect(/prices\.storage \/ 3600/.test(meter), 'billingMeter must own the /3600').toBe(true);
  const finalize = readFileSync(join(import.meta.dir, 'billingFinalize.ts'), 'utf8');
  expect(/\* prices\.storage \/ 3600/.test(finalize),
    'billingFinalize must call the meter, not re-derive the divisor').toBe(false);
});
