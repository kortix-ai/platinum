import { test, expect } from 'bun:test';
import {
  CANONICAL_LABELS, HOSTED_PRICE_PER_MIN, PRICE_PER_MIN, catalogEntry, freeDiskGb, parseLabel, sizeFor, unavailable,
} from './labels';

const roomy = { maxCpu: 64, maxRamMb: 262144, maxDiskGb: 1000 };

test('parses the canonical prefix and the legacy one to the same machine', () => {
  const a = parseLabel('platinum-4vcpu-ubuntu-2204')!;
  const b = parseLabel('vulcan-4vcpu-ubuntu-2204')!;
  expect(a).toMatchObject({ vcpu: 4, image: '2204', os: 'Ubuntu 22.04', arch: 'x64', size: { vcpu: 4, ramMb: 16384, diskGb: 45 } });
  expect({ ...b, label: a.label }).toEqual(a);
  expect(parseLabel('platinum-2vcpu-ubuntu-2404-arm')).toMatchObject({ vcpu: 2, image: '2404-arm', arch: 'arm64' });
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
  expect(PRICE_PER_MIN).toEqual({ 2: 0.0016, 4: 0.0032, 8: 0.0064, 16: 0.0128, 32: 0.0256 });
  for (const v of [2, 4, 8, 16, 32] as const) expect(PRICE_PER_MIN[v]).toBeLessThan(HOSTED_PRICE_PER_MIN[v]);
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

  expect(catalogEntry(parseLabel('platinum-4vcpu-ubuntu-2404')!, roomy)).toEqual({
    label: 'platinum-4vcpu-ubuntu-2404', vcpu: 4, memory_gb: 16, disk_gb: 28, os: 'Ubuntu 24.04', arch: 'x64',
    price_per_minute_usd: 0.0032, hosted_price_per_minute_usd: 0.012, available: true, unavailable_reason: null,
  });
});
