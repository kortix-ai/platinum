/**
 * Durability-rung metrics for k6.
 *
 * A Trend exists for every rung, but a sample is only ever added to a rung the
 * configuration under test declares `measurable`. A rung that is `unavailable` gets a
 * counter increment instead, so the summary can say "unavailable, and here is why"
 * rather than reporting an empty Trend that renders as 0.
 */

import { Trend, Counter, Rate } from 'k6/metrics';

export const RUNGS = ['D0', 'D1', 'D2', 'D3', 'V1', 'V2'];

export const RUNG_METRIC_NAMES = {
  D0: 'd0_guest_cached_ms',
  D1: 'd1_node_durable_ms',
  D2: 'd2_replica_durable_ms',
  D3: 'd3_s3_durable_ms',
  V1: 'v1_visible_cross_sandbox_ms',
  V2: 'v2_visible_api_ms',
};

export const rungTrends = {};
for (const r of RUNGS) rungTrends[r] = new Trend(RUNG_METRIC_NAMES[r], true);

export const rungSkipped = {};
for (const r of RUNGS) rungSkipped[r] = new Counter(`rung_not_recorded_${r.toLowerCase()}`);

export const uvbenchErrors = new Rate('uvbench_errors');
export const uvbenchTimeouts = new Counter('uvbench_timeouts');
export const uvbenchOps = new Counter('uvbench_ops');

/**
 * Record one rung observation. `config` is the parsed configs/<id>.json.
 * Returns true when the sample was recorded.
 */
export function recordRung(config, rung, op, ms) {
  const decl = (config.rungs || {})[rung];
  if (!decl || decl.state !== 'measurable') {
    rungSkipped[rung].add(1, { op: op });
    return false;
  }
  rungTrends[rung].add(ms, { op: op, config: config.id, rung: rung });
  return true;
}

/** Build k6 thresholds. A rung with no declared ceiling gets no latency threshold. */
export function buildThresholds(config, ceilings) {
  const t = {
    // A run that errors is not a run whose latencies mean anything.
    uvbench_errors: ['rate<0.01'],
    http_req_failed: ['rate<0.01'],
  };
  const perConfig = (ceilings && ceilings[config.id]) || {};
  for (const r of RUNGS) {
    const decl = (config.rungs || {})[r];
    if (!decl || decl.state !== 'measurable') continue;
    const ceiling = perConfig[r];
    if (typeof ceiling === 'number') {
      t[RUNG_METRIC_NAMES[r]] = [`p(99)<${ceiling}`];
    }
  }
  return t;
}

/** Turn a k6 metric into the harness Stats shape, or into a stateful non-measurement. */
export function metricToMeasurement(summary, config, rung, op, discardedWarmup) {
  const decl = (config.rungs || {})[rung];
  if (!decl) {
    return { rung, op, state: 'not_measured', reason: `config ${config.id} does not declare rung ${rung}` };
  }
  if (decl.state !== 'measurable') {
    return { rung, op, state: 'unavailable', reason: decl.reason || 'declared unavailable' };
  }
  const m = summary.metrics[RUNG_METRIC_NAMES[rung]];
  if (!m || !m.values || !m.values.count) {
    return {
      rung,
      op,
      state: 'not_measured',
      reason: `no ${RUNG_METRIC_NAMES[rung]} samples were collected in this run`,
    };
  }
  const v = m.values;
  return {
    rung,
    op,
    state: 'measured',
    stats: {
      count: v.count,
      discarded_warmup: discardedWarmup,
      p50_ms: v['p(50)'] !== undefined ? v['p(50)'] : v.med,
      p95_ms: v['p(95)'],
      p99_ms: v['p(99)'],
      max_ms: v.max,
      throughput_ops_s: v.rate,
    },
  };
}
