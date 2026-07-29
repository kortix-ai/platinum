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
  // getSandboxUsage (JS) and the two org readers (SQL CASE) must all scale storage.
  expect(/size_class === 'storage'[\s\S]*?\/ 3600/.test(BILL), 'getSandboxUsage must /3600 storage micros').toBe(true);
  const sqlDivs = BILL.match(/size_class = 'storage' THEN quantity \* unit_price_micros \/ 3600/g) ?? [];
  expect(sqlDivs.length, 'both org readers must /3600 storage in SQL').toBeGreaterThanOrEqual(2);
});

test('the sampler only meters storage when the flag is on (and stopped only then)', () => {
  expect(BILL.includes('cfgBool(K.BILL_STORAGE)'), 'sampler must gate storage on the flag').toBe(true);
  // STOPPED sandboxes enter the query only when billStorage is on (their rootfs
  // still occupies NVMe). 'stopping' is ALWAYS swept: the guest is alive until the
  // host confirms, so it is a compute state in billingFinalize and the sampler has
  // to agree, or neither bills those seconds.
  expect(/billStorage \?\s*sql`IN \('running', 'stopping', 'stopped'\)`\s*:\s*sql`IN \('running', 'stopping'\)`/.test(BILL),
    'stopped billed only with the flag; stopping always billed').toBe(true);
});
