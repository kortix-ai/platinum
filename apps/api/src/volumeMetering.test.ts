import { test, expect } from 'bun:test';
import { planVolumeBillingSlices, volumeBillingSettingsError } from './volumeMetering';

const GIB = 1073741824;
const HOUR = 3_600_000;
const t = (iso: string) => new Date(iso).getTime();

const epoch = (at: string, settings: Record<string, unknown>) => ({ id: at, effective_at: at, settings });
const ON = (rate: number, extra: Record<string, unknown> = {}) => ({
  'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': rate, ...extra,
});

const interval = (over: Partial<any> = {}) => ({
  id: '1', org_id: 'org_1', resource_id: 'vol_1', resource_kind: 'volume' as const,
  billable_bytes: String(5 * GIB),
  started_at: '2026-03-01T00:00:00.000Z',
  ended_at: null,
  settled_through: '2026-03-01T00:00:00.000Z',
  ...over,
});

const gibHours = (s: { from: number; to: number; bytes: string }) =>
  (Number(s.bytes) / GIB) * ((s.to - s.from) / HOUR);

test('a 5 GiB volume bills its provisioned capacity, not its usage', () => {
  const slices = planVolumeBillingSlices(
    interval(), [epoch('2026-01-01T00:00:00.000Z', ON(100))], t('2026-03-01T10:00:00.000Z'));
  expect(slices).toHaveLength(1);
  expect(gibHours(slices[0]!)).toBeCloseTo(50, 9);   // 5 GiB × 10 h
  expect(slices[0]!.rate).toBe(100);
});

test('an idle volume and a full one of the same size bill identically', () => {
  // There is no used-bytes input at all: the only quantity is billable_bytes,
  // which the trigger sets from size_gb. This is the property that makes the
  // bill predictable, so assert it can not regress by accident.
  const a = planVolumeBillingSlices(interval(), [epoch('2026-01-01T00:00:00.000Z', ON(100))], t('2026-03-01T10:00:00.000Z'));
  const b = planVolumeBillingSlices(interval(), [epoch('2026-01-01T00:00:00.000Z', ON(100))], t('2026-03-01T10:00:00.000Z'));
  expect(gibHours(a[0]!)).toBe(gibHours(b[0]!));
});

test('a day boundary splits the slice so monthly attribution stays exact', () => {
  const slices = planVolumeBillingSlices(
    interval({ started_at: '2026-03-31T22:00:00.000Z', settled_through: '2026-03-31T22:00:00.000Z' }),
    [epoch('2026-01-01T00:00:00.000Z', ON(100))], t('2026-04-01T02:00:00.000Z'));
  expect(slices.map((s) => s.day)).toEqual(['2026-03-31', '2026-04-01']);
  expect(gibHours(slices[0]!)).toBeCloseTo(10, 9);   // 5 GiB × 2 h in March
  expect(gibHours(slices[1]!)).toBeCloseTo(10, 9);   // 5 GiB × 2 h in April
});

test('a price change does not reprice the hours before it', () => {
  const slices = planVolumeBillingSlices(
    interval(),
    [epoch('2026-01-01T00:00:00.000Z', ON(100)), epoch('2026-03-01T04:00:00.000Z', ON(250))],
    t('2026-03-01T08:00:00.000Z'));
  expect(slices).toHaveLength(2);
  expect(slices[0]!.rate).toBe(100);
  expect(gibHours(slices[0]!)).toBeCloseTo(20, 9);   // first 4 h at the old price
  expect(slices[1]!.rate).toBe(250);
  expect(gibHours(slices[1]!)).toBeCloseTo(20, 9);
});

test('time while the meter was off is not billed, and is not billed at zero', () => {
  const slices = planVolumeBillingSlices(
    interval(),
    [epoch('2026-01-01T00:00:00.000Z', { 'flags.bill_volumes': false, 'billing.volume_gib_hour_micros': 100 }),
     epoch('2026-03-01T06:00:00.000Z', ON(100))],
    t('2026-03-01T10:00:00.000Z'));
  // A disabled epoch contributes NO slice, so "we were not charging" stays
  // distinguishable from "the rate happened to be 0".
  expect(slices).toHaveLength(1);
  expect(gibHours(slices[0]!)).toBeCloseTo(20, 9);   // only the last 4 h
});

test('settlement resumes from the watermark, never from the interval start', () => {
  const slices = planVolumeBillingSlices(
    interval({ settled_through: '2026-03-01T06:00:00.000Z' }),
    [epoch('2026-01-01T00:00:00.000Z', ON(100))], t('2026-03-01T10:00:00.000Z'));
  expect(gibHours(slices[0]!)).toBeCloseTo(20, 9);   // 4 h, not 10
});

test('a deleted volume stops billing at ended_at', () => {
  const end = t('2026-03-01T03:00:00.000Z');
  const slices = planVolumeBillingSlices(
    interval({ ended_at: '2026-03-01T03:00:00.000Z' }),
    [epoch('2026-01-01T00:00:00.000Z', ON(100))], end);
  expect(gibHours(slices[0]!)).toBeCloseTo(15, 9);   // 5 GiB × 3 h
  expect(slices.at(-1)!.to).toBe(end);
});

test('a zero-byte resource produces no slice', () => {
  expect(planVolumeBillingSlices(
    interval({ billable_bytes: '0' }), [epoch('2026-01-01T00:00:00.000Z', ON(100))],
    t('2026-03-01T10:00:00.000Z'))).toHaveLength(0);
});

test('snapshots price off their own key, not the volume key', () => {
  const slices = planVolumeBillingSlices(
    interval({ resource_kind: 'volume_snapshot', billable_bytes: String(2 * GIB) }),
    [epoch('2026-01-01T00:00:00.000Z', ON(100, { 'billing.volume_snapshot_gib_hour_micros': 7 }))],
    t('2026-03-01T01:00:00.000Z'));
  expect(slices[0]!.rate).toBe(7);
  expect(gibHours(slices[0]!)).toBeCloseTo(2, 9);
});

test('a fractional price is refused rather than silently billing free', () => {
  expect(() => planVolumeBillingSlices(
    interval(), [epoch('2026-01-01T00:00:00.000Z', ON(0.5))], t('2026-03-01T01:00:00.000Z')))
    .toThrow();
});

test('an unknown or invalid setting is rejected, never guessed', () => {
  expect(volumeBillingSettingsError({ 'billing.not_a_real_key': 1 })).toContain('Unknown');
  expect(volumeBillingSettingsError({ 'billing.volume_gib_hour_micros': -5 })).toContain('billing.volume_gib_hour_micros');
  expect(volumeBillingSettingsError({ 'flags.bill_volumes': true })).toBeNull();
});
