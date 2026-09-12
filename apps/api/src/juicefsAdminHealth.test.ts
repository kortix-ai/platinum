import { expect, test } from 'bun:test';
import { aggregateJuicefsDependencyProbe, freshJuicefsV2Metrics } from './juicefsAdminHealth';

const v2 = {
  version: 2 as const,
  commands: 0, commandErrors: 0, commandLatencyMicros: 0,
  metadataOps: 0, metadataErrors: 0, metadataLatencyMicros: 0,
  objectStoreErrors: 0, quotaReconciliations: 0, quotaDrift: 0,
  attachOps: 0, detachOps: 0, snapshotOps: 0, gitOps: 0, recoveryFailures: 0,
  activeAttachments: 0, cacheFreeBytes: 1, cachePressure: false, mountHealthy: true,
  cacheUsedBytes: 1, cacheConfiguredBytes: 2, metadataDbHealthy: true, metadataDbAgeMillis: 10,
  objectStoreHealthy: true, objectStoreAgeMillis: 10, activeClients: 0,
  mountRecoveryAttempts: 0, mountRecoverySuccesses: 0, attachLatencyMicros: 0, attachFailures: 0,
  detachLatencyMicros: 0, detachFailures: 0, snapshotLatencyMicros: 0, snapshotFailures: 0,
  gitLatencyMicros: 0, gitFailures: 0,
};

test('Admin dependency health ignores stale heartbeats and stale unknown probes', () => {
  const staleOnly = freshJuicefsV2Metrics([{ heartbeatAgeS: 61, metricsAgeS: 1, metrics: v2 }]);
  expect(aggregateJuicefsDependencyProbe(staleOnly, 'metadataDbHealthy', 'metadataDbAgeMillis')).toEqual({ status: 'unavailable', age_ms: null });
  const unknown = freshJuicefsV2Metrics([{ heartbeatAgeS: 1, metricsAgeS: 1, metrics: { ...v2, objectStoreHealthy: false, objectStoreAgeMillis: 60_001 } }]);
  expect(aggregateJuicefsDependencyProbe(unknown, 'objectStoreHealthy', 'objectStoreAgeMillis')).toEqual({ status: 'unavailable', age_ms: null });
  const mixed = freshJuicefsV2Metrics([
    { heartbeatAgeS: 61, metricsAgeS: 1, metrics: { ...v2, metadataDbHealthy: false } },
    { heartbeatAgeS: 1, metricsAgeS: 1, metrics: { ...v2, metadataDbAgeMillis: 42 } },
  ]);
  expect(aggregateJuicefsDependencyProbe(mixed, 'metadataDbHealthy', 'metadataDbAgeMillis')).toEqual({ status: 'healthy', age_ms: 42 });
  const degraded = freshJuicefsV2Metrics([{ heartbeatAgeS: 1, metricsAgeS: 1, metrics: { ...v2, metadataDbHealthy: false, metadataDbAgeMillis: 5 } }]);
  expect(aggregateJuicefsDependencyProbe(degraded, 'metadataDbHealthy', 'metadataDbAgeMillis')).toEqual({ status: 'degraded', age_ms: null });
});
