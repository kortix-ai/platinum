// Contract tests for the cache storage picker's pure decisions
// (lib/cache-device.ts).
//
// These mirror refusals the control plane makes at plan approval
// (inventoryDeviceBlockedReason) and the box makes again before it formats
// anything. The panel is not a security boundary — it is what stops an admin
// clicking a row that will 400, or worse, one whose install dies on the box
// after the one-time token has been consumed.
//
// Run: cd apps/web && bun test test/cache-device.test.mjs
//
// .mjs, not .ts, to match the other tests here: tsconfig includes **/*.ts, so a
// .ts test would put `bun:test` and an explicit .ts import extension into
// `bun run typecheck`, the CI-gated script.

import { describe, expect, test } from 'bun:test';
import {
  cacheDeviceBlocked,
  cacheDeviceCeilingGiB,
  cacheDeviceConfirmPhrase,
  cacheDeviceHasForeignSignature,
  cacheDeviceMemberIds,
  cacheDeviceMemberLines,
  cacheDeviceSignatureLabel,
} from '../lib/cache-device.ts';

const disk = (over = {}) => ({
  name: 'nvme1n1', kind: 'disk', by_id: '/dev/disk/by-id/nvme-SPARE',
  serial: 'SPARE1', wwn: '0x5000abc', model: 'SPARE-NVME',
  size_bytes: 4_000_787_030_016, mounted_at: '', holders: [], is_os_disk: false,
  fstype: '', partition_table: '', ...over,
});

const md = (over = {}) => ({
  name: 'md1', kind: 'md', by_id: '/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d',
  serial: '', wwn: '', model: '', size_bytes: 3_962_000_000_000,
  mounted_at: '', holders: [], is_os_disk: false, fstype: '', partition_table: '',
  foreign_homehost: false,
  members: [
    { name: 'nvme0n1p2', parent_disk: 'nvme0n1', parent_serial: 'S1', parent_model: 'SAMSUNG MZQL2', size_bytes: 1_981_000_000_000, id: 'S1' },
    { name: 'nvme1n1p2', parent_disk: 'nvme1n1', parent_serial: 'S2', parent_model: 'SAMSUNG MZQL2', size_bytes: 1_981_000_000_000, id: 'S2' },
  ],
  ...over,
});

describe('which rows the picker refuses', () => {
  test('a clean spare disk and a clean array are both selectable', () => {
    expect(cacheDeviceBlocked(disk())).toBeNull();
    expect(cacheDeviceBlocked(md())).toBeNull();
  });

  test('the unconditional refusals are unchanged', () => {
    expect(cacheDeviceBlocked(disk({ is_os_disk: true }))).toBe('OS disk');
    expect(cacheDeviceBlocked(disk({ mounted_at: '/data' }))).toBe('mounted');
    expect(cacheDeviceBlocked(disk({ holders: ['md0'] }))).toBe('mounted');
    expect(cacheDeviceBlocked(disk({ fstype: 'LVM2_member' }))).toBe('LVM member');
    expect(cacheDeviceBlocked(disk({ fstype: 'linux_raid_member' }))).toBe('RAID member');
    expect(cacheDeviceBlocked(disk({ by_id: '' }))).toBe('no stable id');
    expect(cacheDeviceBlocked(disk({ serial: '', wwn: '' }))).toBe('no stable serial');
    expect(cacheDeviceBlocked(md({ by_id: '/dev/disk/by-id/md-name-oldbox:1' }))).toBe('no array uuid');
    expect(cacheDeviceBlocked(md({ members: [] }))).toBe('no member ids');
  });

  // An array pinned to another host's homehost does not auto-assemble after a
  // rename or a reimage. Enrolling it means the node comes back one boot later
  // to a bare directory on the root disk.
  test('an array under a foreign homehost is refused', () => {
    expect(cacheDeviceBlocked(md({ foreign_homehost: true }))).toBe('foreign homehost');
    // An installer that predates the field reports nothing, and nothing is not
    // a refusal.
    expect(cacheDeviceBlocked(md({ foreign_homehost: undefined }))).toBeNull();
  });

  // The box refuses a signature in phase 2 — after the one-time token has been
  // consumed. Greying the row out is the difference between an admin reading
  // "run wipefs" and an operator unpicking a burned token.
  test('a device that still carries a signature is refused, unless it is ours', () => {
    expect(cacheDeviceBlocked(md({ fstype: 'xfs' }))).toBe('has a signature');
    expect(cacheDeviceBlocked(md({ partition_table: 'gpt' }))).toBe('has a signature');
    expect(cacheDeviceBlocked(md({ fstype: 'ext4', fs_label: 'someone-elses' }))).toBe('has a signature');
    expect(cacheDeviceBlocked(disk({ fstype: 'ext4', fs_label: 'someone-elses' }))).toBe('has a signature');
    // No label reported at all reads as foreign, which is the safe direction.
    expect(cacheDeviceBlocked(md({ fstype: 'ext4' }))).toBe('has a signature');
    // is_our_own_prior_format on the box: a crashed apply of ours is re-adopted
    // rather than reformatted, so refusing it here would reject a device the
    // installer would have accepted.
    expect(cacheDeviceBlocked(md({ fstype: 'ext4', fs_label: 'ptcache' }))).toBeNull();
    expect(cacheDeviceBlocked(md({ fstype: 'ext4', fs_label: 'l2cache' }), 'l2cache')).toBeNull();
    expect(cacheDeviceBlocked(md({ fstype: 'ext4', fs_label: 'ptcache' }), 'l2cache')).toBe('has a signature');
    // A partition table on top of it is not something we wrote.
    expect(cacheDeviceHasForeignSignature({ fstype: 'ext4', fs_label: 'ptcache', partition_table: 'gpt' })).toBe(true);
    expect(cacheDeviceHasForeignSignature({})).toBe(false);
  });

  test('the more fundamental refusal wins over the signature', () => {
    expect(cacheDeviceBlocked(md({ is_os_disk: true, fstype: 'xfs' }))).toBe('OS disk');
    expect(cacheDeviceBlocked(md({ mounted_at: '/', fstype: 'xfs' }))).toBe('mounted');
    expect(cacheDeviceBlocked(md({ foreign_homehost: true, fstype: 'xfs' }))).toBe('foreign homehost');
  });
});

