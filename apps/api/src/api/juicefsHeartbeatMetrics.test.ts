import { expect, test } from 'bun:test';
import { JuicefsHeartbeatMetrics } from './hosts';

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
