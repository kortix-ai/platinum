import { afterEach, describe, expect, test } from 'bun:test';
import { CACHE_GRANT_PURPOSE, resetCacheGrantSignerForTest } from '../cacheGrant';
import { cacheNodeEligibleForTopology } from '../cacheTopology';
import {
  CACHE_NODE_CAPACITY_SCHEMA,
  CACHE_NODE_MAX_CAPACITY_BYTES,
  cacheGrantEnrollmentIdentity,
  cacheNodeCapacityCeiling,
  cacheNodeEnrollmentReadiness,
  cacheNodeFault,
  cacheNodeRaiseCeiling,
  cacheNodeShouldServeData,
  cacheNodeStorageGuardIssue,
  deviceMemberIds,
  inventoryDeviceBlockedReason,
  inventoryPlanDevice,
  isMdDeviceByIdPath,
  normalizeCacheEndpoint,
} from './cacheNodes';

const oldGrantKey = process.env.PT_CACHE_GRANT_PRIVATE_KEY;
const oldGrantKid = process.env.PT_CACHE_GRANT_ACTIVE_KID;
const oldPreviousGrantKeys = process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
const oldProduction = process.env.PT_PRODUCTION;

afterEach(() => {
  if (oldGrantKey === undefined) delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
  else process.env.PT_CACHE_GRANT_PRIVATE_KEY = oldGrantKey;
  if (oldGrantKid === undefined) delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
  else process.env.PT_CACHE_GRANT_ACTIVE_KID = oldGrantKid;
  if (oldPreviousGrantKeys === undefined) delete process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
  else process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = oldPreviousGrantKeys;
  if (oldProduction === undefined) delete process.env.PT_PRODUCTION;
  else process.env.PT_PRODUCTION = oldProduction;
  resetCacheGrantSignerForTest();
});

describe('normalizeCacheEndpoint', () => {
  test('canonicalises secure public and private endpoints', () => {
    expect(normalizeCacheEndpoint('https://cache.example.com/')).toBe('https://cache.example.com');
    expect(normalizeCacheEndpoint('https://10.2.3.4:8443')).toBe('https://10.2.3.4:8443');
    expect(normalizeCacheEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeCacheEndpoint('http://[::1]:8080')).toBe('http://[::1]:8080');
  });

  test('rejects secrets and routing material in endpoint configuration', () => {
    expect(() => normalizeCacheEndpoint('https://user:secret@cache.example.com')).toThrow('credentials');
    expect(() => normalizeCacheEndpoint('https://cache.example.com/?token=secret')).toThrow('query');
    expect(() => normalizeCacheEndpoint('https://cache.example.com/v1/data')).toThrow('path');
  });

  test('does not permit cleartext on public, private, link-local, or DNS endpoints', () => {
    expect(() => normalizeCacheEndpoint('http://203.0.113.7:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://10.2.3.4:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://169.254.1.2:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://cache.internal:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://localhost:8080')).toThrow('literal loopback');
  });
});

describe('cacheGrantEnrollmentIdentity', () => {
  test('returns the canonical raw Ed25519 public key and fixed purpose', () => {
    process.env.PT_PRODUCTION = '1';
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 19).toString('base64url');
    const previous = Buffer.alloc(32, 29).toString('base64url');
    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = JSON.stringify([
      { kid: 'prod-2026-07', public_key: previous },
    ]);
    resetCacheGrantSignerForTest();

    const identity = cacheGrantEnrollmentIdentity();
    expect(identity?.data_plane_grant_purpose).toBe(CACHE_GRANT_PURPOSE);
    expect(identity?.data_plane_grant_active_kid).toBe('prod-2026-08');
    expect(identity?.data_plane_grant_public_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(identity?.data_plane_grant_public_keys).toEqual([
      { kid: 'prod-2026-08', public_key: identity!.data_plane_grant_public_key },
      { kid: 'prod-2026-07', public_key: previous },
    ]);
    const decoded = Buffer.from(identity!.data_plane_grant_public_key, 'base64url');
    expect(decoded.byteLength).toBe(32);
    expect(decoded.toString('base64url')).toBe(identity!.data_plane_grant_public_key);
  });

  test('fails closed in production without a configured stable signer', () => {
    process.env.PT_PRODUCTION = '1';
    delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
    delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
    resetCacheGrantSignerForTest();
    expect(cacheGrantEnrollmentIdentity()).toBeNull();
  });

  test('rejects a malformed production signing seed', () => {
    process.env.PT_PRODUCTION = '1';
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = 'not-a-canonical-ed25519-seed';
    resetCacheGrantSignerForTest();
    expect(() => cacheGrantEnrollmentIdentity()).toThrow('decode canonically');
  });
});

