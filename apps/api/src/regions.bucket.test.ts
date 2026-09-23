// bucketForRegion: the map names buckets for OTHER regions; a control plane's
// own region falls back to the bucket it writes to (PT_S3_BUCKET).
import { test, expect, mock } from 'bun:test';

process.env.PT_REGION = 'us-east';
process.env.PT_S3_BUCKET = 'platinum-prod-us';
mock.module('./db/client', () => ({ db: {}, sql: () => ({}), url: 'postgres://mock' }));
const { bucketForRegion } = await import('./regions');

test('a region the map gives a bucket for uses it (nothing configured here → null for a foreign region)', () => {
  expect(bucketForRegion('eu-west')).toBeNull();
});

test("this control plane's own region falls back to PT_S3_BUCKET", () => {
  expect(bucketForRegion('us-east')).toBe('platinum-prod-us');
});

test('no region → null', () => {
  expect(bucketForRegion(null)).toBeNull();
  expect(bucketForRegion('')).toBeNull();
});
