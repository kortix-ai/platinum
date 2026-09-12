/**
 * The meter: seconds + shape + prices -> quantities and money. One definition.
 *
 * WHY THIS FILE EXISTS. The same arithmetic lived twice — `buildSampleRows` in
 * billing.ts (the 60s sampler) and `buildRows` in billingFinalize.ts (the
 * stop/delete flushes) — kept in agreement by a hand-written comment saying they
 * MUST agree. Two copies of a pricing formula joined by a comment is not a
 * guarantee; it is a bet that every future edit touches both. The bet gets worse
 * the moment a third caller appears, and the accumulators are that third caller:
 * if they meter differently from the rows they are meant to replace, the
 * discrepancy IS the bug, and there would be no way to tell which side is right.
 *
 * The scaling rules are subtle enough that having them in one place matters:
 *
 *   cpu      quantity = vCPU-SECONDS,      micros = qty * price
 *   ram_gib  quantity = GiB-SECONDS,       micros = qty * price
 *            (rounded — see meterRamGibSecs)
 *   storage  quantity = GiB-SECONDS, but the price is per GiB-HOUR,
 *            so micros = qty * price / 3600
 *
 * That /3600 is the one every reader has to remember, and forgetting it
 * overstates storage revenue by 3600x. It is applied here exactly once.
 *
 * `size_class` MUST stay 'ram_gib'. The legacy 'ram_mb' class trips a x10
 * compatibility branch in the readers and misprices by ~102x. Nothing new may
 * ever emit 'ram_mb'.
 */

/**
 * Bounds the retro-bill blast radius after a control-plane outage, a leader
 * failover, or a row that arrives with a stale anchor. Beyond 15 minutes we
 * under-bill, which is customer-favourable and the same direction the old
 * flat-60 behaviour erred.
 */
export const MAX_SAMPLE_SECS = 900;

/**
 * The most requests one sample may bill for a single sandbox.
 *
 * Same blast-radius argument as MAX_SAMPLE_SECS, and the same direction of
 * error: a host reporting a nonsense counter under-bills rather than charging a
 * fortune. 10 million in one interval is far above anything a real cell serves
 * and far below a number that could hurt someone.
 */
export const MAX_SAMPLE_REQUESTS = 10_000_000;

/**
 * Per-unit prices in micro-dollars. cpu/ram are per SECOND, storage per HOUR,
 * requests per REQUEST — the only unit here that is not a rate over time, which
 * is the whole reason a cell runtime wants it: a hibernated cell burns no CPU
 * and no RAM, so any time-based unit bills it at zero while it is doing work.
 */
export type SamplePrices = { cpu: number; ram: number; storage: number; requests: number };

/** The billable shape of a sandbox for one interval. */
export type MeterShape = {
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
};

/** Coerce anything to a finite number; a NaN in a price must never become NaN money. */
export const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Seconds between two instants, floored at 0 and capped at MAX_SAMPLE_SECS. */
export function boundedSecs(fromMs: number, toMs: number): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  const secs = Math.floor((toMs - fromMs) / 1000);
  if (!Number.isFinite(secs)) return 0;
  return Math.min(Math.max(secs, 0), MAX_SAMPLE_SECS);
}

/**
 * Billable seconds for one sample, from the watermark anchor.
 *
 * Compute is clamped to `startedAt` so a stopped gap is never billed as cpu/ram.
 * Storage has no such clamp: a stopped rootfs still occupies NVMe.
 *
 * `sampledAtMs` MUST be the database clock (the query's now()), never Date.now().
 * The same instant is written as the row's ts, so any skew between the two would
 * drift the anchor a little further every single cycle.
 */
export function computeSampleSecs(args: {
  sampledAtMs: number;
  anchorMs: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
  kind: 'compute' | 'storage';
}): number {
  let base = args.anchorMs ?? args.createdAtMs;
  if (!Number.isFinite(base)) return 0;
  if (args.kind === 'compute' && args.startedAtMs != null && Number.isFinite(args.startedAtMs)) {
    base = Math.max(base, args.startedAtMs);
  }
  return boundedSecs(base, args.sampledAtMs);
}