describe('cacheNodeEnrollmentReadiness', () => {

  test('uses the explicit 32 TB cache-node ceiling shared with agent and installer', () => {
    expect(CACHE_NODE_MAX_CAPACITY_BYTES).toBe(32_000_000_000_000);
    expect(CACHE_NODE_MAX_CAPACITY_BYTES).toBeGreaterThan(7_680_000_000_000);
    expect(Number.isSafeInteger(CACHE_NODE_MAX_CAPACITY_BYTES)).toBe(true);
    expect(CACHE_NODE_CAPACITY_SCHEMA.safeParse(CACHE_NODE_MAX_CAPACITY_BYTES).success).toBe(true);
    expect(CACHE_NODE_CAPACITY_SCHEMA.safeParse(CACHE_NODE_MAX_CAPACITY_BYTES + 1).success).toBe(false);
  });
  test('keeps a newly enrolled node out of topology until its first heartbeat', () => {
    expect(cacheNodeEnrollmentReadiness()).toEqual({
      state: 'ready',
      lastHeartbeat: null,
    });
  });

  test('the raise ceiling is plan approval\'s 70%-of-free, corrected for what the cache holds', () => {
    // The agent reports FREE bytes, and the cache's own objects are not free —
    // without adding used_bytes back, every raise would be measured against a
    // basis that shrinks as the node fills, and a full node could never grow.
    expect(cacheNodeCapacityCeiling(4_000_000_000, 100_000_000)).toBe(2_870_000_000);
    // At plan-approval time used_bytes is 0, so it is the identical formula.
    expect(cacheNodeCapacityCeiling(1_000, 0)).toBe(Math.floor(1_000 * 0.7));
    expect(cacheNodeCapacityCeiling(0, 0)).toBe(0);
    expect(Number.isInteger(cacheNodeCapacityCeiling(7, 0))).toBe(true);
  });

  test('drain excludes new discovery while preserving already-issued grants', () => {
    // cacheTopology filters strictly to ready; heartbeat serving deliberately
    // remains true during the bounded drain window.
    expect(cacheNodeShouldServeData('ready')).toBe(true);
    expect(cacheNodeEligibleForTopology('ready')).toBe(true);
    expect(cacheNodeShouldServeData('draining')).toBe(true);
    expect(cacheNodeEligibleForTopology('draining')).toBe(false);
    expect(cacheNodeShouldServeData('disabled')).toBe(false);
    expect(cacheNodeEligibleForTopology('disabled')).toBe(false);
    expect(cacheNodeShouldServeData('unknown')).toBe(false);
  });
});

describe('cacheNodeFault', () => {
  const ready = (metadata: Record<string, unknown>, ageMs = 1_000) => ({
    state: 'ready',
    lastHeartbeat: new Date(Date.now() - ageMs),
    metadata,
  });

  test('a healthy, fresh node has no fault', () => {
    expect(cacheNodeFault(ready({ disk_healthy: true }))).toBeNull();
    expect(cacheNodeFault(ready({}))).toBeNull();
  });

  test('a node briefly between beats is not a fault', () => {
    // This is the distinction from `healthy`, which is a 30-second freshness
    // question and goes false during any restart.
    expect(cacheNodeFault(ready({ disk_healthy: true }, 45_000))).toBeNull();
  });

  test('five minutes of silence is stale, and a node that never beat is too', () => {
    expect(cacheNodeFault(ready({ disk_healthy: true }, 5 * 60_000))).toBe('stale');
    expect(cacheNodeFault({ state: 'ready', lastHeartbeat: null, metadata: {} })).toBe('stale');
  });

  test('names each self-reported fault, worst first', () => {
    expect(cacheNodeFault(ready({ storage_guard_error: 'marker missing', disk_healthy: false }))).toBe('storage_guard');
    expect(cacheNodeFault(ready({ disk_healthy: false, serve_refusal: 'budget too big' }))).toBe('disk');
    expect(cacheNodeFault(ready({ serve_refusal: 'budget too big', index_limited_by: 'inodes' }))).toBe('refusing');
    expect(cacheNodeFault(ready({ index_limited_by: 'inodes' }))).toBe('index_limited');
  });

  test('empty strings are not faults', () => {
    expect(cacheNodeFault(ready({ storage_guard_error: '', serve_refusal: '  ', index_limited_by: '' }))).toBeNull();
  });

  test('a node that is not ready has no fault to report', () => {
    // Draining and disabled are deliberate operator states, not incidents.
    for (const state of ['draining', 'disabled', 'registering']) {
      expect(cacheNodeFault({ state, lastHeartbeat: null, metadata: { disk_healthy: false } })).toBeNull();
    }
  });
});

