/**
 * The durability ladder, and the refusals that keep it honest.
 *
 * The single rule this module enforces: a latency number is meaningless without the
 * durability rung it reached. Two configurations may only appear in one latency table
 * when they acknowledge at the same rung, and only for a rung both actually measured.
 */

export const RUNGS = ['D0', 'D1', 'D2', 'D3', 'V1', 'V2'] as const;
export type Rung = (typeof RUNGS)[number];

export const RUNG_NAMES: Record<Rung, string> = {
  D0: 'guest-cached',
  D1: 'node-durable',
  D2: 'replica-durable',
  D3: 's3-durable',
  V1: 'visible-cross-sandbox',
  V2: 'visible-api',
};

/** The literal string the report prints for anything this harness did not measure. */
export const NOT_MEASURED = 'NOT MEASURED';

export type MeasurementState = 'measured' | 'unavailable' | 'not_measured';

export interface Stats {
  count: number;
  discarded_warmup: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  throughput_ops_s?: number;
}

export type Measurement =
  | { rung: Rung; op: string; state: 'measured'; stats: Stats }
  | { rung: Rung; op: string; state: 'unavailable'; reason: string }
  | { rung: Rung; op: string; state: 'not_measured'; reason: string };

export interface ConfigDecl {
  id: string;
  label: string;
  close_implies: Rung;
  failure_domain: string;
  failure_domain_verified: boolean;
  failure_domain_note?: string;
}

export interface RunResult {
  schema: 'uvbench/run/v1';
  runid: string;
  config: ConfigDecl;
  workload: string;
  concurrency: number;
  measurements: Measurement[];
  errors: { total: number; rate: number; timeouts: number };
  correctness?: CorrectnessCounts;
  recovery?: RecoveryResult;
  status: 'PASSED' | 'FAILED' | 'SKIPPED';
  skip_reason?: string;
}

export interface CorrectnessCounts {
  lost_writes: number;
  stale_reads_beyond_contract: number;
  torn_or_partial: number;
  duplicate_ops: number;
  silently_resolved_conflicts: number;
  contract_window_ms: number;
}

export interface RecoveryResult {
  scenario: string;
  time_to_serve_ms: number | null;
  acknowledged_writes_lost: number | null;
  acknowledged_at_rung: Rung;
}

export class RungMismatchError extends Error {
  readonly details: string[];
  constructor(message: string, details: string[]) {
    super(message);
    this.name = 'RungMismatchError';
    this.details = details;
  }
}

/** Find one rung+op measurement. Absence is `not_measured`, never a zero and never a guess. */
export function pickMeasurement(run: RunResult, rung: Rung, op: string): Measurement {
  const found = run.measurements.find((m) => m.rung === rung && m.op === op);
  if (found) return found;
  return {
    rung,
    op,
    state: 'not_measured',
    reason: `no sample for ${rung}/${op} in run ${run.runid} config ${run.config.id}`,
  };
}

/**
 * Render one statistic. `not_measured` prints the literal NOT MEASURED marker.
 * `unavailable` prints why. Neither ever renders as a number.
 */
export function formatStat(m: Measurement, field: keyof Stats): string {
  if (m.state === 'not_measured') return NOT_MEASURED;
  if (m.state === 'unavailable') return `UNAVAILABLE (${m.reason})`;
  const v = m.stats[field];
  if (v === undefined || v === null) return NOT_MEASURED;
  return typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v);
}

/**
 * A derived value (for example the D1 -> D3 gap) is only measured when both inputs are.
 * An unmeasured input propagates; it never degrades into 0 and never borrows the other
 * configuration's number.
 */
export function deriveDelta(
  a: Measurement,
  b: Measurement,
  field: keyof Stats,
): { state: MeasurementState; value?: number; reason?: string } {
  for (const m of [a, b]) {
    if (m.state === 'not_measured') {
      return { state: 'not_measured', reason: `input ${m.rung}/${m.op} was not measured: ${m.reason}` };
    }
    if (m.state === 'unavailable') {
      return { state: 'unavailable', reason: `input ${m.rung}/${m.op} is unavailable: ${m.reason}` };
    }
  }
  const av = (a as Extract<Measurement, { state: 'measured' }>).stats[field];
  const bv = (b as Extract<Measurement, { state: 'measured' }>).stats[field];
  if (typeof av !== 'number' || typeof bv !== 'number') {
    return { state: 'not_measured', reason: `field ${String(field)} absent on one input` };
  }
  return { state: 'measured', value: bv - av };
}

export function formatDerived(d: ReturnType<typeof deriveDelta>): string {
  if (d.state === 'not_measured') return NOT_MEASURED;
  if (d.state === 'unavailable') return `UNAVAILABLE (${d.reason})`;
  return (d.value as number).toFixed(2);
}

/**
 * The refusal. Throws unless every run in the table acknowledges at the same rung AND
 * the rung under comparison was actually measured in every one of them.
 */
export function assertComparable(runs: RunResult[], rung: Rung, op: string): void {
  if (runs.length < 2) {
    throw new RungMismatchError('a head-to-head table needs at least two configurations', [
      `got ${runs.length}`,
    ]);
  }

  const byClose = new Map<Rung, string[]>();
  for (const r of runs) {
    const list = byClose.get(r.config.close_implies) ?? [];
    list.push(r.config.id);
    byClose.set(r.config.close_implies, list);
  }
  if (byClose.size > 1) {
    const details = [...byClose.entries()].map(
      ([c, ids]) => `close_implies=${c} (${RUNG_NAMES[c]}): ${ids.join(', ')}`,
    );
    throw new RungMismatchError(
      'refusing to build a head-to-head latency table across configurations that acknowledge at different durability rungs',
      details,
    );
  }

  const problems: string[] = [];
  for (const r of runs) {
    const m = pickMeasurement(r, rung, op);
    if (m.state !== 'measured') {
      problems.push(`${r.config.id}: ${rung}/${op} is ${m.state} (${m.reason})`);
    }
  }
  if (problems.length > 0) {
    throw new RungMismatchError(
      `refusing to build a ${rung} table: the rung was not measured in every configuration`,
      problems,
    );
  }
}

export interface HeadToHead {
  rung: Rung;
  op: string;
  close_implies: Rung;
  rows: { config: string; label: string; failure_domain: string; p50: string; p95: string; p99: string }[];
}

/** Build the table, or return the refusal so the report can print it in full. */
export function buildHeadToHead(
  runs: RunResult[],
  rung: Rung,
  op: string,
): { ok: true; table: HeadToHead } | { ok: false; error: RungMismatchError } {
  try {
    assertComparable(runs, rung, op);
  } catch (e) {
    if (e instanceof RungMismatchError) return { ok: false, error: e };
    throw e;
  }
  return {
    ok: true,
    table: {
      rung,
      op,
      close_implies: runs[0].config.close_implies,
      rows: runs.map((r) => {
        const m = pickMeasurement(r, rung, op);
        return {
          config: r.config.id,
          label: r.config.label,
          failure_domain: r.config.failure_domain_verified
            ? r.config.failure_domain
            : `${r.config.failure_domain} (failure-domain: UNVERIFIED)`,
          p50: formatStat(m, 'p50_ms'),
          p95: formatStat(m, 'p95_ms'),
          p99: formatStat(m, 'p99_ms'),
        };
      }),
    },
  };
}
