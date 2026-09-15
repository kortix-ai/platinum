import { expect, test } from 'bun:test';
import { JuicefsHeartbeatMetrics, parseHostHeartbeatBody } from './hosts';

const valid = {
  version: 1,
  commands: 10, commandErrors: 1, commandLatencyMicros: 12,
  metadataOps: 3, metadataErrors: 1, metadataLatencyMicros: 4,
  objectStoreErrors: 0, quotaReconciliations: 2, quotaDrift: 0,
  attachOps: 1, detachOps: 1, snapshotOps: 0, gitOps: 0, recoveryFailures: 0,
  activeAttachments: 2, cacheFreeBytes: 1024, cachePressure: false, mountHealthy: true,
} as const;

const v2Extra = {
  cacheUsedBytes: 1, cacheConfiguredBytes: 2, metadataDbHealthy: true, metadataDbAgeMillis: 1,
  objectStoreHealthy: true, objectStoreAgeMillis: 1, activeClients: 0,
  mountRecoveryAttempts: 0, mountRecoverySuccesses: 0, attachLatencyMicros: 0, attachFailures: 0,
  detachLatencyMicros: 0, detachFailures: 0, snapshotLatencyMicros: 0, snapshotFailures: 0,
  gitLatencyMicros: 0, gitFailures: 0,
} as const;

test('JuiceFS heartbeat telemetry is bounded, exact and has no generic metrics sink', () => {
  expect(JuicefsHeartbeatMetrics.parse(valid)).toEqual(valid);
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, path: '/orgs/tenant-a' })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, activeAttachments: 100_001 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, objectStoreErrors: -1 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, version: 2 })).toThrow();
  expect(JuicefsHeartbeatMetrics.parse({ ...valid, ...v2Extra, version: 2 }).version).toBe(2);
  expect(() => {
    const { metadataLatencyMicros: _missing, ...partial } = valid;
    return JuicefsHeartbeatMetrics.parse(partial);
  }).toThrow();
});

test('bootstrap carrier remains a strict separate v0/v1 signal before any mount exists', async () => {
  const source = await Bun.file(new URL('./hosts.ts', import.meta.url)).text();
  expect(source).toContain('juicefsBootstrapV: z.union([z.literal(0), z.literal(1)]).optional()');
  expect(source).toContain('juicefsBootstrapConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional()');
  expect(source).toContain('function validJuicefsBootstrapCapability');
  expect(source).toContain('upd.juicefsBootstrapV = body.juicefsBootstrapV ?? 0;');
  expect(source).toContain('upd.juicefsBootstrapConfigFingerprint = body.juicefsBootstrapConfigFingerprint ?? null;');
});

// The 2026-09-06 host loss, as a test. A JuiceFS counter is absent at zero on
// every freshly installed host; the strict schema rejected the WHOLE beat with
// a 400; the host stopped beating, aged out to `lost`, and lost every unrelated
// capability and all scheduling with it.
test('an unparseable telemetry block costs the telemetry, never the host', () => {
  const beat = {
    version: 'v1.2.3',
    capacity: { cpu: 8, ramMb: 16384, diskGb: 500 },
    runnerKinds: ['microvm'],
    juicefsVolumeV: 2,
    casTrashV: 1,
  } as Record<string, unknown>;

  // Control: the beat without any telemetry is already good.
  const plain = parseHostHeartbeatBody(beat, 'host_a');
  expect(plain.juicefsVolumeV).toBe(2);
  expect(plain.runnerKinds).toEqual(['microvm']);

  // A JuiceFS metrics block the control plane cannot read — a field it has no
  // parser for is the shape a rolled-forward agent actually produces. Version 3
  // is the trash wire and IS parsed now, so the unknown-future example is 4.
  const withFutureMetrics = { ...beat, juicefsMetrics: { ...valid, version: 4 } };
  const salvaged = parseHostHeartbeatBody(withFutureMetrics, 'host_a');
  expect(salvaged.juicefsVolumeV).toBe(2);           // capability survives
  expect(salvaged.runnerKinds).toEqual(['microvm']);  // scheduling survives
  expect(salvaged.juicefsMetrics).toBeUndefined();    // telemetry reads unavailable

  // ...and nothing else is salvageable, sharedVolumeGatewayMetrics included:
  // its absence is the ROLLBACK signal (the handler clears the stored sample),
  // so a dropped block there would report a downgrade that did not happen.
  expect(() => parseHostHeartbeatBody(
    { ...beat, sharedVolumeGatewayMetrics: { requests: 'many' } }, 'host_a',
  )).toThrow();

  // A capability, a liveness fact or a lifecycle signal we cannot read is
  // likewise a host we must not believe. A capability, a liveness fact or a
  // lifecycle signal we cannot read is a host we must not believe.
  expect(() => parseHostHeartbeatBody({ ...beat, runnerKinds: ['not-a-runner'] }, 'host_a')).toThrow();
  expect(() => parseHostHeartbeatBody({ ...beat, juicefsVolumeV: -1 }, 'host_a')).toThrow();
  expect(() => parseHostHeartbeatBody(
    { ...beat, juicefsMetrics: { ...valid, version: 4 }, runnerKinds: ['not-a-runner'] },
    'host_a',
  )).toThrow();
});


