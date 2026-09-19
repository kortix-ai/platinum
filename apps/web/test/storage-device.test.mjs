// Contract tests for the storage-node target picker's pure decisions
// (lib/storage-device.ts).
//
// These mirror refusals the control plane makes at plan approval
// (inventoryDeviceBlockedReason, directoryPlanIssue, classifyEndpointHost,
// PlanBody) and the box makes again before it formats anything.
//
// The device half is not decoration: the guard was found answering "not
// blocked" for every device including the OS disk, and the next step on that
// path is mkfs. Every refusal below has its own assertion for that reason.
//
// Run: cd apps/web && bun test test/storage-device.test.mjs
//
// .mjs, not .ts, to match the other tests here: tsconfig includes **/*.ts, so a
// .ts test would put `bun:test` and an explicit .ts import extension into
// `bun run typecheck`, the CI-gated script.

import { describe, expect, test } from 'bun:test';
import {
  STORAGE_DEFAULT_FS_LABEL,
  storageAddressClass,
  storageDataRoot,
  storageDeviceBlocked,
  storageDeviceCeilingGiB,
  storageDeviceConfirmPhrase,
  storageDeviceHasForeignSignature,
  storageDeviceMemberIds,
  storageDeviceMemberLines,
  storageDeviceReportedReasons,
  storageDeviceSignatureLabel,
  storageDirectoryConfirmPhrase,
  storageDirectoryPlanIssue,
  storageEndpointRefusal,
  storageEndpointUrl,
  storageFilesystemBlocked,
  storageFilesystemCeiling,
  storageFilesystemCeilingExplanation,
  storageFilesystemCeilingGiB,
  storageListenPort,
  storageNodeRaiseCeiling,
  storagePrivateAddresses,
  storageServiceKindIssue,
} from '../lib/storage-device.ts';

