// Pure guards from the storage-node enrollment path. No database, no server —
// every one of these is a decision the plan-approval route makes from data
// already in hand, and each of them exists because making it LATER means a
// consumed one-time token and a box stuck half-installed.

import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_STORAGE_FILESYSTEM_LABEL,
  classifyEndpointHost,
  deviceMemberIds,
  effectiveEndpointPort,
  endpointPlanIssue,
  isTailnetEndpoint,
  inventoryDeviceBlockedReason,
  inventoryPlanDevice,
  isMdDeviceByIdPath,
  normalizeStorageEndpoint,
  pendingEnrollmentState,
  storageNodeCapacityCeiling,
  storageNodeEnrollmentReadiness,
  storageNodeFault,
  storageNodeRaiseCeiling,
  storageNodeUpstreamCoordinates,
} from './storageNodes';

describe('normalizeStorageEndpoint', () => {
  test('canonicalises scheme + host and drops nothing else in', () => {
    expect(normalizeStorageEndpoint('https://10.0.0.5:9443/')).toBe('https://10.0.0.5:9443');
    expect(normalizeStorageEndpoint('HTTPS://10.0.0.5')).toBe('https://10.0.0.5');
  });

  test('an endpoint is configuration, never a secret container', () => {
    expect(() => normalizeStorageEndpoint('https://u:p@10.0.0.5')).toThrow(/credentials/);
    expect(() => normalizeStorageEndpoint('https://10.0.0.5?token=x')).toThrow(/query/);
    expect(() => normalizeStorageEndpoint('https://10.0.0.5#frag')).toThrow(/query|fragment/);
    expect(() => normalizeStorageEndpoint('https://10.0.0.5/path')).toThrow(/path/);
  });

  test('plain HTTP is allowed only on a literal loopback IP', () => {
    expect(normalizeStorageEndpoint('http://127.0.0.1:9443')).toBe('http://127.0.0.1:9443');
    expect(normalizeStorageEndpoint('http://[::1]:9443')).toBe('http://[::1]:9443');
    // A private network is still a network.
    expect(() => normalizeStorageEndpoint('http://10.0.0.5:9443')).toThrow(/loopback/);
    // ...and 'localhost' is a name, which is not a literal loopback IP.
    expect(() => normalizeStorageEndpoint('http://localhost:9443')).toThrow(/loopback/);
  });

  test('a non-http scheme is refused outright', () => {
    expect(() => normalizeStorageEndpoint('ftp://10.0.0.5')).toThrow(/http/);
    expect(() => normalizeStorageEndpoint('10.0.0.5:9443')).toThrow();
  });
});

describe('classifyEndpointHost', () => {
  test('accepts exactly the address classes the installer will bind', () => {
    expect(classifyEndpointHost('https://10.1.2.3:9443')).toBe('private');
    expect(classifyEndpointHost('https://192.168.1.1:9443')).toBe('private');
    expect(classifyEndpointHost('https://172.16.0.1:9443')).toBe('private');
    expect(classifyEndpointHost('https://172.31.255.255:9443')).toBe('private');
    expect(classifyEndpointHost('https://[fd00::1]:9443')).toBe('private');
    expect(classifyEndpointHost('https://[fc00::1]:9443')).toBe('private');
  });

  test('loopback is its own answer, so the refusal can say which mistake it was', () => {
    expect(classifyEndpointHost('http://127.0.0.1:9443')).toBe('loopback');
    expect(classifyEndpointHost('http://[::1]:9443')).toBe('loopback');
  });

  // 100.64.0.0/10 is where this fleet's private path actually lives. The
  // installer does not merely tolerate a tailnet address, it PREFERS one: with
  // no --listen it discovers the box's 100.64/10 NIC and binds that. Refusing
  // the range here made every managed enrollment on a tailnet-only fleet
  // unapprovable.
  test('the tailnet range is approvable, because it is what the box binds', () => {
    expect(classifyEndpointHost('https://100.64.0.1:18450')).toBe('private');
    expect(classifyEndpointHost('https://100.110.106.21:18450')).toBe('private');
    expect(classifyEndpointHost('https://100.127.255.255:18450')).toBe('private');
    // Tailscale's IPv6 ULA prefix falls out of the fd00::/8 branch.
    expect(classifyEndpointHost('https://[fd7a:115c:a1e0::1]:18450')).toBe('private');
    // The bounds: 100.63 and 100.128 are ordinary public space.
    expect(classifyEndpointHost('https://100.63.255.255:18450')).toBe('other');
    expect(classifyEndpointHost('https://100.128.0.0:18450')).toBe('other');
  });

  test('a public address is refused — this is the common mistake', () => {
    // A stock cloud box reports its public NIC, and it is perfectly pickable
    // in the panel. The installer binds it on no account.
    expect(classifyEndpointHost('https://51.159.203.248:9443')).toBe('other');
    expect(classifyEndpointHost('https://172.15.0.1:9443')).toBe('other');
    expect(classifyEndpointHost('https://172.32.0.1:9443')).toBe('other');
    expect(classifyEndpointHost('https://[2001:db8::1]:9443')).toBe('other');
  });

  test('ULA is checked on the leading byte, not a textual fc*/fd* glob', () => {
    // `fc0::1` matches an `fc*` glob and is NOT a ULA address.
    expect(classifyEndpointHost('https://[fc0::1]:9443')).toBe('other');
    expect(classifyEndpointHost('https://[fe80::1]:9443')).toBe('other');
  });

  test('a DNS name is not something the box can bind', () => {
    expect(classifyEndpointHost('https://storage.internal:9443')).toBe('other');
  });
});

