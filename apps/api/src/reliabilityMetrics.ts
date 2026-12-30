// Bounded process-local diagnostics on the existing admin-only /metrics.
// No SQL, errors, request paths, tokens or customer identities enter this module.
import { Counter, Histogram } from './runners/ops/prom';

let enabled = false;
let generation = 0;
export const reliabilityMetricsEnabled = (): boolean => enabled;
/** flags.reliability_metrics, refreshed with the existing config cache. */
export function syncReliabilityMetrics(on: boolean): void { if (enabled !== on) generation++; enabled = on; }
export type ReliabilityStart = { at: number; generation: number };
export function reliabilityStart(): ReliabilityStart | null { return enabled ? { at: performance.now(), generation } : null; }
const buckets = [0.001, 0.005, 0.025, 0.1, 0.5, 1, 2, 5, 20];
export const dbPhaseSeconds = new Histogram('platinum_request_db_phase_seconds',
  'Request-pool statements: driver_wait = execution requested to connection assignment (pool queue/connect/warm-up); assigned_round_trip = assignment to settlement (includes pipeline, network and server waits, NOT pure SQL execution).', buckets);
export const revocationSeconds = new Histogram('platinum_revocation_lookup_seconds',
  'Revocation reads until ok, error or the unchanged 2 second deadline; coalesced reads count once. No successful result is cached.', buckets);
export const previewVerdicts = new Counter('platinum_preview_revocation_requests_total',
  'Requests reaching the revocation guard, by fixed verdict; public/unverified do not query. Counts are process-local, not historical fleet totals.');
export type RevocationOutcome = 'ok' | 'error' | 'deadline';
export type PreviewVerdict = 'public' | 'unverified' | 'bad_token' | 'allowed' | 'revoked' | 'error' | 'deadline';

/** Driver hook, called only when a lazy statement starts. Off = one boolean read,
 * no clock, observer, timer or telemetry allocation. The driver contains hook failures. */
export function requestQueryObserver(pool: 'request' | 'overflow', inRequest: () => boolean) {
  return () => {
    if (!enabled || !inRequest()) return null;
    const start = performance.now(), epoch = generation;
    let assigned: number | null = null;
    return {
      assigned() { assigned ??= performance.now(); },
      done(outcome: 'ok' | 'error') {
        if (!enabled || generation !== epoch) return;
        const end = performance.now();
        dbPhaseSeconds.observe(((assigned ?? end) - start) / 1000, { pool, phase: 'driver_wait', outcome });
        if (assigned !== null) dbPhaseSeconds.observe((end - assigned) / 1000, { pool, phase: 'assigned_round_trip', outcome });
      },
    };
  };
}
export function recordRevocation(start: ReliabilityStart | null, outcome: RevocationOutcome): void {
  if (enabled && start !== null && generation === start.generation) revocationSeconds.observe((performance.now() - start.at) / 1000, { outcome });
}
export function recordPreviewVerdict(verdict: PreviewVerdict): void {
  if (enabled) previewVerdicts.inc({ verdict });
}
export function reliabilityMetricsLines(): string[] {
  return [
    '# HELP platinum_reliability_metrics_enabled Whether this process collects the opt-in fixed-class reliability metrics.',
    '# TYPE platinum_reliability_metrics_enabled gauge',
    `platinum_reliability_metrics_enabled ${enabled ? 1 : 0}`,
    // Retained totals are not presented as current observations after switch-off.
    ...(enabled ? [...dbPhaseSeconds.render(), ...revocationSeconds.render(), ...previewVerdicts.render()] : []),
    '# HELP platinum_request_db_server_execution_available Pure server SQL execution is not measured by this client; zero means unavailable, NOT zero latency.',
    '# TYPE platinum_request_db_server_execution_available gauge',
    'platinum_request_db_server_execution_available 0',
  ];
}
