// Bounded process-local diagnostics on the existing admin-only /metrics.
// No SQL, errors, request paths, tokens or customer identities enter this module.
import { Counter, Histogram } from './runners/ops/prom';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { MiddlewareHandler } from 'hono';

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
    const start = performance.now(), epoch = generation, operation = operationStart();
    let assigned: number | null = null;
    return {
      assigned() { assigned ??= performance.now(); },
      done(outcome: 'ok' | 'error') {
        if (!enabled || generation !== epoch) return;
        const end = performance.now();
        dbPhaseSeconds.observe(((assigned ?? end) - start) / 1000, { pool, phase: 'driver_wait', outcome });
        noteOperationStage(operation, 'db_driver_wait', outcome, ((assigned ?? end) - start) / 1000);
        if (assigned !== null) noteOperationStage(operation, 'db_assigned_round_trip', outcome, (end - assigned) / 1000);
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
    ...operationMetricsLines(),
    '# HELP platinum_request_db_server_execution_available Pure server SQL execution is not measured by this client; zero means unavailable, NOT zero latency.',
    '# TYPE platinum_request_db_server_execution_available gauge',
    'platinum_request_db_server_execution_available 0',
  ];
}

// Only two fixed operation classes. No request/sandbox/volume/command id is stored.

type Operation = 'expose' | 'volume_attach';
type Stage = 'api_total' | 'db_driver_wait' | 'db_assigned_round_trip' | 'storage_gateway_round_trip' | 'host_command_wait';
type Outcome = 'ok' | 'error' | 'deadline';
const scope = new AsyncLocalStorage<{ operation: Operation; active: boolean }>();
export const operationStageSeconds = new Histogram('platinum_operation_stage_seconds',
  'Fixed operations: API entry to answer; actual DB Query phases, storage gateway RPC and host-command completion wait. Stages overlap and are NOT an additive wall-clock decomposition; gateway/host waits include their DB/network work.',
  [0.001, 0.005, 0.025, 0.1, 0.5, 1, 2, 5, 20, 60]);

// A generation is captured by reliabilityStart: switch-off invalidates in-flight work.
export type OperationStart = { operation: Operation; start: ReliabilityStart; context: { active: boolean } };
export function operationStart(): OperationStart | null {
  if (!reliabilityMetricsEnabled()) return null;
  const context = scope.getStore(), start = reliabilityStart();
  return context?.active && start ? { operation: context.operation, start, context } : null;
}
export function noteOperationStage(mark: OperationStart | null, stage: Stage, outcome: Outcome, seconds?: number): void {
  if (!mark || !mark.context.active || !reliabilityMetricsEnabled()) return;
  const current = reliabilityStart();
  if (!current || current.generation !== mark.start.generation) return;
  operationStageSeconds.observe(seconds ?? (performance.now() - mark.start.at) / 1000, { operation: mark.operation, stage, outcome });
}

/** Registered before auth so API total includes middleware, not only the handler.
 * Bun does not expose request arrival before dispatch: API scheduler queue is unavailable. */
export const operationMetrics: MiddlewareHandler = async (c, next) => {
  if (!reliabilityMetricsEnabled() || c.req.method !== 'POST') return next();
  const path = c.req.path;
  const operation: Operation | null = /^\/v1\/sandboxes\/[^/]+\/expose$/.test(path) ? 'expose'
    : /^\/v1\/sandboxes\/[^/]+\/volumes\/[^/]+$/.test(path) ? 'volume_attach' : null;
  if (!operation) return next();
  const context = { operation, active: true };
  return scope.run(context, async () => {
    const mark = operationStart();
    let outcome: Outcome = 'error';
    try { await next(); outcome = c.res.status < 400 ? 'ok' : 'error'; }
    finally { noteOperationStage(mark, 'api_total', outcome); context.active = false; }
  });
};

export function operationMetricsLines(): string[] {
  return [
    ...(reliabilityMetricsEnabled() ? operationStageSeconds.render() : []),
    '# HELP platinum_operation_stage_available Whether a stage can be measured at this process boundary; 0 means unavailable, never zero duration.',
    '# TYPE platinum_operation_stage_available gauge',
    'platinum_operation_stage_available{operation="expose",stage="api_queue"} 0',
    'platinum_operation_stage_available{operation="volume_attach",stage="api_queue"} 0',
    'platinum_operation_stage_available{operation="expose",stage="storage"} 0',
    'platinum_operation_stage_available{operation="expose",stage="host_command"} 0',
    'platinum_operation_stage_available{operation="volume_attach",stage="storage_server_execution"} 0',
    'platinum_operation_stage_available{operation="volume_attach",stage="host_execution"} 0',
  ];
}
