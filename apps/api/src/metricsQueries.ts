// How /metrics runs its database reads: concurrently, bounded, timed, and once
// per wave of scrapes.
//
// The handler used to run its reads one after another, so a scrape took the SUM
// of every query's latency and each concurrent scraper paid that sum again on the
// API pool. Here the reads are named tasks that run at most METRICS_QUERY_LIMIT
// at a time (a scrape never holds more than that many pool connections), and a
// scrape that arrives while a read is in flight joins it instead of starting a
// second one. Nothing is kept once the read settles: the next scrape after it
// reads the database again, so a scrape never serves a result older than the
// read it joined.
//
// Each task's last duration is kept in memory, one entry per task NAME. The
// names are fixed strings in the handler, so the series count is bounded by the
// code, never by data.

/** Reads in flight at once for one scrape. */
export const METRICS_QUERY_LIMIT = 4;

const durations = new Map<string, number>();

/** Record how long a named read took, in ms. */
export function noteMetricsQueryDuration(name: string, ms: number): void {
  durations.set(name, Math.max(0, ms));
}

/**
 * Run named tasks with at most `limit` in flight; resolve to their results by
 * name. The first failure rejects the whole run (the handler turns that into a
 * failed scrape, exactly as a failed serial read did). Every task's duration is
 * recorded whether it succeeds or not.
 */
export async function runMetricsQueries<T extends Record<string, () => Promise<unknown>>>(
  tasks: T,
  limit: number = METRICS_QUERY_LIMIT,
  now: () => number = () => performance.now(),
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const names = Object.keys(tasks) as Array<keyof T & string>;
  const out = {} as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      const t0 = now();
      try {
        out[name] = (await tasks[name]()) as any;
      } finally {
        noteMetricsQueryDuration(name, now() - t0);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, names.length)) }, worker));
  return out;
}

const inflight = new Map<string, Promise<unknown>>();

/**
 * One in-flight read per key, shared by every caller that arrives while it runs
 * (a joiner's own `fn` is not called). The slot clears when the read settles,
 * success or failure, so nothing is cached past it: the next caller reads afresh.
 */
export function joinInFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const cur = inflight.get(key);
  if (cur) return cur as Promise<T>;
  const p: Promise<T> = Promise.resolve().then(fn).finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** Prometheus lines: one gauge series per named read. */
export function metricsQueryDurationLines(): string[] {
  const lines = [
    `# HELP platinum_metrics_query_seconds Duration of the last run of each named /metrics database read in this process (the sampler-computed billing gauges included, under billing_cycle_gauges). One series per read name, fixed by the code.`,
    `# TYPE platinum_metrics_query_seconds gauge`,
  ];
  for (const [name, ms] of [...durations.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`platinum_metrics_query_seconds{query="${name}"} ${(ms / 1000).toFixed(3)}`);
  }
  return lines;
}

/** Test seam only. */
export function __resetMetricsQueryDurations(): void { durations.clear(); }
