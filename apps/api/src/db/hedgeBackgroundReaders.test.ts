// The background readers do not hedge: nobody waits on the billing loops' or
// the status page's reads, and their slow reads are slow because they read a
// lot from disk, so a hedge only runs them twice (db/client.ts hedgesFor).
import { describe, expect, test } from 'bun:test';
import { hedgesFor } from './client';

describe('which pools hedge', () => {
  test('the billing loops and the status page do not', () => {
    expect(hedgesFor(2, `platinum-cp-billing-${process.pid}`)).toBe(false);
    expect(hedgesFor(2, `platinum-cp-status-${process.pid}`)).toBe(false);
    // The spend guard's month-to-date read: even if its client ever grows past one connection.
    expect(hedgesFor(2, `platinum-cp-spendguard-${process.pid}`)).toBe(false);
  });
  test('a pool a request waits on still does', () => {
    expect(hedgesFor(4, `platinum-cp-global-${process.pid}`)).toBe(true);
    expect(hedgesFor(2, `platinum-cp-admin-${process.pid}`)).toBe(true);
  });
  test('a one-connection pool never does', () => {
    expect(hedgesFor(1, `platinum-cp-global-${process.pid}`)).toBe(false);
  });
});
