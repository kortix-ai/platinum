import { describe, expect, test } from 'bun:test';
import { billedBytes, billMoves, registerSharedfsOrg, sharedfsQuota } from './sharedfsMeter';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

describe('sharedfs meter', () => {
  test('the quota is the volume size, lowered to the org budget room', () => {
    expect(sharedfsQuota({ maxBytes: 100 * GIB, sizeGb: 100, logicalBytes: 0 }, null)).toBe(100 * GIB);
    expect(sharedfsQuota({ maxBytes: null, sizeGb: 10, logicalBytes: 0 }, null)).toBe(10 * GIB);
    expect(sharedfsQuota({ maxBytes: 100 * GIB, sizeGb: 100, logicalBytes: 5 * GIB }, 2 * GIB)).toBe(7 * GIB);
    // an org past its budget: the volume holds what it has, no more
    expect(sharedfsQuota({ maxBytes: 100 * GIB, sizeGb: 100, logicalBytes: 5 * GIB }, -3 * GIB)).toBe(5 * GIB);
  });

  test('the bill moves on a real change or hourly, not on every pass', () => {
    const now = Date.now();
    const recent = new Date(now - 60_000);
    expect(billMoves(0, 0, null, now)).toBe(true);
    expect(billMoves(GIB, GIB, recent, now)).toBe(false);
    expect(billMoves(GIB, GIB + MIB, recent, now)).toBe(false);
    expect(billMoves(GIB, GIB + 64 * MIB, recent, now)).toBe(true);
    expect(billMoves(10 * MIB, 11 * MIB, recent, now)).toBe(true); // 10%
    expect(billMoves(GIB, GIB + MIB, new Date(now - 61 * 60_000), now)).toBe(true);
  });

  test('a volume not scanned yet bills its logical bytes', () => {
    expect(billedBytes({ files: 1, bytes: 10 * MIB, stored: 10 * MIB, stored_exact: false, exists: true })).toBe(10 * MIB);
    expect(billedBytes({ files: 2, bytes: 10 * MIB, stored: 4 * MIB, stored_exact: true, exists: true })).toBe(4 * MIB);
  });

  test('a new volume is registered with its quota, so its first mount enforces it', async () => {
    const sent: any[] = [];
    const batch = async (items: any[]) => { sent.push(...items); return { volumes: {}, errors: {} }; };
    await registerSharedfsOrg('vol_a', 'org_1', 10 * GIB, batch as any);
    await registerSharedfsOrg('vol_b', 'org_1', undefined, batch as any);
    expect(sent).toEqual([{ id: 'vol_a', org: 'org_1', max_bytes: 10 * GIB }, { id: 'vol_b', org: 'org_1' }]);
  });
});