// The box refuses these unconditionally in phase 2, and the admin panel greys
// them out — but the panel is not a security boundary, and until now a
// hand-rolled POST naming the OS disk was approved, audited, and only caught
// once the box had already consumed its one-time token.
describe('inventoryDeviceBlockedReason', () => {
  const disk = (overrides: Record<string, unknown> = {}) => ({
    name: 'nvme1n1', by_id: '/dev/disk/by-id/nvme-SPARE', serial: 'SPARE1',
    wwn: '0x5000000000000abc', model: 'SPARE-NVME', size_bytes: 4_000_787_030_016,
    mounted_at: '', holders: [], is_os_disk: false, ...overrides,
  });

  test('a genuinely spare disk is not blocked', () => {
    expect(inventoryDeviceBlockedReason(disk())).toBeNull();
    // Fields an older installer may not report at all.
    expect(inventoryDeviceBlockedReason({ by_id: '/dev/disk/by-id/nvme-SPARE' })).toBeNull();
  });

  test('the OS disk, a mounted disk and a dm/md member are each refused, and named', () => {
    expect(inventoryDeviceBlockedReason(disk({ is_os_disk: true }))).toBe('is_os_disk');
    expect(inventoryDeviceBlockedReason(disk({ mounted_at: '/boot/efi' }))).toBe('mounted');
    expect(inventoryDeviceBlockedReason(disk({ holders: ['md0'] }))).toBe('has_holders');
    // Whitespace is not a mount point.
    expect(inventoryDeviceBlockedReason(disk({ mounted_at: '   ' }))).toBeNull();
  });

  // Phase 2 refuses a device that already carries a signature — but it refuses
  // it AFTER the one-time token has been consumed, and its
  // --allow-wipe-signatures escape needs a serial typed at an interactive
  // terminal that the systemd oneshot running phase 2 does not have. Every one
  // of those refusals is answerable at approval from the inventory in hand.
  test('a device that already carries a filesystem or partition table is refused at approval', () => {
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'xfs' }))).toBe('has_signature');
    expect(inventoryDeviceBlockedReason(disk({ partition_table: 'gpt' }))).toBe('has_signature');
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4', fs_label: 'somebody-elses' }))).toBe('has_signature');
    // No label reported at all (an installer predating the field) reads as
    // foreign, which is the safe direction to be wrong in.
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4' }))).toBe('has_signature');
    // Blank is still blank.
    expect(inventoryDeviceBlockedReason(disk({ fstype: '', partition_table: '' }))).toBeNull();
  });

  test('a crashed apply of our own is not a foreign signature, because the box re-adopts it', () => {
    // is_our_own_prior_format on the box: ext4 carrying the label THIS plan
    // would use. Refusing it here would make the control plane reject a device
    // phase 2 would have happily re-adopted without reformatting.
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4', fs_label: 'ptcache' }))).toBeNull();
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4', fs_label: 'l2cache' }), 'l2cache')).toBeNull();
    // …but only for the label this plan actually names.
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4', fs_label: 'ptcache' }), 'l2cache')).toBe('has_signature');
    // A partition table on top of it is not something we wrote.
    expect(inventoryDeviceBlockedReason(disk({ fstype: 'ext4', fs_label: 'ptcache', partition_table: 'gpt' }))).toBe('has_signature');
  });

  test('the more fundamental refusals still win over the signature', () => {
    expect(inventoryDeviceBlockedReason(disk({ is_os_disk: true, fstype: 'ext4' }))).toBe('is_os_disk');
    expect(inventoryDeviceBlockedReason(disk({ mounted_at: '/data', fstype: 'ext4' }))).toBe('mounted');
    expect(inventoryDeviceBlockedReason(disk({ holders: ['md0'], fstype: 'ext4' }))).toBe('has_holders');
  });

  test('the plan device is matched on all four identity fields, and returned so it can be judged', () => {
    const spare = disk();
    const inventory = { devices: [disk({ by_id: '/dev/disk/by-id/nvme-OS', is_os_disk: true }), spare] };
    const planFor = (d: any) => ({
      device_by_id: d.by_id, device_serial: d.serial, device_wwn: d.wwn,
      device_size_bytes: d.size_bytes, device_model: d.model,
    });
    expect(inventoryPlanDevice(inventory, planFor(spare))).toBe(spare);
    expect(inventoryDeviceBlockedReason(inventoryPlanDevice(inventory, planFor(inventory.devices[0])))).toBe('is_os_disk');
    // A disk swap that kept the slot path is still a miss.
    expect(inventoryPlanDevice(inventory, { ...planFor(spare), device_serial: 'OTHER' })).toBeNull();
    expect(inventoryPlanDevice(null, planFor(spare))).toBeNull();
  });
});