describe('what the confirm dialog states before it erases anything', () => {
  // An array id alone does not tell anyone WHICH hardware is about to go. This
  // is the last screen before the disks are destroyed.
  test('every member is named by partition, size, parent disk, model and serial', () => {
    const lines = cacheDeviceMemberLines(md(), (n) => `${(n / 1e12).toFixed(2)} TB`);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('nvme0n1p2');
    expect(lines[0]).toContain('1.98 TB');
    expect(lines[0]).toContain('on nvme0n1');
    expect(lines[0]).toContain('SAMSUNG MZQL2');
    expect(lines[0]).toContain('serial S1');
    // A whole-device member has no parent disk and no serial; it must still
    // render rather than print "undefined".
    const bare = cacheDeviceMemberLines(
      md({ members: [{ name: 'loop0', parent_disk: '', parent_serial: '', id: 'loop0' }] }),
      (n) => String(n),
    );
    expect(bare[0]).toBe('loop0 · — · on whole device · — · serial —');
  });

  test('the array’s current contents are stated, not implied', () => {
    expect(cacheDeviceSignatureLabel(md())).toBe('no filesystem or partition table');
    expect(cacheDeviceSignatureLabel(md({ fstype: 'ext4', fs_label: 'olddata' }))).toBe('ext4 labelled "olddata"');
    expect(cacheDeviceSignatureLabel(md({ fstype: 'xfs' }))).toBe('xfs');
    expect(cacheDeviceSignatureLabel(md({ partition_table: 'gpt' }))).toBe('gpt partition table');
  });

  // The phrase is read off this dialog and off the box. It is deliberately not
  // the node id or anything else the control plane could supply on the
  // operator's behalf.
  test('the type-to-confirm phrase is the device and its size', () => {
    expect(cacheDeviceConfirmPhrase(md())).toBe('md1 3.96TB');
    expect(cacheDeviceConfirmPhrase(disk())).toBe('nvme1n1 4.00TB');
  });
});

describe('what the capacity field is prefilled with', () => {
  // The ceiling, not a fraction of it. A device the installer formats for the
  // cache is the cache's alone, so the budget IS the filesystem; the box
  // measures what mkfs actually left and clamps to it.
  test('the prefill is the whole device', () => {
    expect(cacheDeviceCeilingGiB(md())).toBe(Math.floor(3_962_000_000_000 / 1024 ** 3));
    expect(cacheDeviceCeilingGiB(md())).toBe(3689);
    expect(cacheDeviceCeilingGiB(disk())).toBe(3726);
    // 90% of the array would have given away 369 GiB nobody gets back without
    // a second decision.
    expect(cacheDeviceCeilingGiB(md())).toBeGreaterThan(Math.floor(3_962_000_000_000 * 0.9 / 1024 ** 3));
  });

  test('member ids are still the canonical sorted set the plan carries', () => {
    expect(cacheDeviceMemberIds(md())).toEqual(['S1', 'S2']);
    expect(cacheDeviceMemberIds(md({ members: [{ name: 'loop1' }, { name: 'loop0' }] }))).toEqual(['loop0', 'loop1']);
    expect(cacheDeviceMemberIds(disk())).toEqual([]);
  });
});
