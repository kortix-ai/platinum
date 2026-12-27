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
 *   gpu      quantity = GPU-SECONDS, priced per GPU-HOUR, so /3600 as well
 *            (only while the model has a price — see meterGpu)
 *
 * That /3600 is the one every reader has to remember, and forgetting it
 * overstates storage revenue by 3600x. It is applied here exactly once.
 *
 * `size_class` MUST stay 'ram_gib'. The legacy 'ram_mb' class trips a x10
 * compatibility branch in the readers and misprices by ~102x. Nothing new may
 * ever emit 'ram_mb'.
 */

/**
 * The most wall-clock ONE settlement may bill for one sandbox.
 *
 * IT BOUNDS A SINGLE SETTLEMENT, NOT THE DEBT. This used to read "beyond 15
 * minutes we under-bill, which is customer-favourable" — and that was true,
 * because the sampler clamped the seconds here and then advanced the watermark
 * to the full sample instant anyway, so everything past the clamp was destroyed
 * rather than deferred. Measured by an independent oracle under ordinary peak
 * load: the clamp fired on 181,972 intervals across 100,000 sandboxes and
 * permanently forgave 1,106,212,767 µ$ — 9.5% of wall-clock revenue, about 86x
 * the sub-second floor this file's comments used to call the dominant loss.
 *
 * What it bounds now is narrower still: an ORDINARY settlement, and the line
 * past which a settlement counts as catch-up (the sampler's capped= counter).
 * It no longer decides segment isolation; settlementTruncated does. Catch-up
 * itself is bounded by billing.max_arrears_secs
 * (see catchUpCapSecs), not by this. Retiring 900 s of debt per cycle assumed a
 * 60 s cycle; prod 2026-10-28 had ~12 min cycles while 20 h behind, so the
 * backlog drained at ~1.3x wall-clock, and every stop/archive/delete flush
 * wrote off everything past 900 s though it was well inside the arrears bound.
 *
 * Past billing.max_arrears_secs the excess is written off, counted into
 * platinum_billing_forgiven_secs_total and logged. Explicit and alarmed,
 * rather than silent and structural.
 */
export const MAX_SAMPLE_SECS = 900;

/**
 * Fallback for billing.max_arrears_secs when config has not been read.
 *
 * Only reached by callers that do not pass a value (tests, and the pure meter
 * helpers). The sampler reads the live config once per cycle.
 */
export const MAX_ARREARS_SECS_DEFAULT = 86_400;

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
export type SamplePrices = {
  cpu: number; ram: number; storage: number; requests: number;
  /** Per GB-HOUR for an archived sandbox's disk. Absent = the ordinary storage price. */
  archivedStorage?: number;
  /** Per GPU-HOUR, by model (gpuPricing.ts). Absent = GPUs are not priced. */
  gpuHour?: GpuHourPrices;
  /** Every GPU price table and when it took effect, oldest first. Absent = gpuHour holds for any time. */
  gpuVersions?: readonly GpuPriceVersion[];
};

export type GpuPriceVersion = { fromMs: number; prices: GpuHourPrices };

/** The price of one GPU for one hour: `default`, and by PCI id for every model priced apart from it. */
export type GpuHourPrices = { default: number; [pciId: string]: number };

/**
 * How often an ARCHIVED sandbox's storage is settled, in seconds.
 *
 * Archived boxes outnumber live ones by two orders of magnitude and their shape
 * never changes, so settling each one every 60s cycle would multiply the
 * sampler's write load for nothing. They are picked up once their storage
 * watermark is this old instead.
 *
 * Hourly, the unit their price is quoted in. It was 600 s: prod 2026-11-05 had
 * 66,981 archived candidates against 229 running and 1,523 stopped, so ~112
 * archived settlements a second, ~97% of the sampler's candidate read (billed
 * PlanetScale egress, Frankfurt -> Paris) and of its watermark and segment
 * writes. Hourly is a sixth of that for the same total: every second is still
 * settled, in one complete settlement (catchUpCapSecs is billing.max_arrears_secs,
 * 24 h by default), and a delete or unarchive settles the tail since the last
 * settlement itself (finalizeInterval fromArchived), so nothing waits for the
 * next one. What moves is when an archived second is debited: within the hour
 * instead of within ten minutes. The cadence a cycle actually uses is
 * archivedSettleSecs(), which holds it under the arrears line.
 *
 * It no longer has to stay below MAX_SAMPLE_SECS. A settlement that reaches
 * MAX_SAMPLE_SECS used to be isolated into its own segment, so a cycle that ran
 * longer than 900 s (prod 2026-10-28: 400-760 s cycles plus the wait) closed and
 * reopened every archived segment on every settlement, ~2.5 M rows a day. Only
 * a TRUNCATED settlement (settlementTruncated) is isolated now, and a long but
 * complete one extends its open segment like any other.
 */