describe('isTailnetEndpoint', () => {
  test('the tailnet is 100.64.0.0/10 and fd7a:115c:a1e0::/48, and nothing else', () => {
    expect(isTailnetEndpoint('https://100.64.0.1:18450')).toBe(true);
    expect(isTailnetEndpoint('https://100.110.106.21:18450')).toBe(true);
    expect(isTailnetEndpoint('https://100.127.255.255:18450')).toBe(true);
    expect(isTailnetEndpoint('https://[fd7a:115c:a1e0::1]:18450')).toBe(true);
    // Bindable and private, but not a network every host in the fleet is on.
    expect(isTailnetEndpoint('https://10.42.0.15:9443')).toBe(false);
    expect(isTailnetEndpoint('https://192.168.1.1:9443')).toBe(false);
    expect(isTailnetEndpoint('https://172.16.0.1:9443')).toBe(false);
    expect(isTailnetEndpoint('https://[fd00::1]:9443')).toBe(false);
    // Adjacent to the range on both sides.
    expect(isTailnetEndpoint('https://100.63.255.255:18450')).toBe(false);
    expect(isTailnetEndpoint('https://100.128.0.0:18450')).toBe(false);
    expect(isTailnetEndpoint('https://storage.internal:9443')).toBe(false);
  });
});

// The endpoint is frozen at approval — it is in the node certificate's SAN and
// PATCH refuses to change it — so an unroutable pick costs a re-enrollment.
describe('endpointPlanIssue', () => {
  test('a tailnet endpoint needs no acknowledgement', () => {
    expect(endpointPlanIssue('https://100.110.106.21:18450', false)).toBeNull();
  });

  test('a LAN-only endpoint is refused unless the plan acknowledges it', () => {
    expect(endpointPlanIssue('https://10.42.0.15:9443', false)).toBe('endpoint_not_tailnet');
    expect(endpointPlanIssue('https://10.42.0.15:9443', true)).toBeNull();
    expect(endpointPlanIssue('https://[fd00::1]:9443', false)).toBe('endpoint_not_tailnet');
  });

  test('the flag does not widen anything the box would refuse to bind', () => {
    for (const allow of [false, true]) {
      expect(endpointPlanIssue('http://127.0.0.1:9443', allow)).toBe('endpoint_loopback');
      expect(endpointPlanIssue('https://51.159.203.248:9443', allow)).toBe('endpoint_not_private');
      expect(endpointPlanIssue('https://storage.internal:9443', allow)).toBe('endpoint_not_private');
    }
  });
});

