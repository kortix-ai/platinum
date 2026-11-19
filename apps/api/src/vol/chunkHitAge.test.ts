// The catalog's hit-age buckets (vol/chunks.ts hitAgeBucket): how old the
// stored rows claims find are. They decide whether rows of old packs can be
// dropped from the ~30 M-row catalog, so the edges must be exact.
import { test, expect } from 'bun:test';
import { hitAgeBucket } from './chunks';

const D = 86_400_000;

test('each hit lands in the bucket of its row age, edges going to the older bucket', () => {
  expect(hitAgeBucket(0)).toBe('hit1d');
  expect(hitAgeBucket(D - 1)).toBe('hit1d');
  expect(hitAgeBucket(D)).toBe('hit3d');
  expect(hitAgeBucket(3 * D - 1)).toBe('hit3d');
  expect(hitAgeBucket(3 * D)).toBe('hit7d');
  expect(hitAgeBucket(7 * D)).toBe('hit14d');
  expect(hitAgeBucket(14 * D - 1)).toBe('hit14d');
  expect(hitAgeBucket(14 * D)).toBe('hitOld');
  expect(hitAgeBucket(400 * D)).toBe('hitOld');
});

test('a clock skew that puts a row in the future counts as fresh', () => {
  expect(hitAgeBucket(-5_000)).toBe('hit1d');
});
