import { test, expect } from 'bun:test';
import {
  CANONICAL_LABELS, HOSTED_PRICE_PER_MIN, VCPUS, catalogEntry, freeDiskGb, minuteMicros, parseLabel, pricePerMinute, sizeFor, unavailable,
} from './labels';
import { buildRows, livePrices } from '../billingFinalize';

// The pricing.* config exactly as every settlement reads it.
const prices = livePrices();

const roomy = { maxCpu: 64, maxRamMb: 262144, maxDiskGb: 1000 };

test('parses the canonical prefix and the legacy one to the same machine', () => {
  const a = parseLabel('platinum-4vcpu-ubuntu-2204')!;
  const b = parseLabel('vulcan-4vcpu-ubuntu-2204')!;
  expect(a).toMatchObject({ vcpu: 4, image: '2204', os: 'Ubuntu 22.04', arch: 'x64', size: { vcpu: 4, ramMb: 16384, diskGb: 45 } });
  expect({ ...b, label: a.label }).toEqual(a);
  expect(parseLabel('platinum-2vcpu-ubuntu-2404-arm')).toMatchObject({ vcpu: 2, image: '2404-arm', arch: 'arm64' });
  expect(a.priority).toBe(false);
});

test('-priority is the same machine from a pool of its own', () => {
  const plain = parseLabel('platinum-4vcpu-ubuntu-2404')!;
  const pri = parseLabel('platinum-4vcpu-ubuntu-2404-priority')!;
  expect(pri).toEqual({ ...plain, label: 'platinum-4vcpu-ubuntu-2404-priority', priority: true });
  expect(parseLabel('platinum-2vcpu-ubuntu-2204-arm-priority')).toMatchObject({ image: '2204-arm', priority: true });
  for (const l of ['platinum-4vcpu-ubuntu-2404-priority-arm', 'platinum-4vcpu-ubuntu-2404-prio', 'platinum-4vcpu-ubuntu-2404--priority']) {
    expect(parseLabel(l)).toBeNull();
  }
});

test('anything else is not ours', () => {
  for (const l of ['ubuntu-latest', 'platinum-3vcpu-ubuntu-2404', 'platinum-4vcpu-ubuntu-2004', 'other-4vcpu-ubuntu-2404',
    'platinum-4vcpu-ubuntu-2404-x', ' platinum-4vcpu-ubuntu-2404', 'platinum-64vcpu-ubuntu-2404']) {
    expect(parseLabel(l)).toBeNull();
  }
});

test('sizes and prices', () => {
  expect(freeDiskGb(2)).toBe(14);
  expect(freeDiskGb(32)).toBe(150);
  expect(sizeFor(2)).toEqual({ vcpu: 2, ramMb: 8192, diskGb: 30 });
  expect(sizeFor(32)).toEqual({ vcpu: 32, ramMb: 131072, diskGb: 173 });
  expect(Object.fromEntries(VCPUS.map((v) => [v, pricePerMinute(v, prices)])))
    .toEqual({ 2: 0.002556, 4: 0.005094, 8: 0.0101688, 16: 0.0203196, 32: 0.0405276 });
  for (const v of VCPUS) expect(pricePerMinute(v, prices)).toBeLessThan(HOSTED_PRICE_PER_MIN[v]);
});

test('every label\'s price is what billing charges a sandbox of its size for a minute', () => {
  // A minute of a running sandbox settled by the meter (billingFinalize.ts
  // buildRows, the same arithmetic as the sampler): cpu, memory and disk rows.
  for (const label of CANONICAL_LABELS) {
    const l = parseLabel(label)!;
    for (const p of [prices, { cpu: 13, ram: 5, storage: 100, requests: 0 }]) {
      const rows = buildRows({ sandboxId: 's', orgId: 'o', userId: null, cpu: l.size.vcpu, ramMb: l.size.ramMb, diskGb: l.size.diskGb },
        { computeSecs: 60, storageSecs: 60, prices: p });
      const billed = rows.reduce((a, r) => a + r.micros, 0);
      expect(rows.map((r) => r.sizeClass).sort()).toEqual(['cpu', 'ram_gib', 'storage']);
      expect(minuteMicros(l.size, p).total).toBeCloseTo(billed, 9);
      expect(catalogEntry(l, roomy, p).price_per_minute_usd).toBeCloseTo(billed / 1e6, 8);
    }
  }
});

test('the catalog: every label in the canonical spelling, x64 newest first, and why one cannot run', () => {
  expect(CANONICAL_LABELS).toHaveLength(20);
  expect(CANONICAL_LABELS[0]).toBe('platinum-2vcpu-ubuntu-2404');
  expect(CANONICAL_LABELS[5]).toBe('platinum-2vcpu-ubuntu-2204');
  expect(CANONICAL_LABELS.every((l) => l.startsWith('platinum-') && parseLabel(l))).toBe(true);

  expect(unavailable(parseLabel('platinum-8vcpu-ubuntu-2404')!, roomy)).toBeNull();
  expect(unavailable(parseLabel('platinum-2vcpu-ubuntu-2404-arm')!, roomy)).toContain('arm64');
  const small = { maxCpu: 8, maxRamMb: 16384, maxDiskGb: 100 };
  expect(unavailable(parseLabel('platinum-16vcpu-ubuntu-2404')!, small)).toContain('8 vCPU per-machine limit');
  expect(unavailable(parseLabel('platinum-8vcpu-ubuntu-2404')!, small)).toContain('16 GB per-machine limit');

  expect(catalogEntry(parseLabel('platinum-4vcpu-ubuntu-2404')!, roomy, prices)).toEqual({
    label: 'platinum-4vcpu-ubuntu-2404', vcpu: 4, memory_gb: 16, disk_gb: 28, os: 'Ubuntu 24.04', arch: 'x64',
    price_per_minute_usd: 0.005094, price_breakdown_per_minute_usd: { cpu: 0.00216, memory: 0.00288, disk: 0.000054 },
    billed_disk_gb: 45, hosted_price_per_minute_usd: 0.012, available: true, unavailable_reason: null,
  });
});
