// Every gate and threshold of the bench, in one place. Numbers come from
// docs/internal/volume-node-share-plan.md (Gate results on Development) unless
// marked as a baseline gate: those compare against verify/bench/baselines.json,
// or, when it has no value for the run's parameters, the median of the last
// BASELINE_RUNS passing runs with the same parameters (advisory until there is one).
import type { Gate } from './lib.ts';

/** A baseline gate fails when the value is more than this many times its baseline. */
export const BASELINE_FACTOR = 1.5;
/** A history baseline is the median of the last BASELINE_RUNS passing runs, once there are BASELINE_MIN_RUNS. */
export const BASELINE_RUNS = 5;
export const BASELINE_MIN_RUNS = 3;
/** Absolute slack per baseline metric, so a seconds-long run is not failed by a second of noise. */
export const BASELINE_SLACK: Record<string, number> = { 'built.all_ms': 5000, 'save_ms.edit3.p50': 500, 'restore_ms.box_boot_with_workspace.p50': 2000, 'cases.cold.full_read_ms': 5000, wave1_s: 30 };

export const LIMITS = {
  // P1d, one node: one-way visibility ≤ RTT/2, p99 < 20 ms (PAIRS=1 N=8 R=300).
  nodeShareOneWayP99Ms: 20,
  // P2, across nodes: same-node p99 < 20 ms, cross-node p50 < 1.5 s.
  xnodeSameP99Ms: 20,
  xnodeCrossP50Ms: { p2: 1500, p3: 50 },
  // P3 (GATE=p3): cross-node p99 < 200 ms.
  xnodeCrossP99MsP3: 200,
  // P4, restated in storage terms: a cold-host attach < 3 s.
  coldAttachMs: 3000,
} as const;

export type GateCtx = {
  params: Record<string, string>;
  /** The raw RESULT of the (last) harness step. */
  raw: any;
  /** The baseline for a metric at these params, or null. */
  baseline: (metric: string) => number | null;
};

const v = (m: Record<string, number>, k: string): number | null => (k in m ? m[k] : null);
export function gate(value: number | null, op: Gate['op'], limit: number | null, extra: Partial<Gate> = {}): Gate {
  const pass = value !== null && limit !== null && (
    op === '<' ? value < limit : op === '<=' ? value <= limit : op === '==' ? value === limit : op === '>=' ? value >= limit : value > limit);
  return { value, limit, op, pass, ...extra };
}
const isTrue = (m: Record<string, number>, k: string) => gate(v(m, k), '==', 1);
const zero = (m: Record<string, number>, k: string) => gate(v(m, k), '==', 0);
/** value ≤ max(BASELINE_FACTOR × baseline, baseline + slack); with no baseline yet it records the value and passes, advisory. */
function vsBaseline(m: Record<string, number>, k: string, ctx: GateCtx): Gate {
  const b = ctx.baseline(k);
  if (b === null) return { value: v(m, k), limit: null, op: '<=', pass: true, advisory: true, note: 'no baseline yet for these params' };
  const slack = BASELINE_SLACK[k] ?? 0;
  return gate(v(m, k), '<=', Math.round(Math.max(b * BASELINE_FACTOR, b + slack)), { note: `max(${BASELINE_FACTOR}x, +${slack}) of baseline ${b}` });
}
/** The metrics a suite's baseline gates read, so `run.ts --set-baseline` knows what to store. */
export const BASELINE_METRICS: Record<string, string[]> = {
  'swarm-city': ['built.all_ms'],
  'depot-bars': ['save_ms.edit3.p50', 'restore_ms.box_boot_with_workspace.p50'],
  'cold-attach': ['cases.cold.full_read_ms'],
  'parent-children': ['wave1_s'],
};

type GateFn = (m: Record<string, number>, ctx: GateCtx) => Record<string, Gate>;

