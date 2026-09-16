// Pure, CP-safe JuiceFS Admin health projection helpers. These deliberately
// consume only strict aggregate heartbeat telemetry—not raw host metadata—so
// tests can prove stale/unknown probes remain unavailable.

import type { JuicefsHeartbeatMetric } from './api/hosts';

// v3 is v2 plus the trash block, so a v3 host is a valid source for every v2
// probe. Filtering on `version === 2` alone would have made the metadata-database
// and object-storage health rails read `unavailable` for the whole fleet the
// moment hosts rolled forward — a dependency blackout caused by adding a gauge.
type V2Metric = Extract<JuicefsHeartbeatMetric, { version: 2 } | { version: 3 }>;
type ProbeField = 'metadataDbHealthy' | 'objectStoreHealthy';
type AgeField = 'metadataDbAgeMillis' | 'objectStoreAgeMillis';

export function freshJuicefsV2Metrics(hosts: Array<{
  heartbeatAgeS: number | null;
  metricsAgeS: number | null;
  metrics: JuicefsHeartbeatMetric | null;
}>): V2Metric[] {
  return hosts
    .filter((host) => host.heartbeatAgeS !== null && host.heartbeatAgeS <= 60
      && host.metricsAgeS !== null && host.metricsAgeS <= 60
      && (host.metrics?.version === 2 || host.metrics?.version === 3))
    .map((host) => host.metrics as V2Metric);
}

export function aggregateJuicefsDependencyProbe(
  metrics: V2Metric[], field: ProbeField, age: AgeField,
): { status: 'unavailable' | 'degraded' | 'healthy'; age_ms: number | null } {
  // `false` accompanied by a stale probe age means unknown, not a confirmed
  // outage. A recent false is a real degraded result from the host's bounded
  // fixed health probe.
  const observed = metrics.filter((metric) => {
    const observedAge = metric[age];
    return Number.isSafeInteger(observedAge) && observedAge >= 0 && observedAge <= 60_000;
  });
  if (!observed.length) return { status: 'unavailable', age_ms: null };
  if (observed.some((metric) => metric[field] !== true)) return { status: 'degraded', age_ms: null };
  return { status: 'healthy', age_ms: Math.max(...observed.map((metric) => metric[age])) };
}
