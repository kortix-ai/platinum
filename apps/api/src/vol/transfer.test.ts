// Bytes in flight on the /v1 volume file API (vol/transfer.ts): the per-volume
// and per-org caps, the typed 429, and the counters GET /v1/volumes/limits and
// GET /v1/volumes/:v publish.
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let volumeCap = 4 * 1024 * 1024;
let orgCaps: Record<string, number> = {};
const realConfig = { ...(await import('../config')) };
mock.module('../config', () => ({
  ...realConfig,
  cfgNumber: (k: string) => (k === 'limits.vol_transfer_volume_inflight_bytes' ? volumeCap : realConfig.cfgNumber(k)),
  cfgJson: (k: string) => (k === 'limits.vol_transfer_org_inflight_bytes' ? orgCaps : realConfig.cfgJson(k)),
}));
const { admitTransfer, countOut, orgTransfer, resetTransferState, volumeTransfer, withTransfer } = await import('./transfer');

const MiB = 1024 * 1024;
const refusal = (f: () => unknown) => {
  try { f(); return null; } catch (e: any) { return { status: e.status, code: e.code, ...e.extra }; }
};

beforeEach(() => { resetTransferState(); volumeCap = 4 * MiB; orgCaps = {}; });

describe('admitTransfer', () => {
  test('a volume admits up to its cap; one byte more is a 429 that names the limit and its numbers', () => {
    const a = admitTransfer('org_a', 'vol_1', 3 * MiB);
    admitTransfer('org_a', 'vol_1', MiB);
    expect(refusal(() => admitTransfer('org_a', 'vol_1', 1))).toEqual({
      status: 429, code: 'transfer_limit_exceeded', limit: 'transfer_bytes', scope: 'volume',
      max: 4 * MiB, used: 4 * MiB, requested: 1, retry_after: 1,
    });
    // Another volume of the same org is not held back by this one.
    admitTransfer('org_a', 'vol_2', 4 * MiB);
    a.release(3 * MiB);
    admitTransfer('org_a', 'vol_1', 3 * MiB);
    expect(volumeTransfer('vol_1')).toMatchObject({ inflight_bytes: 4 * MiB, inflight_requests: 2, bytes_in: 3 * MiB, requests: 3, refused: 1, max_inflight_bytes: 4 * MiB, scope: 'process' });
  });

  test('a request larger than the cap is admitted alone, never made impossible', () => {
    const t = admitTransfer('org_a', 'vol_1', 64 * MiB);
    expect(refusal(() => admitTransfer('org_a', 'vol_1', MiB))?.code).toBe('transfer_limit_exceeded');
    t.release(64 * MiB);
    expect(refusal(() => admitTransfer('org_a', 'vol_1', 64 * MiB))).toBeNull();
  });

  test('an org cap holds across its volumes; "*" covers unlisted orgs and an explicit 0 exempts one', () => {
    volumeCap = 0;
    orgCaps = { '*': 2 * MiB, org_free: 0 };
    admitTransfer('org_a', 'vol_1', MiB);
    admitTransfer('org_a', 'vol_2', MiB);
    expect(refusal(() => admitTransfer('org_a', 'vol_3', 1))).toMatchObject({ scope: 'org', max: 2 * MiB, used: 2 * MiB });
    for (let i = 0; i < 10; i++) admitTransfer('org_free', `vol_${i}`, MiB);
    expect(orgTransfer('org_a')).toMatchObject({ max_inflight_bytes: 2 * MiB, inflight_bytes: 2 * MiB, refused: 1, max_inflight_bytes_per_volume: null });
    expect(orgTransfer('org_free').max_inflight_bytes).toBeNull();
  });

  test('release is idempotent, a failed request gives its bytes back, and reads count out', async () => {
    const t = admitTransfer('org_a', 'vol_1', MiB);
    t.release(MiB);
    t.release(MiB);
    expect(volumeTransfer('vol_1')).toMatchObject({ inflight_bytes: 0, inflight_requests: 0, bytes_in: MiB });
    await expect(withTransfer('org_a', 'vol_1', 2 * MiB, async () => { throw new Error('gateway down'); })).rejects.toThrow('gateway down');
    expect(volumeTransfer('vol_1')).toMatchObject({ inflight_bytes: 0, bytes_in: MiB });
    countOut('org_a', 'vol_1', 5000);
    expect(volumeTransfer('vol_1').bytes_out).toBe(5000);
    expect(orgTransfer('org_a').bytes_out).toBe(5000);
  });

  test('cap 0 is no cap', () => {
    volumeCap = 0;
    for (let i = 0; i < 100; i++) admitTransfer('org_a', 'vol_1', 64 * MiB);
    expect(volumeTransfer('vol_1').max_inflight_bytes).toBeNull();
  });
});
