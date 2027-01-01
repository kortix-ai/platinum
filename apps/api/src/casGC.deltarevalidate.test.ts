import { expect, test } from 'bun:test';
import { REVALIDATE_FULL_EVERY_MS, revalidationMode } from './casGC';

test('between full reads a revalidation reads only the delta', () => {
  const t0 = 1_000_000;
  expect(revalidationMode(t0, t0)).toBe('delta');
  expect(revalidationMode(t0, t0 + REVALIDATE_FULL_EVERY_MS - 1)).toBe('delta');
});

test('a full read at least every REVALIDATE_FULL_EVERY_MS', () => {
  const t0 = 1_000_000;
  expect(revalidationMode(t0, t0 + REVALIDATE_FULL_EVERY_MS)).toBe('full');
  expect(revalidationMode(t0, t0 + 10 * REVALIDATE_FULL_EVERY_MS)).toBe('full');
});

test('ten minutes: the bound on how long a writer that breaks the stamp rule goes unseen', () => {
  expect(REVALIDATE_FULL_EVERY_MS).toBe(10 * 60_000);
});