// The coordinates a node PINS ITSELF to. Getting them from the wrong store is
// not a degraded node, it is a node that refuses every request it is sent.
describe('storageNodeUpstreamCoordinates', () => {
  const OWNED = [
    'PT_STORAGE_NODE_UPSTREAM_ENDPOINT', 'PT_STORAGE_NODE_UPSTREAM_REGION',
    'PT_STORAGE_NODE_UPSTREAM_BUCKET', 'PT_STORAGE_NODE_UPSTREAM_PREFIX',
    'PT_JUICEFS_ENVIRONMENT', 'PT_JUICEFS_S3_ENDPOINT', 'PT_JUICEFS_S3_REGION',
    'PT_JUICEFS_S3_BUCKET', 'PT_JUICEFS_FILESYSTEM_NAME',
    'PT_S3_ENDPOINT', 'PT_S3_REGION', 'PT_S3_BUCKET', 'PT_S3_PREFIX',
  ];
  function withEnv<T>(env: Record<string, string>, fn: () => T): T {
    const saved = new Map(OWNED.map((k) => [k, process.env[k]]));
    for (const k of OWNED) delete process.env[k];
    Object.assign(process.env, env);
    try { return fn(); } finally {
      for (const k of OWNED) delete process.env[k];
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
    }
  }
  const CAS = {
    PT_S3_ENDPOINT: 's3.fr-par.scw.cloud', PT_S3_REGION: 'fr-par',
    PT_S3_BUCKET: 'platinum-cas', PT_S3_PREFIX: 'local',
  };
  const JFS = {
    PT_JUICEFS_ENVIRONMENT: 'development',
    PT_JUICEFS_S3_ENDPOINT: 'https://s3.fr-par.scw.cloud', PT_JUICEFS_S3_REGION: 'fr-par',
    PT_JUICEFS_S3_BUCKET: 'platinum-juicefs', PT_JUICEFS_FILESYSTEM_NAME: 'pt-dev-fs',
  };

  test('1. an explicit PT_STORAGE_NODE_UPSTREAM_* trio wins over everything', () => {
    expect(withEnv({
      ...CAS, ...JFS,
      PT_STORAGE_NODE_UPSTREAM_ENDPOINT: 'https://s3.nl-ams.scw.cloud',
      PT_STORAGE_NODE_UPSTREAM_REGION: 'nl-ams',
      PT_STORAGE_NODE_UPSTREAM_BUCKET: 'explicit-bucket',
      PT_STORAGE_NODE_UPSTREAM_PREFIX: '/explicit-prefix/',
    }, storageNodeUpstreamCoordinates)).toEqual({
      endpoint: 'https://s3.nl-ams.scw.cloud', region: 'nl-ams',
      bucket: 'explicit-bucket', prefix: 'explicit-prefix',
    });
  });

  test('1b. a PARTIAL explicit trio resolves to nothing rather than completing itself', () => {
    expect(withEnv({
      ...CAS, ...JFS, PT_STORAGE_NODE_UPSTREAM_BUCKET: 'explicit-bucket',
    }, storageNodeUpstreamCoordinates)).toBeNull();
  });

  test('2. otherwise the JuiceFS store, with the FILESYSTEM NAME as the prefix', () => {
    expect(withEnv({ ...CAS, ...JFS }, storageNodeUpstreamCoordinates)).toEqual({
      endpoint: 'https://s3.fr-par.scw.cloud', region: 'fr-par',
      bucket: 'platinum-juicefs', prefix: 'pt-dev-fs',
    });
  });

  test('2b. a bare JuiceFS endpoint is normalised to https, never left plaintext', () => {
    expect(withEnv({ ...JFS, PT_JUICEFS_S3_ENDPOINT: 's3.fr-par.scw.cloud' }, storageNodeUpstreamCoordinates)?.endpoint)
      .toBe('https://s3.fr-par.scw.cloud');
    expect(withEnv({ ...JFS, PT_JUICEFS_S3_ENDPOINT: 'http://s3.fr-par.scw.cloud' }, storageNodeUpstreamCoordinates))
      .toBeNull();
  });

  test('3. with no upstream configured it is null — PT_S3_* is the CAS store and is never borrowed', () => {
    expect(withEnv(CAS, storageNodeUpstreamCoordinates)).toBeNull();
    // JuiceFS configured but incomplete is still nothing, not a half-pin.
    expect(withEnv({ ...CAS, ...JFS, PT_JUICEFS_FILESYSTEM_NAME: '' }, storageNodeUpstreamCoordinates)).toBeNull();
    // ...and a JuiceFS store on a deployment with no JuiceFS lane is nothing.
    expect(withEnv({ ...CAS, ...JFS, PT_JUICEFS_ENVIRONMENT: '' }, storageNodeUpstreamCoordinates)).toBeNull();
  });
});

describe('effectiveEndpointPort', () => {
  test('an endpoint with no port is a 443 listener, not an unspecified one', () => {
    expect(effectiveEndpointPort('https://10.0.0.5')).toBe(443);
    expect(effectiveEndpointPort('http://127.0.0.1')).toBe(80);
    expect(effectiveEndpointPort('https://10.0.0.5:9443')).toBe(9443);
  });
});