export const GATES: Record<string, GateFn> = {
  'node-share': (m, ctx) => ({
    one_way_p99_ms: gate(v(m, 'one_way_upper_ms.p99'), '<', LIMITS.nodeShareOneWayP99Ms),
    rtt_timeouts: zero(m, 'rtt_ms.timeouts'),
    flock_exact: isTrue(m, 'flock.ok'),
    content_mismatched: zero(m, 'content.mismatched.length'),
    // Every child served by the node replica (no replica_elsewhere / guest_lacks_nodefs fallback).
    node_children: gate(v(m, 'node_children'), '==', Number(ctx.params.N ?? 8)),
    harness_ok: isTrue(m, 'ok'),
  }),

  'node-share-xnode': (m, ctx) => {
    const p3 = (ctx.params.GATE ?? 'p2') === 'p3';
    return {
      same_node_p99_ms: gate(v(m, 'same_node_ms.p99'), '<', LIMITS.xnodeSameP99Ms),
      cross_node_p50_ms: gate(v(m, 'cross_node_ms.p50'), '<', LIMITS.xnodeCrossP50Ms[p3 ? 'p3' : 'p2']),
      ...(p3 ? { cross_node_p99_ms: gate(v(m, 'cross_node_ms.p99'), '<', LIMITS.xnodeCrossP99MsP3) } : {}),
      converged: isTrue(m, 'converged'),
      lost: zero(m, 'lost.length'),
      duplicated: zero(m, 'duplicated.length'),
      contested_bad: zero(m, 'contested.bad'),
      reader_missed: zero(m, 'reader_missed'),
      harness_ok: isTrue(m, 'ok'),
    };
  },

  // Pause → resume: 0 failures over CYCLES, and a gapless log (the harness's ok).
  'node-share-life': (m) => ({ failures: zero(m, 'failures'), harness_ok: isTrue(m, 'ok') }),
  'node-share-restore': (m) => ({ failures: zero(m, 'failures'), harness_ok: isTrue(m, 'ok') }),

  // Remount after a host-agent restart, nothing lost, no D state, drain keeps content.
  'node-share-chaos': (m) => ({ harness_ok: isTrue(m, 'ok') }),

  // Every check the harness makes must hold.
  'parent-children': (m, ctx) => ({
    ...Object.fromEntries(Object.entries(ctx.raw?.checks ?? {}).map(([k, val]) => [`check.${k}`, gate(val === true ? 1 : 0, '==', 1, val === true ? {} : { note: String(val) })])),
    wave1_s: vsBaseline(m, 'wave1_s', ctx),
  }),

  'depot-bars': (m, ctx) => ({
    save_edit3_p50_ms: vsBaseline(m, 'save_ms.edit3.p50', ctx),
    restore_boot_p50_ms: vsBaseline(m, 'restore_ms.box_boot_with_workspace.p50', ctx),
  }),

  'depot-dedup': (m) => ({
    // Each window size was measured and stores no more than the raw bytes.
    ratio_4k: gate(v(m, 'per_size.4 KiB.ratio'), '>=', 1),
    ratio_64k: gate(v(m, 'per_size.64 KiB.ratio'), '>=', 1),
    ratio_1m: gate(v(m, 'per_size.1024 KiB.ratio'), '>=', 1),
  }),

  'cold-attach': (m, ctx) => {
    const out: Record<string, Gate> = {};
    for (const c of ['warm', 'cold', 'again', 'prewarm', 'race']) {
      if (`cases.${c}.attach_ms` in m || c === 'warm' || c === 'cold') out[`attach_${c}_ms`] = gate(v(m, `cases.${c}.attach_ms`), '<', LIMITS.coldAttachMs);
    }
    out.cold_full_read_ms = vsBaseline(m, 'cases.cold.full_read_ms', ctx);
    return out;
  },

  'swarm-city': (m, ctx) => {
    const N = Number(ctx.params.N ?? 704);
    return {
      launch_accepted: gate(v(m, 'launch.accepted'), '==', N),
      all_built: gate(v(m, 'built.n'), '==', N),
      built_all_ms_reached: gate(v(m, 'built.all_ms') === null ? 0 : 1, '==', 1, { note: 'every building visible to the observer before BUILD_TIMEOUT_S' }),
      missing: zero(m, 'correctness.missing'),
      invalid: zero(m, 'correctness.invalid'),
      attachments_node: gate(v(m, 'share.node'), '==', v(m, 'share.attachments')),
      built_all_ms: vsBaseline(m, 'built.all_ms', ctx),
    };
  },
};

/** Gates every suite gets from the runner itself. */
export function runnerGates(r: { parsed: boolean; fatal: string | null; cleanupErrors: number }): Record<string, Gate> {
  return {
    result_parsed: gate(r.parsed ? 1 : 0, '==', 1, r.parsed ? {} : { note: 'no RESULT line: the harness died or timed out' }),
    no_fatal: gate(r.fatal ? 0 : 1, '==', 1, r.fatal ? { note: r.fatal.slice(0, 300) } : {}),
    cleanup: gate(r.cleanupErrors, '==', 0),
  };
}