// Which number a raise is measured against. 70% of free space is the rule for
// a cache sharing a filesystem with the OS; a node that owns its filesystem
// outright — a device the installer formatted for the cache — is bounded by
// that filesystem's size, and nothing else changes.
describe('cacheNodeRaiseCeiling', () => {
  const AVAILABLE = 4_000_000_000;
  const USED = 100_000_000;
  const TOTAL = 8_000_000_000;
  const SHARED_CEILING = 2_870_000_000; // 0.7 * (4 GB free + 100 MB held)

  test('a node that owns its filesystem is bounded by the filesystem size', () => {
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL }, USED,
    )).toEqual({ ceilingBytes: TOTAL, basis: 'filesystem_size' });
    // A mode nobody grants whole-filesystem capacity to is not one.
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'dedicated-directory', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
  });

  // The store will not spend the last min_free_bytes of the filesystem, so a
  // ceiling that ignored the floor would approve a budget the node can only
  // meet by 507ing. The node reports the floor on every beat; an agent that
  // predates it keeps the raw size.
  test('the filesystem-size ceiling leaves the store floor out of the budget', () => {
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL,
        min_free_bytes: 500_000_000 }, USED,
    )).toEqual({ ceilingBytes: TOTAL - 500_000_000, basis: 'filesystem_size' });
    // A floor of zero, or one the agent never reported, is the raw size.
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL,
        min_free_bytes: 0 }, USED,
    )).toEqual({ ceilingBytes: TOTAL, basis: 'filesystem_size' });
    // A floor bigger than the filesystem leaves no capacity rather than a
    // negative ceiling every comparison downstream would read as "unlimited".
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL,
        min_free_bytes: TOTAL * 2 }, USED,
    )).toEqual({ ceilingBytes: 0, basis: 'filesystem_size' });
  });

  test('a shared directory keeps 70% of free space, whatever else it reports', () => {
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'directory', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
    // No storage_mode at all: an unmanaged install, or a node registered
    // before the field existed.
    expect(cacheNodeRaiseCeiling(
      { filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: TOTAL }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
  });

  test('an agent that does not report a filesystem size falls back rather than guessing', () => {
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
    // A zero or nonsense size is not a ceiling either.
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: 0 }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
    expect(cacheNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_available_bytes: AVAILABLE, filesystem_total_bytes: '8000000000' }, USED,
    )).toEqual({ ceilingBytes: SHARED_CEILING, basis: 'available_fraction' });
  });

  test('with no usable telemetry at all there is no ceiling, and the caller must refuse', () => {
    expect(cacheNodeRaiseCeiling({}, USED)).toBeNull();
    expect(cacheNodeRaiseCeiling({ storage_mode: 'device' }, USED)).toBeNull();
    expect(cacheNodeRaiseCeiling({ filesystem_available_bytes: Number.NaN }, USED)).toBeNull();
  });
});

