// A merge that runs past its deadline must get more time on the retry.
//
// Prod 2026-10-28 19:55Z: a merge of a few small side commits got the 600 s
// floor, ran past it on a big head, and the host killed pt-volfs at exactly
// 600 s ("volfs remove: helper gone: write |1: broken pipe"). The failure is
// retryable and charged to no job, so every retry came back with the same
// 600 s and the volume's FIFO could never move.
//
// Run: cd apps/api && bun test src/hostCommandPolicy.mergeVisibility.test.ts
import { test, expect } from 'bun:test';
import { mergeVisibilityTimeoutS, MERGE_VISIBILITY_MAX_S, policyFor } from './hostCommandPolicy';

const floor = policyFor('volume.gateway.merge').visibilityTimeoutS;

test('a first try keeps the side-sized deadline', () => {
  expect(mergeVisibilityTimeoutS(10, 4)).toBe(floor);
  expect(mergeVisibilityTimeoutS(10, 4, 0)).toBe(floor);
});

test('each retryable failure doubles the deadline, up to the cap', () => {
  expect(mergeVisibilityTimeoutS(10, 4, 1)).toBe(floor * 2);
  expect(mergeVisibilityTimeoutS(10, 4, 2)).toBe(floor * 4);
  expect(mergeVisibilityTimeoutS(10, 4, 50)).toBe(MERGE_VISIBILITY_MAX_S);
  expect(mergeVisibilityTimeoutS(1e9, 1e9, 0)).toBe(MERGE_VISIBILITY_MAX_S);
});

test('a junk failure count is no failure', () => {
  expect(mergeVisibilityTimeoutS(10, 4, NaN)).toBe(floor);
  expect(mergeVisibilityTimeoutS(10, 4, -3)).toBe(floor);
});