describe('device fingerprinting', () => {
  const device = {
    name: 'nvme1n1', by_id: '/dev/disk/by-id/nvme-SAMSUNG_X_S1', serial: 'S1', wwn: 'w1',
    model: 'SAMSUNG_X', size_bytes: 8_000_000_000_000,
  };
  const plan = {
    device_by_id: device.by_id, device_serial: 'S1', device_wwn: 'w1',
    device_size_bytes: device.size_bytes, device_model: 'SAMSUNG_X',
  };

  test('matches only a device the box actually reported', () => {
    expect(inventoryPlanDevice({ devices: [device] }, plan)).toEqual(device);
    expect(inventoryPlanDevice({ devices: [] }, plan)).toBeNull();
    expect(inventoryPlanDevice({}, plan)).toBeNull();
  });

  test('a by-id match alone is not enough — a swap keeping the slot path is a miss', () => {
    for (const changed of [
      { serial: 'S2' }, { wwn: 'w2' }, { model: 'OTHER' }, { size_bytes: 4_000_000_000_000 },
    ]) {
      expect(inventoryPlanDevice({ devices: [{ ...device, ...changed }] }, plan)).toBeNull();
    }
  });

  test('an md array is pinned by what it is made of, member order irrelevant', () => {
    const md = {
      name: 'md0', by_id: '/dev/disk/by-id/md-uuid-abc', serial: '', wwn: '', model: '',
      size_bytes: 16_000_000_000_000,
      members: [{ name: 'nvme0n1', parent_disk: 'nvme0n1', parent_serial: 'A', id: 'A' },
                { name: 'nvme1n1', parent_disk: 'nvme1n1', parent_serial: 'B', id: 'B' }],
    };
    const mdPlan = {
      device_by_id: md.by_id, device_serial: '', device_wwn: '', device_model: '',
      device_size_bytes: md.size_bytes, device_members: ['B', 'A'],
    };
    expect(inventoryPlanDevice({ devices: [md] }, mdPlan)).toEqual(md);
    // One member swapped between inventory and approval is a miss.
    const swapped = { ...md, members: [...md.members.slice(0, 1), { name: 'x', parent_disk: 'x', parent_serial: 'C', id: 'C' }] };
    expect(inventoryPlanDevice({ devices: [swapped] }, mdPlan)).toBeNull();
  });

  test('member ids are canonicalised: sorted, de-duped, fallbacks honoured', () => {
    expect(deviceMemberIds([{ id: 'b' }, { id: 'a' }, { id: 'a' }])).toBe('a,b');
    expect(deviceMemberIds([{ parent_serial: 'z' }, { name: 'y' }])).toBe('y,z');
    expect(deviceMemberIds(undefined)).toBe('');
    expect(deviceMemberIds('not-an-array')).toBe('');
  });

  test('md targets are recognised by their by-id prefix', () => {
    expect(isMdDeviceByIdPath('/dev/disk/by-id/md-uuid-abc')).toBe(true);
    expect(isMdDeviceByIdPath('/dev/disk/by-id/nvme-X_S1')).toBe(false);
  });
});

describe('inventoryDeviceBlockedReason', () => {
  test('refuses a device the box would refuse, at approval time instead of after', () => {
    expect(inventoryDeviceBlockedReason({ is_os_disk: true })).toBe('is_os_disk');
    expect(inventoryDeviceBlockedReason({ mounted_at: '/data' })).toBe('mounted');
    expect(inventoryDeviceBlockedReason({ holders: ['dm-0'] })).toBe('has_holders');
    expect(inventoryDeviceBlockedReason({ foreign_homehost: true })).toBe('foreign_homehost');
    expect(inventoryDeviceBlockedReason({ fstype: 'xfs' })).toBe('has_signature');
    expect(inventoryDeviceBlockedReason({ partition_table: 'gpt' })).toBe('has_signature');
  });

  test('a blank device is usable', () => {
    expect(inventoryDeviceBlockedReason({ name: 'nvme1n1', mounted_at: '', holders: [] })).toBeNull();
  });

  test('our own crashed apply is re-adopted, not refused', () => {
    // Refusing this would make the control plane reject a device the box would
    // have accepted — a worse bug than the one the check exists to prevent.
    expect(inventoryDeviceBlockedReason({ fstype: 'ext4', fs_label: DEFAULT_STORAGE_FILESYSTEM_LABEL })).toBeNull();
    expect(inventoryDeviceBlockedReason({ fstype: 'ext4', fs_label: 'mine' }, 'mine')).toBeNull();
    // A different label, or a partition table on top, is somebody else's.
    expect(inventoryDeviceBlockedReason({ fstype: 'ext4', fs_label: 'otherlabel' })).toBe('has_signature');
    expect(inventoryDeviceBlockedReason({ fstype: 'ext4', fs_label: DEFAULT_STORAGE_FILESYSTEM_LABEL, partition_table: 'gpt' }))
      .toBe('has_signature');
  });

  test('the OS disk wins over every other reason', () => {
    expect(inventoryDeviceBlockedReason({ is_os_disk: true, fstype: 'xfs', holders: ['dm-0'] })).toBe('is_os_disk');
  });
});

