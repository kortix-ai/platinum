// HDR-style latency recorder. Fixed-memory log-linear buckets over microseconds,
// so p99.9/p99.99 stay accurate across a huge dynamic range (sub-ms exec to
// multi-second cold boots) without keeping every sample. Merges losslessly —
// never average percentiles across workers or stages.
//
// Why not just sort an array: at the loads this benchmark drives (10^4–10^6
// ops) keeping every sample blows memory, and averaging percentiles across
// shards is mathematically wrong. Bucketed histograms merge by adding counts.

const SUB_BUCKET_BITS = 7; // 128 sub-buckets per power of two → ~0.8% precision
const SUB_BUCKET_COUNT = 1 << SUB_BUCKET_BITS;

export class Hist {
  private counts = new Map<number, number>(); // bucketIndex → count
  total = 0;
  min = Infinity;
  max = 0;
  sum = 0;
  errors = 0; // ops that failed (recorded separately; NOT in latency percentiles)

  // Bucket index for a value in microseconds (log-linear).
  private idx(us: number): number {
    if (us < SUB_BUCKET_COUNT) return Math.max(0, Math.floor(us));
    const mag = 31 - Math.clz32(Math.floor(us)); // floor(log2)
    const sub = (us >> (mag - SUB_BUCKET_BITS)) & (SUB_BUCKET_COUNT - 1);
    return ((mag - SUB_BUCKET_BITS + 1) << SUB_BUCKET_BITS) + sub;
  }
  // Representative value (upper edge) for a bucket index → microseconds.
  private val(idx: number): number {
    if (idx < SUB_BUCKET_COUNT) return idx;
    const mag = (idx >> SUB_BUCKET_BITS) - 1 + SUB_BUCKET_BITS;
    const sub = idx & (SUB_BUCKET_COUNT - 1);
    return (SUB_BUCKET_COUNT + sub) << (mag - SUB_BUCKET_BITS);
  }

  /** Record a latency in milliseconds. */
  record(ms: number): void {
    const us = Math.max(0, ms * 1000);
    const i = this.idx(us);
    this.counts.set(i, (this.counts.get(i) ?? 0) + 1);
    this.total++;
    this.sum += ms;
    if (ms < this.min) this.min = ms;
    if (ms > this.max) this.max = ms;
  }
  recordError(): void { this.errors++; }

  /** Percentile in milliseconds. p in [0,1]. */
  pct(p: number): number {
    if (this.total === 0) return 0;
    const target = Math.ceil(p * this.total);
    let seen = 0;
    for (const i of [...this.counts.keys()].sort((a, b) => a - b)) {
      seen += this.counts.get(i)!;
      if (seen >= target) return this.val(i) / 1000; // µs → ms
    }
    return this.max;
  }
  mean(): number { return this.total ? this.sum / this.total : 0; }

  /** Merge another histogram into this one (lossless). */
  merge(o: Hist): void {
    for (const [i, c] of o.counts) this.counts.set(i, (this.counts.get(i) ?? 0) + c);
    this.total += o.total; this.sum += o.sum; this.errors += o.errors;
    this.min = Math.min(this.min, o.min); this.max = Math.max(this.max, o.max);
  }

  /** Full summary — the only admissible way to report a latency metric. */
  summary() {
    const r = (x: number) => Math.round(x * 100) / 100;
    return {
      n: this.total,
      errors: this.errors,
      error_rate: this.total + this.errors ? r(this.errors / (this.total + this.errors)) : 0,
      p50: r(this.pct(0.5)), p90: r(this.pct(0.9)), p99: r(this.pct(0.99)),
      p999: r(this.pct(0.999)), p9999: r(this.pct(0.9999)),
      max: r(this.max === 0 ? 0 : this.max), mean: r(this.mean()),
      min: r(this.min === Infinity ? 0 : this.min),
    };
  }
}

/** Pretty one-line rendering for a metric. */
export function line(label: string, h: Hist): string {
  const s = h.summary();
  return `${label.padEnd(22)} n=${String(s.n).padStart(6)} err=${String(s.errors).padStart(4)}` +
    ` p50=${String(s.p50).padStart(8)}ms p99=${String(s.p99).padStart(9)}ms p99.9=${String(s.p999).padStart(9)}ms max=${String(s.max).padStart(9)}ms`;
}