// A node sized to a whole filesystem must be re-proving, on every heartbeat,
// that the filesystem under it is still its own. The failure this closes is
// not the guard reporting a problem — that case was always visible — it is the
// guard not running at all, which deleting one line from cache-agent.env does
// silently while whole-filesystem capacity stays in force.
describe('cacheNodeStorageGuardIssue', () => {
  const armed = { storage_guard_mount: '/var/platinum/cache' };

  test('a device node with an armed, passing guard serves', () => {
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'device' }, armed)).toBeNull();
  });

  test('a device node whose beat carries no guard mount is refused, with a reason', () => {
    const issue = cacheNodeStorageGuardIssue({ storage_mode: 'device' }, {});
    expect(issue).toContain('not armed');
    expect(issue).toContain('PT_CACHE_STORAGE_GUARD_MOUNT');
    // An empty string is the same absence as no field at all.
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'device' }, { storage_guard_mount: '' })).toBe(issue);
  });

  test('a reported guard failure is surfaced verbatim', () => {
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'device' }, {
      ...armed, storage_guard_error: '/srv resolves to the same filesystem',
    })).toBe('/srv resolves to the same filesystem');
    // …and it wins even on a node the mode check would have passed.
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'directory' }, {
      storage_guard_error: 'marker is gone',
    })).toBe('marker is gone');
  });

  test('a shared-directory node is untouched: it never claimed a whole filesystem', () => {
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'directory' }, {})).toBeNull();
    // An unmanaged install, or a node registered before storage_mode existed.
    expect(cacheNodeStorageGuardIssue({}, {})).toBeNull();
    expect(cacheNodeStorageGuardIssue({ storage_mode: 'dedicated-directory' }, {})).toBeNull();
  });
});