// ── quantities ─────────────────────────────────────────────────────────────

/** vCPU-seconds. */
export function meterCpuSecs(secs: number, shape: MeterShape): number {
  return secs * num(shape.cpu);
}

/**
 * GiB-seconds of RAM, ROUNDED.
 *
 * The rounding is load-bearing and is preserved exactly as-is: it only reaches 0
 * below 512/ramMb seconds (one second at the 256 MB floor), and the watermark
 * makes that self-correcting because it advances only by what was billed. Any
 * change here changes what customers are charged, so it does not belong in a
 * refactor.
 */
export function meterRamGibSecs(secs: number, shape: MeterShape): number {
  return Math.round(secs * num(shape.ramMb) / 1024);
}

/** GiB-seconds of disk. Priced per GiB-HOUR, so see meterStorageMicros. */
export function meterStorageGibSecs(secs: number, shape: MeterShape): number {
  return secs * num(shape.diskGb);
}

// ── money ──────────────────────────────────────────────────────────────────

/**
 * Requests to bill, from two readings of a CUMULATIVE counter.
 *
 * The counter lives in the cell's own SQLite and is replicated to object
 * storage, so it survives eviction: measured, a cell evicted mid-count came back
 * reading the same 5. It does NOT survive the cell being destroyed and
 * recreated, and then it restarts at zero.
 *
 * THAT RESET IS THE WHOLE PROBLEM. `now - prev` on a reset is negative, and a
 * negative row is a CREDIT — a sandbox that restarts often would bill backwards
 * and pay the customer to make requests. Detected rather than clamped blindly:
 * when the counter went backwards the reading is the count since the reset, and
 * those requests really happened, so `now` is the honest quantity.
 *
 * A first reading (no previous sample) is the same case: bill what the counter
 * says, because nothing has been billed for it yet.
 */
export function meterRequestDelta(prevTotal: number | null | undefined, nowTotal: unknown): number {
  const now = Math.floor(num(nowTotal));
  if (!Number.isFinite(now) || now <= 0) return 0;
  const prev = prevTotal === null || prevTotal === undefined ? null : Math.floor(num(prevTotal));
  const raw = prev === null || now < prev ? now : now - prev;
  return Math.min(Math.max(raw, 0), MAX_SAMPLE_REQUESTS);
}

export function meterRequestMicros(qty: number, prices: SamplePrices): number {
  return qty * prices.requests;
}

export function meterCpuMicros(qty: number, prices: SamplePrices): number {
  return qty * prices.cpu;
}

export function meterRamMicros(qty: number, prices: SamplePrices): number {
  return qty * prices.ram;
}

/** GiB-SECONDS against a per-GiB-HOUR price. The /3600 lives here and nowhere else. */
export function meterStorageMicros(qty: number, prices: SamplePrices): number {
  return qty * prices.storage / 3600;
}

/**
 * Micros for a size_class, dispatching the storage divisor.
 *
 * Callers that already know the class should prefer the specific helpers; this
 * exists so a reader iterating rows cannot forget which class needs /3600.
 */
export function microsForClass(sizeClass: string, qty: number, prices: SamplePrices): number {
  if (sizeClass === 'storage') return meterStorageMicros(qty, prices);
  if (sizeClass === 'cpu') return meterCpuMicros(qty, prices);
  if (sizeClass === 'ram_gib') return meterRamMicros(qty, prices);
  if (sizeClass === 'requests') return meterRequestMicros(qty, prices);
  // 'ram_mb' is legacy and must never be produced by new code. Refuse rather
  // than guess: a silent 0 here would under-bill, and a silent x10 would over-bill.
  throw new Error(`billingMeter: unknown size_class ${JSON.stringify(sizeClass)}`);
}