export const ARCHIVED_SETTLE_SECS = 3_600;

/** The old cadence, kept where catch-up is capped at MAX_SAMPLE_SECS (see archivedSettleSecs). */
export const ARCHIVED_SETTLE_SECS_UNBOUNDED = 600;

/**
 * The archived cadence one sampler cycle uses, given billing.max_arrears_secs.
 *
 * An archived interval must never reach either line a settlement is cut at:
 *   - write-off: past max_arrears_secs the excess is forgiven, so the cadence
 *     is held to half of it (cycles have run 12 minutes late under load);
 *   - catch-up cap: with the bound disabled (<= 0) one settlement bills at most
 *     MAX_SAMPLE_SECS, and an hourly cadence would retire 900 s an hour and fall
 *     behind for good, so the old 600 s applies there.
 */
export function archivedSettleSecs(maxArrearsSecs: number): number {
  if (!Number.isFinite(maxArrearsSecs) || maxArrearsSecs <= 0) return ARCHIVED_SETTLE_SECS_UNBOUNDED;
  return Math.max(60, Math.min(ARCHIVED_SETTLE_SECS, Math.floor(maxArrearsSecs / 2)));
}

/** The per-GB-hour price this state's disk is billed at. */
export function storagePriceFor(state: string | null | undefined, prices: SamplePrices): number {
  return state === 'archived' ? (prices.archivedStorage ?? prices.storage) : prices.storage;
}

/**
 * The per-GPU-hour price of a model (sandboxes.gpu_model, a PCI id); an unknown one is priced at the default.
 * 0 = not priced: its GPU-seconds are only recorded.
 */
export function gpuPriceFor(model: string | null | undefined, prices: Pick<SamplePrices, 'gpuHour'>): number {
  const table = prices.gpuHour;
  if (!table) return 0;
  return num(model && Object.hasOwn(table, model) ? table[model] : table.default);
}

/**
 * How far one settlement of running time from baseMs may go, and its prices. An
 * interval that crosses a GPU price change stops there; the caller settles the
 * rest separately. A second belongs to the price in force when it started, so
 * the stop is a whole number of seconds from baseMs.
 */
export function gpuPriceSpan(shape: Pick<MeterShape, 'gpus'>, prices: SamplePrices, baseMs: number, endMs: number): { prices: SamplePrices; endMs: number } {
  const all = prices.gpuVersions;
  if (!all || !(num(shape.gpus) > 0)) return { prices, endMs };
  const next = all.find((v) => v.fromMs > baseMs);
  const stop = next ? baseMs + Math.ceil((next.fromMs - baseMs) / 1000) * 1000 : endMs;
  return {
    prices: { ...prices, gpuHour: all.findLast((v) => v.fromMs <= baseMs)?.prices },
    endMs: Math.min(stop, endMs),
  };
}

/** The billable shape of a sandbox for one interval. */
export type MeterShape = {
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  /** Whole GPUs held while it runs (sandboxes.gpus). */
  gpus?: number | null;
  /** Their model (sandboxes.gpu_model), which picks their price. */
  gpuModel?: string | null;
};

/** Coerce anything to a finite number; a NaN in a price must never become NaN money. */
export const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Seconds between two instants, floored at 0 and capped at `capSecs` (MAX_SAMPLE_SECS by default). */
export function boundedSecs(fromMs: number, toMs: number, capSecs: number = MAX_SAMPLE_SECS): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  const secs = Math.floor((toMs - fromMs) / 1000);
  if (!Number.isFinite(secs)) return 0;
  return Math.min(Math.max(secs, 0), capSecs);
}

/**
 * Did a settlement bill fewer whole seconds than the span it was asked to cover?
 *
 * `fromMs` is the base the seconds were billed from and `untilMs` the instant
 * the settlement could have reached (the sample instant, or the flush's endAt).
 * True exactly when the cap clipped `secs`: an unclipped settlement bills
 * floor(span), so the two can only disagree when the cap fired. Whatever is past
 * `secs` is then either carried into the next settlement or written off, and in
 * both cases this settlement is not an ordinary continuation of the last one.
 *
 * This, and not `secs >= MAX_SAMPLE_SECS`, is what isolates a settlement into
 * its own 'cap' segment. Since catch-up bills everything inside
 * billing.max_arrears_secs in one settlement (catchUpCapSecs), a settlement of
 * 960 s is usually complete: its span equals what it billed to within the
 * sub-second the next settlement picks up, so it is uniform and apportionable
 * like any other. Isolating it anyway cost prod two segment writes per archived
 * box per sampler cycle whenever a cycle ran past 900 s.
 */
