import { describe, expect, test } from 'bun:test';
import { billedBytes, billMoves, orgRoom, quotaItem, registerSharedfsOrg, resetMeterRoomsForTests, ROOM_REUSE_MS, sharedfsQuota } from './sharedfsMeter';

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

  test('an empty volume of an org with no room left gets a quota of 0, never none', async () => {
    const q = sharedfsQuota({ maxBytes: 100 * GIB, sizeGb: 100, logicalBytes: 0 }, -1);
    expect(q).toBe(0);
    expect(quotaItem(q)).toEqual({ max_bytes: 0 });
    // no size and no budget: no quota, said as such
    expect(sharedfsQuota({ maxBytes: 0, sizeGb: 0, logicalBytes: 0 }, null)).toBeNull();
    expect(quotaItem(null)).toEqual({ no_limit: true });
    const sent: any[] = [];
    const batch = async (items: any[]) => { sent.push(...items); return { volumes: {}, errors: {} }; };
    await registerSharedfsOrg('vol_z', 'org_1', 0, batch as any);
    expect(sent).toEqual([{ id: 'vol_z', org: 'org_1', max_bytes: 0 }]);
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

  // Prod 2026-12-10: the exact read took 14-26 s for an org of ~31k volumes, once a minute (plus a hedged copy).
  test('without a bound, an exact read is kept for ROOM_REUSE_MS and brought up to date each pass; near the line, or later, it is read again', async () => {
    resetMeterRoomsForTests();
    const cap = 100 * GIB;
    let stored = 40 * GIB;   // what the database holds now, as the kept read brings it up to date
    let bound: number | null = null;
    let exact = 0, marks = 0;
    const mark = { cutoff: '2026-12-10T14:40:00Z', growth: 0 };
    const reads = {
      bound: async () => bound,
      exact: async () => { exact++; return { bytes: stored, mark }; },
      fromMark: async (_o: string, m: typeof mark) => { expect(m).toBe(mark); marks++; return stored; },
    };
    const t0 = 1_000_000;
    expect(await orgRoom('org_far', cap, t0, reads)).toBe(60 * GIB);
    expect(exact).toBe(1);
    stored = 45 * GIB; // uploads, reservations, bills since: the kept read sees them
    expect(await orgRoom('org_far', cap, t0 + 60_000, reads)).toBe(55 * GIB);
    expect(await orgRoom('org_far', cap, t0 + ROOM_REUSE_MS - 1, reads)).toBe(55 * GIB);
    expect([exact, marks]).toEqual([1, 2]);
    // the budget as it is now: lowered to 48 GiB, 3 GiB left, under a tenth: read exactly
    expect(await orgRoom('org_far', 48 * GIB, t0 + 120_000, reads)).toBe(3 * GIB);
    expect(exact).toBe(2);
    // ROOM_REUSE_MS after the last exact read: read again
    expect(await orgRoom('org_far', cap, t0 + 120_000 + ROOM_REUSE_MS, reads)).toBe(55 * GIB);
    expect(exact).toBe(3);
    // a bound, when there is one, is used as before and costs neither read
    bound = 50 * GIB;
    expect(await orgRoom('org_far', cap, t0 + 120_000 + ROOM_REUSE_MS + 1, reads)).toBe(50 * GIB);
    expect([exact, marks]).toEqual([3, 3]); // the 48 GiB pass brought the kept read up to date before it read again
  });

  test('a kept read whose cutoff left the uploads window, or a clock that went back, is read exactly', async () => {
    resetMeterRoomsForTests();
    let exact = 0;
    let fresh = true;
    const reads = {
      bound: async () => null,
      exact: async () => { exact++; return { bytes: 10 * GIB, mark: { cutoff: 'x', growth: 0 } }; },
      fromMark: async () => (fresh ? 10 * GIB : null),
    };
    await orgRoom('org_x', 100 * GIB, 1_000_000, reads);
    await orgRoom('org_x', 100 * GIB, 1_060_000, reads);
    expect(exact).toBe(1);
    fresh = false;
    await orgRoom('org_x', 100 * GIB, 1_120_000, reads);
    expect(exact).toBe(2);
    await orgRoom('org_x', 100 * GIB, 1_000_000, reads); // before the kept read's time
    expect(exact).toBe(3);
  });
});