describe('pendingEnrollmentState', () => {
  test('walks the discovery stages in order', () => {
    expect(pendingEnrollmentState({ inventory: null, plan: null, installFailed: false })).toBe('awaiting_inventory');
    expect(pendingEnrollmentState({ inventory: {}, plan: null, installFailed: false })).toBe('awaiting_plan');
    expect(pendingEnrollmentState({ inventory: {}, plan: {}, installFailed: false })).toBe('installing');
  });

  test('a reported failure wins at every stage', () => {
    // A box can fail after a plan was approved, and the panel needs that
    // surfaced over "installing" forever.
    expect(pendingEnrollmentState({ inventory: {}, plan: {}, installFailed: true })).toBe('failed');
    expect(pendingEnrollmentState({ inventory: null, plan: null, installFailed: true })).toBe('failed');
  });
});

describe('enrollment readiness', () => {
  test('a registered node JOINS; it has not proven it can serve', () => {
    // The one place this subsystem deliberately does not mirror the cache
    // fleet — see the function's own comment.
    expect(storageNodeEnrollmentReadiness()).toEqual({ state: 'joining', lastHeartbeat: null });
  });
});

describe('storageNodeFault', () => {
  const fresh = new Date(Date.now() - 1_000);

  test('a node that is not serving has no fault to report', () => {
    expect(storageNodeFault({ state: 'disabled', lastHeartbeat: null, metadata: {} })).toBeNull();
    expect(storageNodeFault({ state: 'joining', lastHeartbeat: null, metadata: {} })).toBeNull();
  });

  test('silence outranks everything a stale beat still claims', () => {
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: null, metadata: { disk_healthy: false } })).toBe('stale');
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: new Date(Date.now() - 6 * 60_000), metadata: {} })).toBe('stale');
  });

  test('faults are ordered by what an operator should act on first', () => {
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: fresh, metadata: { storage_guard_error: 'x', disk_healthy: false } })).toBe('storage_guard');
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: fresh, metadata: { disk_healthy: false, service_healthy: false } })).toBe('disk');
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: fresh, metadata: { service_healthy: false } })).toBe('service');
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: fresh, metadata: { serve_refusal: 'budget' } })).toBe('refusing');
    expect(storageNodeFault({ state: 'degraded', lastHeartbeat: fresh, metadata: {} })).toBe('degraded');
    expect(storageNodeFault({ state: 'ready', lastHeartbeat: fresh, metadata: {} })).toBeNull();
  });
});

describe('capacity raise ceiling', () => {
  test('a node that owns its filesystem is bounded by its SIZE, less the floor it will not spend', () => {
    const ceiling = storageNodeRaiseCeiling(
      { storage_mode: 'device', filesystem_total_bytes: 1000, min_free_bytes: 100 }, 0,
    );
    expect(ceiling).toEqual({ ceilingBytes: 900, basis: 'filesystem_size' });
  });

  test('an agent that predates min_free_bytes keeps the behaviour it had', () => {
    expect(storageNodeRaiseCeiling({ storage_mode: 'device', filesystem_total_bytes: 1000 }, 0))
      .toEqual({ ceilingBytes: 1000, basis: 'filesystem_size' });
  });

  test('a shared filesystem keeps the 70%-of-free rule, corrected for what is already held', () => {
    expect(storageNodeRaiseCeiling({ storage_mode: 'directory', filesystem_available_bytes: 800 }, 200))
      .toEqual({ ceilingBytes: storageNodeCapacityCeiling(800, 200), basis: 'available_fraction' });
    expect(storageNodeCapacityCeiling(800, 200)).toBe(700);
  });

  test('no usable telemetry means no ceiling — the caller must refuse, not guess', () => {
    expect(storageNodeRaiseCeiling({}, 0)).toBeNull();
    expect(storageNodeRaiseCeiling({ storage_mode: 'device' }, 0)).toBeNull();
    expect(storageNodeRaiseCeiling({ filesystem_available_bytes: 'lots' as any }, 0)).toBeNull();
  });
});