// An operator's whole md array as a device target. The property device mode
// needs — "this filesystem is the cache's alone" — is true by construction
// here, because the installer formats a device it verified itself. What the
// control plane has to get right is identity: WHICH array, and made of WHAT.
describe('md device targets', () => {
  const mdUuid = '/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d';
  const mdRow = (overrides: Record<string, unknown> = {}) => ({
    name: 'md1', kind: 'md', by_id: mdUuid, serial: '', wwn: '', model: '',
    size_bytes: 2_999_000_000_000, mounted_at: '', holders: [], is_os_disk: false,
    members: [
      { name: 'nvme0n1p2', parent_disk: 'nvme0n1', parent_serial: 'NVMESERIAL1', id: 'NVMESERIAL1' },
      { name: 'nvme1n1p2', parent_disk: 'nvme1n1', parent_serial: 'NVMESERIAL2', id: 'NVMESERIAL2' },
    ],
    ...overrides,
  });
  const mdPlan = (overrides: Record<string, unknown> = {}) => ({
    device_by_id: mdUuid, device_serial: '', device_wwn: '', device_model: '',
    device_size_bytes: 2_999_000_000_000,
    device_members: ['NVMESERIAL1', 'NVMESERIAL2'],
    ...overrides,
  });

  test('only an md- by-id path may carry empty identity fields', () => {
    expect(isMdDeviceByIdPath(mdUuid)).toBe(true);
    expect(isMdDeviceByIdPath('/dev/disk/by-id/md-name-testbox:1')).toBe(true);
    expect(isMdDeviceByIdPath('/dev/disk/by-id/nvme-SPARE')).toBe(false);
  });

  test('member ids canonicalise to one string both sides can compare verbatim', () => {
    expect(deviceMemberIds(mdRow().members)).toBe('NVMESERIAL1,NVMESERIAL2');
    // Order and duplicates cannot change the answer.
    expect(deviceMemberIds([
      { id: 'NVMESERIAL2' }, { id: 'NVMESERIAL1' }, { id: 'NVMESERIAL2' }, { id: '' },
    ])).toBe('NVMESERIAL1,NVMESERIAL2');
    // A member that is a whole device rather than a partition — and every loop
    // device — has no disk serial, and the box identifies it by kernel name
    // instead. An installer that predates the field reports neither.
    expect(deviceMemberIds([
      { name: 'loop1', parent_disk: '', parent_serial: '', id: 'loop1' },
      { name: 'loop0', parent_disk: '', parent_serial: '', id: 'loop0' },
    ])).toBe('loop0,loop1');
    expect(deviceMemberIds([
      { name: 'nvme0n1p2', parent_disk: 'nvme0n1', parent_serial: 'NVMESERIAL1' },
    ])).toBe('NVMESERIAL1');
    expect(deviceMemberIds(undefined)).toBe('');
    expect(deviceMemberIds([])).toBe('');
  });

  test('an md plan matches its array on UUID, size and physical members', () => {
    const inventory = { devices: [mdRow()] };
    expect(inventoryPlanDevice(inventory, mdPlan())).toBeTruthy();
    // Member order in the request cannot matter…
    expect(inventoryPlanDevice(inventory, mdPlan({ device_members: ['NVMESERIAL2', 'NVMESERIAL1'] }))).toBeTruthy();
    // …but WHICH disks it is made of does. A member swapped between inventory
    // and approval is a different array in every way that matters.
    expect(inventoryPlanDevice(inventory, mdPlan({ device_members: ['NVMESERIAL1', 'NVMESERIAL9'] }))).toBeNull();
    expect(inventoryPlanDevice(inventory, mdPlan({ device_members: ['NVMESERIAL1'] }))).toBeNull();
    expect(inventoryPlanDevice(inventory, mdPlan({ device_members: undefined }))).toBeNull();
    // And a different array with the same members is still a different array.
    expect(inventoryPlanDevice(inventory, mdPlan({ device_by_id: '/dev/disk/by-id/md-uuid-0000' }))).toBeNull();
  });

  test('an md array that is the OS mirror is blocked by the inventory it reported', () => {
    expect(inventoryDeviceBlockedReason(mdRow({ is_os_disk: true }))).toBe('is_os_disk');
    expect(inventoryDeviceBlockedReason(mdRow({ mounted_at: '/' }))).toBe('mounted');
    expect(inventoryDeviceBlockedReason(mdRow({ holders: ['md9'] }))).toBe('has_holders');
    expect(inventoryDeviceBlockedReason(mdRow())).toBeNull();
  });

  // The same reason, on the target it was written for. A reinstall that leaves
  // a signature on the array is the likely case, and `wipefs -a /dev/md1` is a
  // one-line fix the operator should be told about BEFORE they burn a token.
  test('an array left carrying a signature by a reinstall is refused at approval', () => {
    expect(inventoryDeviceBlockedReason(mdRow({ fstype: 'ext4', fs_label: 'old-data' }))).toBe('has_signature');
    expect(inventoryDeviceBlockedReason(mdRow({ partition_table: 'gpt' }))).toBe('has_signature');
    // A prior apply of ours on the same array is still re-adoptable.
    expect(inventoryDeviceBlockedReason(mdRow({ fstype: 'ext4', fs_label: 'ptcache' }))).toBeNull();
  });

  // An array whose recorded homehost is another box does not auto-assemble
  // after a rename or a reimage. A node sized to a whole filesystem would come
  // back one boot later to a bare directory on the root disk — the exact
  // failure the storage guard exists to catch, and one that is avoidable
  // before anything is formatted.
  test('an array assembled under a foreign homehost is refused at approval', () => {
    expect(inventoryDeviceBlockedReason(mdRow({ foreign_homehost: true }))).toBe('foreign_homehost');
    expect(inventoryDeviceBlockedReason(mdRow({ foreign_homehost: false }))).toBeNull();
    // An installer predating the field reports nothing, and nothing is not a
    // refusal — the box's own guards remain the authority.
    expect(inventoryDeviceBlockedReason(mdRow())).toBeNull();
    // A whole disk has no homehost to be foreign.
    expect(inventoryDeviceBlockedReason({ by_id: '/dev/disk/by-id/nvme-SPARE' })).toBeNull();
  });

  test('a whole disk still matches on all four identity fields, unchanged', () => {
    const disk = {
      name: 'nvme2n1', kind: 'disk', by_id: '/dev/disk/by-id/nvme-SPARE', serial: 'SPARE1',
      wwn: '0x5000abc', model: 'SPARE-NVME', size_bytes: 4_000_787_030_016, members: [],
    };
    const planFor = (d: any) => ({
      device_by_id: d.by_id, device_serial: d.serial, device_wwn: d.wwn,
      device_size_bytes: d.size_bytes, device_model: d.model,
    });
    expect(inventoryPlanDevice({ devices: [disk] }, planFor(disk))).toBe(disk);
    expect(inventoryPlanDevice({ devices: [disk] }, { ...planFor(disk), device_serial: 'OTHER' })).toBeNull();
    // A row from an installer that predates md targets reports no members at
    // all, and a disk plan carries none either.
    const { members, ...legacy } = disk;
    expect(inventoryPlanDevice({ devices: [legacy] }, planFor(legacy))).toBe(legacy);
  });
});
