// The cost math of a browser's usage estimate (usage.ts usageEstimate): billed compute, disk and
// requests as getSandboxUsage reports them, plus bytes at the per-GiB prices with the egress
// meter's own rounding (meterCharge.ts chargeMicros). Pure: no database.
import { expect, test } from 'bun:test';
import { usageEstimate } from './usage';
import { BROWSER_SANDBOX } from './image';

const GIB = 1024 ** 3;
// The registry defaults (config.ts): pricing.egress_gib_micros, pricing.residential_proxy_gib_micros.
const PRICES = { egress: 40_000, residential: 8_000_000 };
// pricing.cpu_second_micros and pricing.ram_gib_second_micros.
const CPU_PRICE = 9;
const RAM_PRICE = 3;

/** What getSandboxUsage reports for `seconds` of a browser sandbox running at the default prices. */
function billedFor(seconds: number, extra: { storage?: number; requests?: number; residential?: number } = {}) {
  const cpuSeconds = seconds * BROWSER_SANDBOX.cpu;
  const ramGibSeconds = seconds * (BROWSER_SANDBOX.ram_mb / 1024);
  return {
    since: '2026-12-02T10:00:00.000Z',
    cpu_seconds: cpuSeconds,
    cost_breakdown_usd: {
      cpu: (cpuSeconds * CPU_PRICE) / 1e6, ram: (ramGibSeconds * RAM_PRICE) / 1e6,
      storage: extra.storage ?? 0, requests: extra.requests ?? 0, residential: extra.residential ?? 0,
    },
  };
}

test('one hour of a 2 vCPU / 2 GiB browser costs $0.0864 of compute, and its running time is billed seconds over vCPUs', () => {
  const u = usageEstimate(billedFor(3600), BROWSER_SANDBOX.cpu, { egress: 0, residential: 0 }, PRICES);
  // 7200 vCPU-s x 9 µ$ + 7200 GiB-s x 3 µ$ = 64,800 + 21,600 µ$.
  expect(u.running_seconds).toBe(3600);
  expect(u.breakdown_usd.compute).toBe(0.0864);
  expect(u.estimated_cost_usd).toBe(0.0864);
  expect(u.estimate).toBe(true);
});

test('bytes are priced per GiB: 1 GiB of egress is $0.04 and 512 MiB through the residential proxy $4', () => {
  const u = usageEstimate(billedFor(0), BROWSER_SANDBOX.cpu, { egress: GIB, residential: GIB / 2 }, PRICES);
  expect(u.egress_bytes).toBe(GIB);
  expect(u.residential_bytes).toBe(GIB / 2);
  expect(u.breakdown_usd.egress).toBe(0.04);
  expect(u.breakdown_usd.residential).toBe(4);
  expect(u.estimated_cost_usd).toBe(4.04);
});

test('the total is every part: compute, disk, requests, egress and residential bytes', () => {
  const u = usageEstimate(billedFor(1800, { storage: 0.0012, requests: 0.0005 }), BROWSER_SANDBOX.cpu,
    { egress: 3 * GIB, residential: GIB / 4 }, PRICES);
  // compute 0.0432 + storage 0.0012 + requests 0.0005 + egress 0.12 + residential 2.
  expect(u.breakdown_usd).toEqual({ compute: 0.0432, storage: 0.0012, requests: 0.0005, egress: 0.12, residential: 2 });
  expect(u.estimated_cost_usd).toBe(2.1649);
});

test('bytes round like the meter: a few bytes cost nothing, and the result is whole micro-dollars', () => {
  // 1000 bytes x 40,000 µ$ / 2^30 = 0.037 µ$, which the meter rounds to 0.
  expect(usageEstimate(billedFor(0), 2, { egress: 1000, residential: 0 }, PRICES).breakdown_usd.egress).toBe(0);
  // 100 MB: 100e6 x 40,000 / 2^30 = 3725.29 µ$, rounded to 3725.
  expect(usageEstimate(billedFor(0), 2, { egress: 100_000_000, residential: 0 }, PRICES).breakdown_usd.egress).toBe(0.003725);
});

test('a price of 0 charges nothing, and a sandbox with no vCPU count reports no running time', () => {
  const u = usageEstimate(billedFor(60), 0, { egress: GIB, residential: GIB }, { egress: 0, residential: 0 });
  expect(u.running_seconds).toBe(0);
  expect(u.breakdown_usd.egress).toBe(0);
  expect(u.breakdown_usd.residential).toBe(0);
});

test('the proxy is counted once: from the bytes, never again from the settled residential charge getSandboxUsage reports', () => {
  // getSandboxUsage carries the settled sandbox.residential_proxy charge (billing.ts) for the per-sandbox
  // views; the estimate prices every metered byte itself, settled or not, so it must not add both.
  const bytes = 30_114_701; // browser B on Dev 2026-12-05: 224,372 µ$ settled
  const u = usageEstimate(billedFor(483, { residential: 0.224372 }), BROWSER_SANDBOX.cpu, { egress: 0, residential: bytes }, PRICES);
  expect(u.breakdown_usd.residential).toBe(0.224372);
  expect(u.estimated_cost_usd).toBe(+(0.011592 + 0.224372).toFixed(6));
});