// ---------------------------------------------------------------------------
// v3: the JuiceFS Trash reservoir.
// ---------------------------------------------------------------------------

const v3 = { ...valid, ...v2Extra, version: 3 } as const;

test('a v3 host reports the retained-but-deleted reservoir, unattributed and bounded', () => {
  const parsed = JuicefsHeartbeatMetrics.parse({
    ...v3,
    trashMeasured: true, trashPresent: true,
    trashRetentionDaysDeclared: 1, trashRetentionDaysObserved: 1,
    trashBytes: 3_758_096_384, trashInodes: 4242, trashBuckets: 26,
    trashOldestBucketAgeHours: 25, trashObservationAgeMillis: 61_000,
  });
  expect(parsed.version).toBe(3);
  expect(parsed.version === 3 && parsed.trashBytes).toBe(3_758_096_384);

  // Still no generic sink, and still nothing that could name a tenant. An
  // attribution field would be the wrong shape for a figure that cannot be
  // attributed (see juicefsTrashAttributionVerdict in the host agent).
  expect(() => JuicefsHeartbeatMetrics.parse({ ...v3, trashVolumeId: 'vol_x' })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...v3, trashTopPath: '/orgs/tenant-a' })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...v3, trashBytes: -1 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...v3, trashRetentionDaysDeclared: 4000 })).toThrow();

  // A v1/v2 payload that carried a trash field would be a rolled-back agent
  // sending a shape it does not own. Strict rejection is correct.
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, trashBytes: 1 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, ...v2Extra, version: 2, trashBytes: 1 })).toThrow();
});

test('an absent trash counter is zero, never a rejected heartbeat', () => {
  // The host marshals with omitempty, so every one of these is absent on the
  // wire the moment it is zero. Requiring them is the exact mistake that cost
  // the fleet its heartbeats on 2026-09-06.
  const parsed = JuicefsHeartbeatMetrics.parse({ ...v3, trashMeasured: false });
  expect(parsed.version === 3 && parsed.trashBytes).toBe(0);
  expect(parsed.version === 3 && parsed.trashBuckets).toBe(0);
  expect(parsed.version === 3 && parsed.trashMeasured).toBe(false);
  // ...and an unread live retention stays ABSENT rather than collapsing onto
  // the declared one. A declared retention that was never applied is precisely
  // what the two fields exist to expose.
  expect(parsed.version === 3 && parsed.trashRetentionDaysObserved).toBeUndefined();
  const beat = parseHostHeartbeatBody(
    { version: 'v1.2.3', capacity: { cpu: 8, ramMb: 16384, diskGb: 500 }, juicefsMetrics: { ...v3, trashMeasured: true } },
    'host_a',
  );
  expect(beat.juicefsMetrics?.version).toBe(3);
});