export function settlementTruncated(fromMs: number, untilMs: number, secs: number): boolean {
  if (!Number.isFinite(fromMs) || !Number.isFinite(untilMs)) return false;
  return Math.floor((untilMs - fromMs) / 1000) > secs;
}

/**
 * The most ONE settlement may bill when it is catching up: everything inside
 * billing.max_arrears_secs, so a sandbox that fell behind is current again
 * after a single settlement instead of retiring MAX_SAMPLE_SECS per cycle.
 *
 * With the bound disabled (<= 0) catch-up is unbounded in total, so each
 * settlement keeps the MAX_SAMPLE_SECS blast radius rather than taking an
 * arbitrarily old anchor in one lump.
 */
export function catchUpCapSecs(maxArrearsSecs: number): number {
  if (!Number.isFinite(maxArrearsSecs) || maxArrearsSecs <= 0) return MAX_SAMPLE_SECS;
  return Math.max(MAX_SAMPLE_SECS, Math.floor(maxArrearsSecs));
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
export function computeSampleSecs(args: MeterBaseArgs & { sampledAtMs: number }): number {
  const base = meterBaseMs(args);
  if (base == null) return 0;
  return boundedSecs(base, args.sampledAtMs);
}

type MeterBaseArgs = {
  anchorMs: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
  kind: 'compute' | 'storage';
};

/**
 * The instant this resource is billed FROM, or null when there isn't one.
 *
 * Split out of computeSampleSecs because the caller now needs the base as a
 * value, not just the seconds derived from it: the watermark advances to
 * `base + secs * 1000` whenever the clamp fires, and deriving that from a second,
 * independently written expression is precisely how the sampler and the flushes
 * drifted apart before billingMeter.ts existed. One definition, two readers.
 */
export function meterBaseMs(args: MeterBaseArgs): number | null {
  let base = args.anchorMs ?? args.createdAtMs;
  if (!Number.isFinite(base)) return null;
  if (args.kind === 'compute' && args.startedAtMs != null && Number.isFinite(args.startedAtMs)) {
    base = Math.max(base, args.startedAtMs);
  }
  return base;
}

/**
 * The earliest instant settlement may bill from for one sandbox: the later of
 * the fleet-wide resume epoch (billing.resume_at) and the instant the sandbox
 * last left a state the sampler does not bill (sandboxes.billable_since,
 * stamped by trg_sandbox_billable_since). Either may be absent; null means no
 * floor. Applied to the ARITHMETIC only: the compare-and-swap keeps the stored
 * anchor text, so a floored settlement still claims the row it read.
 */
export function parkedFloorMs(resumeMs: number | null, billableSinceMs: number | null): number | null {
  const r = resumeMs != null && Number.isFinite(resumeMs) ? resumeMs : null;
  const b = billableSinceMs != null && Number.isFinite(billableSinceMs) ? billableSinceMs : null;
  if (r == null) return b;
  if (b == null) return r;
  return Math.max(r, b);
}

/**
 * Apply the arrears bound to a base, returning the base to bill FROM.
 *
 * A sandbox further behind than `maxArrearsSecs` has its base moved forward and
 * the skipped span reported as forgiven — the caller counts and logs it. This is
 * the ONLY place billable time is intentionally destroyed, and it exists so that
 * catch-up after a long settlement outage cannot present one customer with an
 * unbounded lump.
 *
 * maxArrearsSecs <= 0 (or non-finite) disables the write-off: catch-up then runs
 * to completion however far behind the sandbox is.
 */
export function applyArrearsBound(
  baseMs: number, sampledAtMs: number, maxArrearsSecs: number,
): { baseMs: number; forgivenSecs: number } {
  if (!Number.isFinite(maxArrearsSecs) || maxArrearsSecs <= 0) return { baseMs, forgivenSecs: 0 };
  if (!Number.isFinite(baseMs) || !Number.isFinite(sampledAtMs)) return { baseMs, forgivenSecs: 0 };
  const maxMs = maxArrearsSecs * 1000;
  if (sampledAtMs - baseMs <= maxMs) return { baseMs, forgivenSecs: 0 };
  const cut = sampledAtMs - maxMs;
  return { baseMs: cut, forgivenSecs: Math.floor((cut - baseMs) / 1000) };
}

/**
 * Where a settlement that billed `secs` from `baseMs` is settled THROUGH.
 *
 * When the clamp did not fire this is the sample instant itself, byte-identical
 * to the behaviour that shipped before: the sub-second remainder keeps rolling
 * into the next cycle exactly as it always did, and every row, segment and
 * watermark in an ordinary cycle still carries one shared timestamp.
 *
 * When the clamp DID fire the settlement covers only `baseMs + secs * 1000`, and
 * that is what the row's ts, the segment's settled_through and the watermark all
 * record — so the remainder is still owed and is billed next cycle, instead of
 * being stepped over by a watermark that advanced further than the money did.
 */
/**
 * 1 when the stored watermark carries precision a JS Date cannot hold, else 0.
 *
 * Postgres keeps timestamptz to the MICROSECOND; a JS Date keeps milliseconds
 * and truncates. So a watermark of 20:44:45.227043 arrives as 20:44:45.227 —
 * 43 µs EARLIER than the truth — and anything derived from it covers 43 µs the
 * previous settlement already billed.
 *
 * Normally the floor absorbs that: the settlement bills
 * floor(sampled - base) whole seconds and settles through the sample instant, so
 * a sub-millisecond error only changes the answer in the ~0.1% of cases where it
 * straddles a second boundary, and the remainder rolls forward either way.
 *
 * A CAPPED settlement is the exception, and it is deterministic rather than
 * unlikely. It bills exactly MAX_SAMPLE_SECS and settles through
 * `base + MAX_SAMPLE_SECS`, and 900 is an exact grid point: measured from the
 * TRUE watermark that span is 899.999957 s, so the settlement bills a full
 * second more than it covers — on every capped settlement, for every sandbox
 * whose watermark was ever written by SQL now(). An independent oracle caught it
 * on 50,000 sandboxes, which is the argument for having one.
 *
 * So the correction is applied to the settlement's END, not to its base: adding
 * this millisecond there makes the covered span >= the seconds billed, never
 * less. Using it as the base instead would subtract up to a millisecond from
 * EVERY interval, and a floor of 59.9996 is 59 — a whole second lost in the
 * common path to fix a microsecond in the rare one.
 */
export function anchorSubMs(txt: unknown): 0 | 1 {
  const m = /\.(\d+)/.exec(String(txt ?? ''));
  if (!m) return 0;
  // Digits past the millisecond. Any non-zero remainder means the true instant
  // is strictly after the truncated one.
  return /[1-9]/.test(m[1].slice(3)) ? 1 : 0;
}

export function settledThroughMs(
  baseMs: number, secs: number, sampledAtMs: number, baseSubMs: 0 | 1 = 0,
): number {
  if (secs < MAX_SAMPLE_SECS) return sampledAtMs;
  // baseSubMs rounds the END up past the sub-millisecond the base lost, so the
  // span this settlement covers is never shorter than the seconds it billed.
  // Clamped at the sample instant: a settlement never claims the future.
  return Math.min(baseMs + baseSubMs + secs * 1000, sampledAtMs);
}

/**
 * Where the sampler settles a resource (compute or storage) through after a cycle.
 *
 * `secs` is floor(elapsed), so settling through the sample instant stepped over
 * the 0-999 ms remainder every cycle and it was never billed (measured locally:
 * ~0.45% of metered compute, ~0.8% of storage). Advancing by exactly the seconds
 * billed carries the remainder into the next cycle instead, where it is billed.
 * Sampler only: the flushes keep their exact-to-the-instant settlement, which
 * the stop/crash paths and the cutover boundary depend on; a remainder still
 * open when the sandbox stops (or is archived) is settled by that flush.
 */
export function computeSettledThroughMs(
  baseMs: number, secs: number, sampledAtMs: number, baseSubMs: 0 | 1 = 0,
): number {
  return Math.min(baseMs + baseSubMs + secs * 1000, sampledAtMs);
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

/**
 * The GPUs of `secs` of compute, on top of its vCPU and RAM. Their GPU-seconds are in exactly one of two places, so no
 * reader can count them twice, and `gpu_secs` is on it either way:
 *
 *   not priced  on the interval's cpu row (`onCpuRow`), beside its quantity: no sum of cost can meet them, and the
 *               sandbox writes no extra row
 *   priced      a `gpu` row of its own: quantity = GPU-SECONDS, against a price per GPU-HOUR
 *
 * Nothing at all for a sandbox without GPUs.
 */
export function meterGpu(secs: number, shape: MeterShape, prices: SamplePrices) {
  const gpuSecs = secs * num(shape.gpus);
  if (!(gpuSecs > 0)) return { onCpuRow: {}, rows: [] };
  const price = gpuPriceFor(shape.gpuModel, prices);
  if (!(price > 0)) return { onCpuRow: { gpuSecs }, rows: [] };
  return { onCpuRow: {}, rows: [{
    sizeClass: 'gpu' as const, storageTier: null, quantity: gpuSecs, unitPriceMicros: price,
    micros: meterGpuMicros(gpuSecs, price), gpuSecs,
  }] };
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

/** GPU-SECONDS against a per-GPU-HOUR price (gpuPriceFor), divided here as storage's is. */
export function meterGpuMicros(qty: number, pricePerHour: number): number {
  return qty * pricePerHour / 3600;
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
