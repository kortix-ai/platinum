// hosts.poll_claim_deadline_ms (hostCommandClaim.ts claimHostCommandsWithin): a host's poll answers within the
// deadline even when its claim's database connection went silent; the late claim's rows go out again after 3 s
// (hostCommandClaim.int.test.ts: "a delivery the host never acked is redelivered").
import { describe, expect, test } from 'bun:test';
import { claimHostCommandsWithin } from './hostCommandClaim';

const never = () => new Promise<any[]>(() => {});
const after = (ms: number, v: any[] | Error) => () => new Promise<any[]>((res, rej) =>
  setTimeout(() => (v instanceof Error ? rej(v) : res(v)), ms));

describe('claimHostCommandsWithin', () => {
  test('a claim that answers in time: its rows', async () => {
    expect(await claimHostCommandsWithin('h', 4, 200, after(5, [{ id: 'c1' }]))).toEqual({ rows: [{ id: 'c1' }], late: false });
  });

  test('a claim with no answer by the deadline: nothing, at the deadline', async () => {
    const t0 = performance.now();
    const got = await claimHostCommandsWithin('h', 4, 50, never);
    const ms = performance.now() - t0;
    expect(got).toEqual({ rows: [], late: true });
    expect(ms).toBeGreaterThanOrEqual(45);
    expect(ms).toBeLessThan(500);
  });

  test('an error in time is the caller\'s, as before', async () => {
    await expect(claimHostCommandsWithin('h', 4, 200, after(5, new Error('CONNECTION_CLOSED')))).rejects.toThrow('CONNECTION_CLOSED');
  });

  test('a late answer or error is dropped (no unhandled rejection)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(await claimHostCommandsWithin('h', 4, 20, after(60, new Error('late')))).toEqual({ rows: [], late: true });
      expect(await claimHostCommandsWithin('h', 4, 20, after(60, [{ id: 'c2' }]))).toEqual({ rows: [], late: true });
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', onUnhandled); }
  });

  test('0: waits however long the claim takes (the old path)', async () => {
    expect(await claimHostCommandsWithin('h', 4, 0, after(80, [{ id: 'c3' }]))).toEqual({ rows: [{ id: 'c3' }], late: false });
  });

  test('a late claim that lands with rows hands them to onLate, a failed one null, an empty one nothing', async () => {
    const got: Array<any[] | null> = [];
    await claimHostCommandsWithin('h', 4, 10, after(40, [{ id: 'c4' }]), (rows) => got.push(rows));
    await claimHostCommandsWithin('h', 4, 10, after(40, []), (rows) => got.push(rows));
    await claimHostCommandsWithin('h', 4, 10, after(40, new Error('gone')), (rows) => got.push(rows));
    await new Promise((r) => setTimeout(r, 80));
    expect(got).toEqual([[{ id: 'c4' }], null]);
  });
});