test('v3 is a superset of v2 everywhere it is projected', async () => {
  // A `version === 2` test anywhere downstream silently blanks every v2 field
  // for a v3 host, which would read as a fleet-wide capability regression
  // caused by adding one gauge.
  for (const file of ['./admin.ts', '../server.ts'] as const) {
    const source = await Bun.file(new URL(file, import.meta.url)).text();
    expect(source).not.toContain('metrics.version === 2 ? metrics.');
    expect(source).not.toContain('juicefs?.version === 2 ? juicefs : null');
  }
  const admin = await Bun.file(new URL('./admin.ts', import.meta.url)).text();
  expect(admin).toContain('const v2 = metrics.version === 2 || metrics.version === 3 ? metrics : null;');
  expect(admin).toContain('trash_retention_days_declared');
  expect(admin).toContain('trash_retention_days_observed');
  // Unmeasured must project as null, not as a confident zero.
  expect(admin).toContain('const trashOk = v3 !== null && v3.trashMeasured;');
  expect(admin).toContain('trash_bytes: trashOk ? v3!.trashBytes : null,');
  // The dependency-probe aggregator narrows on the wire version too. Left at
  // `=== 2` it would have blanked the metadata-database and object-storage
  // health rails for the WHOLE fleet the moment hosts rolled to v3.
  const health = await Bun.file(new URL('../juicefsAdminHealth.ts', import.meta.url)).text();
  expect(health).toContain("host.metrics?.version === 2 || host.metrics?.version === 3");
  expect(admin).toContain('host.metrics.wire_version >= 2 ?');
  // The filesystem figure is one shared tree observed by N hosts, never a sum.
  expect(admin).toContain('trashObservers');
  expect(admin).not.toMatch(/trash_bytes[^\n]*reduce/);
  expect(admin).toContain("attribution: 'filesystem-wide: not attributed to an organization or volume, and not billed'");
  const server = await Bun.file(new URL('../server.ts', import.meta.url)).text();
  expect(server).toContain('platinum_juicefs_filesystem_trash_bytes');
  expect(server).toContain('platinum_juicefs_filesystem_trash_retention_days_declared');
  expect(server).toContain('platinum_juicefs_filesystem_trash_retention_days_observed');
  // No trash series may carry an org, volume or path label.
  for (const line of server.split('\n').filter((l) => l.includes('platinum_juicefs_host_trash'))) {
    expect(line).not.toContain('org_id=');
    expect(line).not.toContain('volume_id=');
    expect(line).not.toContain('path=');
  }
});

// `metadataOps` is the agent's own control calls, so every filesystem looked
// equally busy from the control plane no matter what the guests were doing.
// The tenant-op counts close that hole, but only if absent keeps meaning "the
// host's scrape found no reading" — defaulting them to zero would publish a
// counter reset on the beats the measurement was missing, and `rate()` bills a
// reset as a spike the size of the whole accumulated total.
test('tenant-op counts are accepted at every version and absent is never zero', () => {
  const tenant = { clientFuseOps: 4_000_000, clientMetaOps: 900_000, clientObjectRequests: 1_200 } as const;

  expect(JuicefsHeartbeatMetrics.parse({ ...valid, ...tenant })).toMatchObject(tenant);
  expect(JuicefsHeartbeatMetrics.parse({ ...valid, ...v2Extra, ...tenant, version: 2 })).toMatchObject(tenant);

  // Absent stays absent. `in` and not `=== undefined`, because a zod default
  // would satisfy the latter while quietly inventing the zero.
  const scrapeless = JuicefsHeartbeatMetrics.parse(valid) as Record<string, unknown>;
  expect('clientFuseOps' in scrapeless).toBe(false);
  expect('clientMetaOps' in scrapeless).toBe(false);
  expect('clientObjectRequests' in scrapeless).toBe(false);

  // Still an allowlist: the bounds and the no-sink rule hold for these too.
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, clientFuseOps: -1 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, clientFuseOps: 1.5 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, clientMountPath: '/jfs/orgs/tenant-a' })).toThrow();
});
