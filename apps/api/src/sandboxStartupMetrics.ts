import { sql, type SQL } from 'drizzle-orm';

// Buckets are intentionally dense around the sub-second to 5-second product
// target, then widen far enough to retain visibility into cold materialization
// and retry tails. The table stores one non-cumulative bin per sample; Prometheus
// cumulative buckets are assembled at scrape time, so each completion costs
// exactly three small upserts rather than one write per exported bucket.
export const STARTUP_BUCKETS_MS = [
  100, 250, 500, 750, 1_000, 1_500, 2_000, 3_000, 5_000, 8_000,
  13_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000, 180_000,
  300_000, 600_000, 1_200_000, 1_800_000,
] as const;

// Values above the last finite boundary land in this internal overflow bin.
// It is rendered as le="+Inf" and never exposed as -1.
export const STARTUP_OVERFLOW_BUCKET_MS = -1;

export type StartupOperation = 'create' | 'start' | 'resume';
export type StartupPath = 'cold_boot' | 'warm_clone' | 'stateful';
export type StartupOutcome = 'success' | 'failure';
export type StartupPhase = 'queue' | 'host_to_ready' | 'enqueue_to_ready';

export type StartupCommand = {
  op: string;
  payload?: unknown;
  createdAt?: Date | string | null;
  pickedAt?: Date | string | null;
};

export type StartupSeries = {
  operation: StartupOperation;
  path: StartupPath;
};

export type StartupObservation = StartupSeries & {
  outcome: StartupOutcome;
  durationsMs: Record<StartupPhase, number>;
};

export type StartupHistogramRow = {
  operation: string;
  path: string;
  phase: string;
  outcome: string;
  bucket_upper_ms: number | string;
  bin_count: number | string | bigint;
  sample_sum_ms: number | string | bigint;
};

type SQLExecutor = { execute(query: SQL): Promise<unknown> };

const STARTUP_SERIES: readonly StartupSeries[] = [
  { operation: 'create', path: 'cold_boot' },
  { operation: 'create', path: 'warm_clone' },
  { operation: 'start', path: 'stateful' },
  { operation: 'resume', path: 'stateful' },
];
const STARTUP_PHASES: readonly StartupPhase[] = ['queue', 'host_to_ready', 'enqueue_to_ready'];
const STARTUP_OUTCOMES: readonly StartupOutcome[] = ['success', 'failure'];

export function classifyStartupCommand(command: StartupCommand): StartupSeries | null {
  if (command.op === 'sandbox.create') return { operation: 'create', path: 'cold_boot' };
  if (command.op === 'sandbox.restore_clone') return { operation: 'create', path: 'warm_clone' };
  // Retain compatibility with commands emitted before resume converged on the
  // shared sandbox.start host operation.
  if (command.op === 'sandbox.resume') return { operation: 'resume', path: 'stateful' };
  if (command.op !== 'sandbox.start') return null;

  const payload = command.payload && typeof command.payload === 'object'
    ? command.payload as Record<string, unknown>
    : {};
  // Old commands and internal migration starts predate the discriminator. They
  // remain visible as start rather than disappearing from the denominator.
  const operation: StartupOperation = payload.startupOperation === 'resume' ? 'resume' : 'start';
  return { operation, path: 'stateful' };
}

function epochMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const n = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(n) ? n : null;
}

export function startupObservation(
  command: StartupCommand,
  status: 'done' | 'failed',
  finishedAt: Date,
): StartupObservation | null {
  const series = classifyStartupCommand(command);
  const created = epochMs(command.createdAt);
  const picked = epochMs(command.pickedAt);
  const finished = epochMs(finishedAt);
  if (!series || created == null || picked == null || finished == null) return null;

  // Clock adjustments must not create negative Prometheus observations. These
  // timestamps normally come from one Postgres clock; max(0) is a defensive
  // rolling-upgrade guard for legacy rows and externally restored databases.
  return {
    ...series,
    outcome: status === 'done' ? 'success' : 'failure',
    durationsMs: {
      queue: Math.max(0, picked - created),
      host_to_ready: Math.max(0, finished - picked),
      enqueue_to_ready: Math.max(0, finished - created),
    },
  };
}

export function startupBucketFor(durationMs: number): number {
  return STARTUP_BUCKETS_MS.find((upper) => durationMs <= upper) ?? STARTUP_OVERFLOW_BUCKET_MS;
}