const disk = (over = {}) => ({
  name: 'nvme2n1', kind: 'disk', by_id: '/dev/disk/by-id/nvme-SPARE_S1',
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

// The fleet's real storage box: both NVMe are RAID1 members of /, so there is
// no spare device at all and the only workable target is a directory.
const rootFs = (over = {}) => ({
  mount: '/', source: '/dev/md2', fstype: 'ext4',
  size_bytes: 3_842_000_000_000, avail_bytes: 3_530_000_000_000,
  // usable_bytes is the box's own arithmetic: avail - 50 GiB - 5% of size.
  usable_bytes: 3_284_212_908_800, is_root: true, read_only: false, ...over,
});

describe('which devices the picker refuses', () => {
  test('a clean spare disk and a clean array are both selectable', () => {
    expect(storageDeviceBlocked(disk())).toBeNull();
    expect(storageDeviceBlocked(md())).toBeNull();
  });

  // The whole point of this file. A guard that answers null here is a guard
  // that lets an operator mkfs the disk the OS is running from.
  test('every inventoryDeviceBlockedReason has a client-side mirror', () => {
    expect(storageDeviceBlocked(disk({ is_os_disk: true }))).toBe('OS disk');
    expect(storageDeviceBlocked(disk({ mounted_at: '/data' }))).toBe('mounted');
    expect(storageDeviceBlocked(disk({ holders: ['md0'] }))).toBe('has holders');
    expect(storageDeviceBlocked(md({ foreign_homehost: true }))).toBe('foreign homehost');
    expect(storageDeviceBlocked(disk({ fstype: 'xfs' }))).toBe('has a signature');
  });

  // A RAID/LVM member disk carries linux_raid_member / LVM2_member as its
  // fstype, which is a signature. The storage control plane has no separate
  // branch for them — it must still refuse them, by that route.
  test('a RAID or LVM member disk is refused as a signature', () => {
    expect(storageDeviceBlocked(disk({ fstype: 'linux_raid_member' }))).toBe('has a signature');
    expect(storageDeviceBlocked(disk({ fstype: 'LVM2_member' }))).toBe('has a signature');
  });

  test('the more fundamental refusal wins, as it does on the server', () => {
    expect(storageDeviceBlocked(md({ is_os_disk: true, fstype: 'xfs' }))).toBe('OS disk');
    expect(storageDeviceBlocked(md({ mounted_at: '/', fstype: 'xfs' }))).toBe('mounted');
    expect(storageDeviceBlocked(md({ holders: ['dm-0'], foreign_homehost: true }))).toBe('has holders');
  });

  // The box re-adopts a crashed apply of ours rather than reformatting it, so
  // refusing it here would reject a device the installer would have accepted.
  test('our own prior format is re-adopted, anything else is a signature', () => {
    expect(STORAGE_DEFAULT_FS_LABEL).toBe('ptstore');
    expect(storageDeviceBlocked(disk({ fstype: 'ext4', fs_label: 'ptstore' }))).toBeNull();
    expect(storageDeviceBlocked(disk({ fstype: 'ext4', fs_label: 'someone-elses' }))).toBe('has a signature');
    // No label reported at all reads as foreign, which is the safe direction.
    expect(storageDeviceBlocked(disk({ fstype: 'ext4' }))).toBe('has a signature');
    expect(storageDeviceBlocked(disk({ fstype: 'ext4', fs_label: 'hot' }), 'hot')).toBeNull();
    expect(storageDeviceBlocked(disk({ fstype: 'ext4', fs_label: 'ptstore' }), 'hot')).toBe('has a signature');
    // A partition table on top of it is not something we wrote.
    expect(storageDeviceHasForeignSignature({ fstype: 'ext4', fs_label: 'ptstore', partition_table: 'gpt' })).toBe(true);
    expect(storageDeviceHasForeignSignature({})).toBe(false);
  });

  // PlanBody's shape. A row the panel could not assemble a parseable plan from
  // must read as blocked, not as eligible-then-400.
  test('a row that could not satisfy PlanBody is blocked too', () => {
    expect(storageDeviceBlocked(disk({ by_id: '' }))).toBe('no stable id');
    expect(storageDeviceBlocked(disk({ by_id: '/dev/nvme2n1' }))).toBe('no stable id');
    expect(storageDeviceBlocked(disk({ serial: '' }))).toBe('no serial');
    expect(storageDeviceBlocked(disk({ wwn: '' }))).toBe('no wwn');
    expect(storageDeviceBlocked(disk({ model: '' }))).toBe('no model');
    expect(storageDeviceBlocked(md({ members: [] }))).toBe('no member ids');
    // An md whose by-id link is not under md-* falls into the whole-disk branch
    // on the server, which demands a serial an array does not have.
    expect(storageDeviceBlocked(md({ by_id: '/dev/disk/by-id/nvme-X' }))).toBe('no array id');
  });

  // An older installer reports fewer fields, and nothing is not a refusal.
  test('a missing optional field never reads as a refusal', () => {
    expect(storageDeviceBlocked(disk({ is_os_disk: undefined, holders: undefined, mounted_at: undefined }))).toBeNull();
    expect(storageDeviceBlocked(md({ foreign_homehost: undefined }))).toBeNull();
  });

  // The box's own sentences are shown verbatim beside the structured verdict.
  // A disagreement between them is the thing worth seeing.
  test('the box’s reported reasons are surfaced, not parsed', () => {
    expect(storageDeviceReportedReasons(disk({ blocked_reasons: ['carries /boot/efi', ' '] })))
      .toEqual(['carries /boot/efi']);
    expect(storageDeviceReportedReasons(disk())).toEqual([]);
    // An OS disk the box forgot to flag is still refused by the structured facts.
    expect(storageDeviceBlocked(disk({ is_os_disk: true, blocked_reasons: [] }))).toBe('OS disk');
  });
});

describe('what the device confirm dialog states before it erases anything', () => {
  test('every member is named by partition, size, parent disk, model and serial', () => {
    const lines = storageDeviceMemberLines(md(), (n) => `${(n / 1e12).toFixed(2)} TB`);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('nvme0n1p2');
    expect(lines[0]).toContain('1.98 TB');
    expect(lines[0]).toContain('on nvme0n1');
    expect(lines[0]).toContain('SAMSUNG MZQL2');
    expect(lines[0]).toContain('serial S1');
    const bare = storageDeviceMemberLines(
      md({ members: [{ name: 'loop0', parent_disk: '', parent_serial: '', id: 'loop0' }] }),
      (n) => String(n),
    );
    expect(bare[0]).toBe('loop0 · — · on whole device · — · serial —');
  });

  test('the device’s current contents are stated, not implied', () => {
    expect(storageDeviceSignatureLabel(md())).toBe('no filesystem or partition table');
    expect(storageDeviceSignatureLabel(md({ fstype: 'ext4', fs_label: 'olddata' }))).toBe('ext4 labelled "olddata"');
    expect(storageDeviceSignatureLabel(md({ fstype: 'xfs' }))).toBe('xfs');
    expect(storageDeviceSignatureLabel(md({ partition_table: 'gpt' }))).toBe('gpt partition table');
  });

  test('the type-to-confirm phrase is the device and its size', () => {
    expect(storageDeviceConfirmPhrase(md())).toBe('md1 3.96TB');
    expect(storageDeviceConfirmPhrase(disk())).toBe('nvme2n1 4.00TB');
  });

  test('member ids are the canonical sorted set the plan carries', () => {
    expect(storageDeviceMemberIds(md())).toEqual(['S1', 'S2']);
    expect(storageDeviceMemberIds(md({ members: [{ name: 'loop1' }, { name: 'loop0' }] }))).toEqual(['loop0', 'loop1']);
    expect(storageDeviceMemberIds(disk())).toEqual([]);
  });

  test('the device budget is prefilled to the whole device', () => {
    expect(storageDeviceCeilingGiB(disk())).toBe(3726);
    expect(storageDeviceCeilingGiB(md())).toBe(3689);
  });
});

describe('the ceiling on a directory target', () => {
  // The single most important number on this screen. The cache picker uses
  // avail_bytes * 0.7; the storage control plane does NOT — it uses what the
  // box reported. On the fleet's own hardware those differ by ~155 GiB.
  test('the ceiling is the box’s reported usable_bytes, never a client rule', () => {
    const f = rootFs();
    expect(storageFilesystemCeiling(f)).toEqual({ bytes: 3_284_212_908_800, basis: 'reported' });
    const cacheRule = Math.floor(Number(f.avail_bytes) * 0.7);
    expect(storageFilesystemCeiling(f).bytes).not.toBe(cacheRule);
    // Hundreds of GiB apart on a box this size, in the direction that would
    // have refused approvals the box would have accepted (the control plane
    // measured ~155 GiB on the fleet's own hardware).
    expect((storageFilesystemCeiling(f).bytes - cacheRule) / 1024 ** 3).toBeGreaterThan(150);
    expect(storageFilesystemCeilingGiB(f)).toBe(Math.floor(3_284_212_908_800 / 1024 ** 3));
  });

  test('a zero usable_bytes is a real answer, not a missing field', () => {
    expect(storageFilesystemCeiling(rootFs({ usable_bytes: 0 }))).toEqual({ bytes: 0, basis: 'reported' });
    expect(storageFilesystemBlocked(rootFs({ usable_bytes: 0 }))).toBe('no usable space');
  });

  // Only an installer that predates the field falls back, which is the same
  // fallback directoryPlanIssue keeps.
  test('an installer that predates usable_bytes falls back to the old fraction', () => {
    const legacy = rootFs({ usable_bytes: undefined });
    expect(storageFilesystemCeiling(legacy)).toEqual({ bytes: Math.floor(3_530_000_000_000 * 0.7), basis: 'legacy_fraction' });
    expect(storageFilesystemCeilingExplanation(legacy, null, (n) => `${n}B`)).toContain('predates usable_bytes');
  });

  test('the arithmetic is shown, not just the answer', () => {
    const line = storageFilesystemCeilingExplanation(rootFs(), { min_free_gib: 50, min_free_pct: 5 }, (n) => `${(n / 1e12).toFixed(2)}TB`);
    expect(line).toContain('3.84TB total');
    expect(line).toContain('3.53TB free');
    expect(line).toContain('5% of');
    expect(line).toContain('usable 3.28TB');
  });

  test('a read-only filesystem is refused', () => {
    expect(storageFilesystemBlocked(rootFs({ read_only: true }))).toBe('read-only');
    expect(storageFilesystemBlocked(rootFs())).toBeNull();
  });
});

describe('the directory plan the panel assembles', () => {
  test('data_root is a dedicated subdirectory under the mount', () => {
    expect(storageDataRoot('/')).toBe('/var/platinum/storage');
    expect(storageDataRoot('/srv/data')).toBe('/srv/data/var/platinum/storage');
    expect(storageDataRoot('/srv/data/')).toBe('/srv/data/var/platinum/storage');
    expect(storageDirectoryConfirmPhrase('/')).toBe('/var/platinum/storage');
  });

  test('every directoryPlanIssue is mirrored before the request is sent', () => {
    const filesystems = [rootFs(), { mount: '/boot', fstype: 'ext4', size_bytes: 1e9, avail_bytes: 5e8, usable_bytes: 4e8, is_root: false, read_only: false }];
    const ok = { mount: '/', data_root: '/var/platinum/storage', capacity_bytes: 3_000_000_000_000 };
    expect(storageDirectoryPlanIssue(ok, filesystems)).toBeNull();
    expect(storageDirectoryPlanIssue({ ...ok, mount: '/nope' }, filesystems)).toBe('mount_not_reported');
    expect(storageDirectoryPlanIssue(ok, [rootFs({ read_only: true })])).toBe('read_only_mount');
    expect(storageDirectoryPlanIssue({ ...ok, capacity_bytes: 3_300_000_000_000 }, filesystems)).toBe('capacity_exceeds_available');
    expect(storageDirectoryPlanIssue({ ...ok, data_root: '/var' }, filesystems)).toBe('data_root_is_mount_point');
    // A mount the box reported is a mount point even when it is not on the
    // static forbidden list.
    expect(storageDirectoryPlanIssue({ ...ok, data_root: '/boot' }, filesystems)).toBe('data_root_is_mount_point');
  });

  test('the ceiling the panel enforces is exactly the one the plan is checked against', () => {
    const filesystems = [rootFs()];
    const atCeiling = { mount: '/', data_root: '/var/platinum/storage', capacity_bytes: storageFilesystemCeiling(rootFs()).bytes };
    expect(storageDirectoryPlanIssue(atCeiling, filesystems)).toBeNull();
    expect(storageDirectoryPlanIssue({ ...atCeiling, capacity_bytes: atCeiling.capacity_bytes + 1 }, filesystems)).toBe('capacity_exceeds_available');
  });
});

describe('which endpoints the picker offers', () => {
  const addresses = [
    { iface: 'eno1', address: '51.159.203.248', family: 'inet', private: false },
    { iface: 'eno1', address: '10.68.4.12', family: 'inet', private: true },
    { iface: 'tailscale0', address: '100.110.106.21', family: 'inet', private: false },
    { iface: 'lo', address: '127.0.0.1', family: 'inet' },
  ];

  test('only addresses the box flagged private are offered', () => {
    expect(storagePrivateAddresses(addresses).map((a) => a.address)).toEqual(['10.68.4.12']);
    // A public address must never be offerable, whatever else is true of it.
    expect(storagePrivateAddresses(addresses).some((a) => a.address === '51.159.203.248')).toBe(false);
    expect(storagePrivateAddresses(addresses).some((a) => a.address === '100.110.106.21')).toBe(false);
    expect(storagePrivateAddresses(undefined)).toEqual([]);
  });

  // classifyEndpointHost, mirrored: a box that mislabels an address as private
  // still gets the control plane's answer shown before the plan is sent.
  test('the address class mirrors the control plane’s', () => {
    expect(storageAddressClass('10.68.4.12')).toBe('private');
    expect(storageAddressClass('192.168.1.5')).toBe('private');
    expect(storageAddressClass('172.16.0.1')).toBe('private');
    expect(storageAddressClass('172.32.0.1')).toBe('other');
    expect(storageAddressClass('100.110.106.21')).toBe('other');
    expect(storageAddressClass('127.0.0.1')).toBe('loopback');
    expect(storageAddressClass('::1')).toBe('loopback');
    expect(storageAddressClass('fd00::5')).toBe('private');
    expect(storageAddressClass('fc00::5')).toBe('private');
    // fc0::1 is not ULA; a textual fc* glob would have accepted it.
    expect(storageAddressClass('fc0::1')).toBe('other');
    expect(storageAddressClass('storage-1.internal')).toBe('other');
  });

  test('a refusal the control plane would make is stated before the click', () => {
    expect(storageEndpointRefusal('10.68.4.12', 18055)).toBeNull();
    expect(storageEndpointRefusal('127.0.0.1', 18055)).toContain('loopback');
    expect(storageEndpointRefusal('100.110.106.21', 18055)).toContain('RFC1918');
    expect(storageEndpointRefusal('10.68.4.12', 443)).toContain('privileged');
    expect(storageEndpointRefusal('10.68.4.12', 70000)).toContain('out of range');
  });

  test('the endpoint is https and brackets an IPv6 literal', () => {
    expect(storageEndpointUrl('10.68.4.12', 18055)).toBe('https://10.68.4.12:18055');
    expect(storageEndpointUrl('fd00::5', 18055)).toBe('https://[fd00::5]:18055');
  });
});

describe('service kind', () => {
  test('it is required and must be a lowercase identifier', () => {
    expect(storageServiceKindIssue('readcache')).toBeNull();
    expect(storageServiceKindIssue('read.cache-v2_1')).toBeNull();
    expect(storageServiceKindIssue('')).toBe('service kind is required');
    expect(storageServiceKindIssue('   ')).toBe('service kind is required');
    expect(storageServiceKindIssue('ReadCache')).toContain('lowercase identifier');
    expect(storageServiceKindIssue('-leading')).toContain('lowercase identifier');
    expect(storageServiceKindIssue('a'.repeat(65))).toContain('at most 64');
  });
});

describe('raising capacity after enrollment', () => {
  // Without fresh telemetry the control plane refuses the raise outright, so
  // the input must not be offered rather than offered and 409'd.
  test('stale or absent telemetry offers no ceiling at all', () => {
    const m = { storage_mode: 'device', filesystem_total_bytes: 4e12, min_free_bytes: 5e10 };
    expect(storageNodeRaiseCeiling(m, 0, null)).toBeNull();
    expect(storageNodeRaiseCeiling(m, 0, 121)).toBeNull();
    expect(storageNodeRaiseCeiling({}, 0, 5)).toBeNull();
  });

  test('a device-mode node is bounded by its filesystem, less the floor it never spends', () => {
    expect(storageNodeRaiseCeiling({ storage_mode: 'device', filesystem_total_bytes: 4e12, min_free_bytes: 5e10 }, 1e12, 5))
      .toEqual({ bytes: 4e12 - 5e10, basis: 'filesystem_size' });
  });

  test('a directory-mode node keeps the 70%-of-available rule', () => {
    expect(storageNodeRaiseCeiling({ storage_mode: 'directory', filesystem_available_bytes: 1e12 }, 4e11, 5))
      .toEqual({ bytes: Math.floor(0.7 * 1.4e12), basis: 'available_fraction' });
  });

  test('the preselected port is the one the box says it will bind', () => {
    expect(storageListenPort('100.110.106.21:18055', 18450)).toBe(18055);
    expect(storageListenPort('[fd00::5]:18055', 18450)).toBe(18055);
    expect(storageListenPort(undefined, 18450)).toBe(18450);
    expect(storageListenPort('garbage', 18450)).toBe(18450);
  });
});
