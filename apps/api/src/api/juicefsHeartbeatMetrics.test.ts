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

test('JuiceFS heartbeat telemetry is bounded, exact and has no generic metrics sink', () => {
  expect(JuicefsHeartbeatMetrics.parse(valid)).toEqual(valid);
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, path: '/orgs/tenant-a' })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, activeAttachments: 100_001 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, objectStoreErrors: -1 })).toThrow();
  expect(() => JuicefsHeartbeatMetrics.parse({ ...valid, version: 2 })).toThrow();
  expect(JuicefsHeartbeatMetrics.parse({
    ...valid, version: 2,
    cacheUsedBytes: 1, cacheConfiguredBytes: 2, metadataDbHealthy: true, metadataDbAgeMillis: 1,
    objectStoreHealthy: true, objectStoreAgeMillis: 1, activeClients: 0,
    mountRecoveryAttempts: 0, mountRecoverySuccesses: 0, attachLatencyMicros: 0, attachFailures: 0,
    detachLatencyMicros: 0, detachFailures: 0, snapshotLatencyMicros: 0, snapshotFailures: 0,
    gitLatencyMicros: 0, gitFailures: 0,
  }).version).toBe(2);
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
  // parser for is the shape a rolled-forward agent actually produces.
  const withFutureMetrics = { ...beat, juicefsMetrics: { ...valid, version: 3 } };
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
    { ...beat, juicefsMetrics: { ...valid, version: 3 }, runnerKinds: ['not-a-runner'] },
    'host_a',
  )).toThrow();
});