/**
 * Persist one terminal startup exactly where host_commands is finalized.
 * Callers must invoke this inside the same transaction and only after the
 * conditional first-writer-wins finalize succeeds. A lost HTTP completion is
 * retried safely; a duplicate can never increment the histogram twice.
 */
export async function recordStartupObservation(
  tx: SQLExecutor,
  command: StartupCommand,
  status: 'done' | 'failed',
  finishedAt: Date,
): Promise<void> {
  const observation = startupObservation(command, status, finishedAt);
  if (!observation) return;

  const values = STARTUP_PHASES.map((phase) => {
    const durationMs = Math.round(observation.durationsMs[phase]);
    return sql`(
      ${observation.operation}, ${observation.path}, ${phase}, ${observation.outcome},
      ${startupBucketFor(durationMs)}, 1, ${durationMs}, NOW()
    )`;
  });
  await tx.execute(sql`
    INSERT INTO sandbox_startup_histogram
      (operation, path, phase, outcome, bucket_upper_ms, bin_count, sample_sum_ms, updated_at)
    VALUES ${sql.join(values, sql`, `)}
    ON CONFLICT (operation, path, phase, outcome, bucket_upper_ms) DO UPDATE
      SET bin_count = sandbox_startup_histogram.bin_count + EXCLUDED.bin_count,
          sample_sum_ms = sandbox_startup_histogram.sample_sum_ms + EXCLUDED.sample_sum_ms,
          updated_at = NOW()
  `);
}

function rowKey(operation: string, path: string, phase: string, outcome: string, bucket: number): string {
  return `${operation}\u0000${path}\u0000${phase}\u0000${outcome}\u0000${bucket}`;
}

function secondsLabel(ms: number): string {
  return String(ms / 1_000);
}

function millisecondsAsSeconds(ms: bigint): string {
  const whole = ms / 1_000n;
  const remainder = ms % 1_000n;
  if (remainder === 0n) return String(whole);
  return `${whole}.${String(remainder).padStart(3, '0').replace(/0+$/, '')}`;
}

/** Render a complete, bounded Prometheus histogram matrix, including zeros. */
export function renderStartupHistogram(rows: readonly StartupHistogramRow[]): string[] {
  const bins = new Map<string, { count: bigint; sumMs: bigint }>();
  for (const row of rows) {
    const bucket = Number(row.bucket_upper_ms);
    if (!Number.isInteger(bucket)) continue;
    const key = rowKey(row.operation, row.path, row.phase, row.outcome, bucket);
    bins.set(key, { count: BigInt(row.bin_count), sumMs: BigInt(row.sample_sum_ms) });
  }

  const lines = [
    '# HELP platinum_sandbox_startup_duration_seconds Sandbox lifecycle latency from command enqueue to guest-ready completion. phase=queue is enqueue-to-host-pickup; host_to_ready is host-pickup-to-ready; enqueue_to_ready is their end-to-end sum.',
    '# TYPE platinum_sandbox_startup_duration_seconds histogram',
  ];
  for (const series of STARTUP_SERIES) {
    for (const phase of STARTUP_PHASES) {
      for (const outcome of STARTUP_OUTCOMES) {
        const labels = `operation="${series.operation}",path="${series.path}",phase="${phase}",outcome="${outcome}"`;
        let cumulative = 0n;
        let sumMs = 0n;
        for (const upper of STARTUP_BUCKETS_MS) {
          const bin = bins.get(rowKey(series.operation, series.path, phase, outcome, upper));
          if (bin) {
            cumulative += bin.count;
            sumMs += bin.sumMs;
          }
          lines.push(`platinum_sandbox_startup_duration_seconds_bucket{${labels},le="${secondsLabel(upper)}"} ${cumulative}`);
        }
        const overflow = bins.get(rowKey(
          series.operation, series.path, phase, outcome, STARTUP_OVERFLOW_BUCKET_MS,
        ));
        if (overflow) {
          cumulative += overflow.count;
          sumMs += overflow.sumMs;
        }
        lines.push(`platinum_sandbox_startup_duration_seconds_bucket{${labels},le="+Inf"} ${cumulative}`);
        lines.push(`platinum_sandbox_startup_duration_seconds_sum{${labels}} ${millisecondsAsSeconds(sumMs)}`);
        lines.push(`platinum_sandbox_startup_duration_seconds_count{${labels}} ${cumulative}`);
      }
    }
  }
  return lines;
}
