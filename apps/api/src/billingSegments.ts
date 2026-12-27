/**
 * The segment planner: what one settlement does to a sandbox's open segments.
 *
 * WHY IT IS A SEPARATE, PURE MODULE. The rules that decide whether a settlement
 * EXTENDS an open segment or CLOSES it and starts a new one are the entire
 * correctness argument for compact usage. Get one of them wrong and the damage
 * is silent: a segment that spans a discontinuity still sums to the right total,
 * so every "did we bill the right amount" test passes, and only a WINDOWED read
 * — a customer's usage chart, an admin's P&L — reports usage against wall-clock
 * it never accrued in. That class of bug is invisible to the reconciler and
 * invisible to the money path.
 *
 * So the rules live here, with no database and no config, and are tested
 * exhaustively against a table of discontinuities rather than observed through
 * a settlement.
 *
 * THE INVARIANT THIS FILE EXISTS TO HOLD:
 *
 *   For every segment, the accrual was UNIFORM across [started_at, effective_end]
 *   to within one second per settlement.
 *
 * which is what makes `qty * overlap / span` a fact rather than an estimate.
 * Everything below is in service of that one sentence.
 */

import { periodStartMs } from './billingAccumulator';

/**
 * The resource a segment tracks — and therefore WHICH WATERMARK governs it.
 *
 * Not a "billing state". compute (cpu+ram) advances `billed_through`; storage
 * advances `storage_billed_through`. They diverge by design: a stopped sandbox
 * bills storage and no compute. One row cannot be uniform for both.
 */
export type ResourceKind = 'compute' | 'storage';

const RESOURCE_KINDS: readonly ResourceKind[] = Object.freeze(['compute', 'storage']);

/**
 * Why a segment closed. Recorded because "the shape changed" and "the customer
 * stopped" produce identical numbers and completely different questions — and
 * because 'cap' and 'gap' are the two that mark a NON-UNIFORM span, which a
 * reader must refuse to apportion.
 */
export type CloseReason =
  | 'resize'    // cpu / ram / disk / gpus or their model changed
  | 'price'     // a unit price changed
  | 'period'    // the UTC month rolled; keeps period_start exact
  | 'gap'       // this settlement's base is not where the last one ended
  | 'cap'       // the settlement was truncated: it spans more than it billed
  | 'cap_next'  // uniform, but the NEXT settlement was truncated and had to be isolated
  | 'stop'      // compute stopped accruing (the sandbox left a compute state)
  | 'flag'      // storage stopped accruing (bill_storage off, or disk gone)
  | 'delete'    // terminal flush
  | 'reanchor'  // metering was disabled and resumed; anchors moved
  | 'park'      // the sandbox parked in a state the sampler does not bill (failed-start, archiving)
  | 'cutover';  // this settlement is on the far side of the compact-read boundary

/** An open segment as read back with the watermark. Only these fields decide. */
export type OpenSegment = {
  id: string;
  kind: ResourceKind;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  cpuPriceMicros: number | null;
  ramPriceMicros: number | null;
  storagePriceMicros: number | null;
  periodStartMs: number;
  settledThroughMs: number;
  /** Whole GPUs the segment counts: 0 for a sandbox without, and for one opened before they were recorded. */
  gpus?: number;
  gpuModel?: string | null;
  /** Per GPU-HOUR; null while they are not priced. */
  gpuPriceMicros?: number | null;
};

/**
 * One resource's share of one settlement. Built from the rows the settlement is
 * about to write, never recomputed from the shape — the same rule
 * billingAccumulator states, and for the same reason: two independently metered
 * numbers that disagree are unfalsifiable.
 */
export type ResourceSettlement = {
  kind: ResourceKind;
  /** Instant this resource billed FROM. For compute, max(anchor, started_at). */
  fromMs: number;
  /** The watermark value AFTER this settlement — the sample instant / endAt. */
  toMs: number;
  /** Whole seconds billed. Always > 0 (a zero-second settlement is not passed). */
  secs: number;
  cpuSecs: number;
  ramGibSecs: number;
  storageGibSecs: number;
  micros: number;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  cpuPriceMicros: number | null;
  ramPriceMicros: number | null;
  storagePriceMicros: number | null;
  /** Whole GPUs held while it ran, with their model and their price if they have one. Compute only. */
  gpus?: number;
  gpuModel?: string | null;
  gpuPriceMicros?: number;
  /**
   * The cap clipped this settlement: it billed fewer whole seconds than the
   * span it was asked to cover, or its base was moved forward by the arrears
   * write-off. Set by the writer that metered it (settlementTruncated), never
   * guessed from `secs`. A truncated settlement is isolated in its own 'cap'
   * segment; a long but complete one extends the open segment.
   */
  truncated: boolean;
};

/**
 * Whether a settlement must be isolated rather than folded into a segment.
 *
 * The writer's flag, plus the uniformity bound for one settlement checked
 * directly: a settlement whose span exceeds its billed seconds by a whole
 * second or more cannot be apportioned, whatever the flag says. Neither is
 * `secs >= MAX_SAMPLE_SECS`. That was the rule while one settlement could bill
 * at most 900 s, and since catch-up bills the whole debt it isolated every
 * complete, uniform catch-up settlement of a sampler cycle that ran past 900 s:
 * prod 2026-10-28 wrote ~2.5 M one-settlement 'cap' segments a day that way.
 */
function isolates(s: ResourceSettlement): boolean {
  return s.truncated || s.toMs - s.fromMs - s.secs * 1000 >= 1000;
}

type AccumulateOp = {
  id: string;
  cpuSecs: number;
  ramGibSecs: number;
  storageGibSecs: number;
  micros: number;
  secs: number;
  settledThroughMs: number;
};

type CloseOp = { id: string; endedAtMs: number; reason: CloseReason };

export type OpenOp = {
  sandboxId: string;
  orgId: string;
  userId: string | null;
  kind: ResourceKind;
  startedAtMs: number;
  settledThroughMs: number;
  periodStartMs: number;
  /** Set when this settlement both opened AND closed the segment (a cap). */
  endedAtMs: number | null;
  closeReason: CloseReason | null;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  cpuPriceMicros: number | null;
  ramPriceMicros: number | null;
  storagePriceMicros: number | null;
  cpuSecs: number;
  ramGibSecs: number;
  storageGibSecs: number;
  micros: number;
  billedSecs: number;
  segmentVersion: number;
  gpus?: number;
  gpuModel?: string | null;
  gpuPriceMicros?: number;
};

export type SegmentPlan = { accumulate: AccumulateOp[]; close: CloseOp[]; open: OpenOp[] };

const EMPTY_PLAN: SegmentPlan = Object.freeze({ accumulate: [], close: [], open: [] });

/**
 * The coverage boundary as the WRITER must read it: from the database, strictly.
 *
 * The critical property is that an unparseable value REFUSES rather than reading
 * as "no boundary". Treating it as absent is a fail-open: the writer would go on
 * extending segments across a boundary that is really set, and the seconds below
 * it would be counted as raw rows and inside the segment both. Throwing defers
 * the batch, which the settlement path already handles as "billed next cycle".
 *
 * The quote-stripping is not cosmetic. `app_config.value` is jsonb, and whether
 * `value #>> '{}'` yields a bare string depends on how the writer encoded it:
 * drizzle binds the parameter as text and the cast produces a jsonb string,
 * while postgres.js infers jsonb from the cast and JSON-encodes the JS string
 * again, storing a DOUBLE-encoded value whose extraction still carries its
 * quotes. Both appear in this repo. Accepting either is right; silently
 * accepting neither is what would corrupt the record.
 */
export function parseBoundaryText(raw: unknown): number | null {
  const txt = raw == null ? '' : String(raw).trim();
  if (txt === '') return null;
  const unquoted = txt.length >= 2 && txt.startsWith('"') && txt.endsWith('"')
    ? txt.slice(1, -1) : txt;
  const ms = Date.parse(unquoted);
  if (!Number.isFinite(ms)) {
    throw new Error(
      `billing: refusing to settle segments against an unparseable compact-read boundary ${JSON.stringify(txt)}; ` +
      'reading it as "no boundary" would let a segment span it and double-count everything below it');
  }
  return ms;
}

/**
 * Segment version, DERIVED FROM THE WATERMARK FENCE rather than from MAX()+1.
 *
 * A settlement bumps `open_ver` exactly once, inside the compare-and-swap it had
 * to win, and opens at most one segment per resource. So (winning open_ver,
 * resource) is unique per sandbox by construction — no second race to win, no
 * subquery that could read a value another writer is about to take.
 *
 * MAX(segment_version)+1 would have needed its own serialization, and the
 * obvious version (read it with the candidate query) is read-then-write with no
 * atomicity: exactly the defect the watermark itself was introduced to fix.
 */
export function segmentVersionFor(newOpenVer: number, kind: ResourceKind): number {
  return newOpenVer * 2 + (kind === 'storage' ? 1 : 0);
}

/** Did anything price-affecting change between an open segment and a settlement? */
function shapeOrPriceReason(open: OpenSegment, s: ResourceSettlement): CloseReason | null {
  if (s.kind === 'compute') {
    if (open.cpu !== s.cpu || open.ramMb !== s.ramMb || (open.gpus ?? 0) !== (s.gpus ?? 0)
        || (open.gpuModel ?? null) !== (s.gpuModel ?? null)) return 'resize';
    if (open.cpuPriceMicros !== s.cpuPriceMicros || open.ramPriceMicros !== s.ramPriceMicros
        || (open.gpuPriceMicros ?? null) !== (s.gpuPriceMicros ?? null)) return 'price';
    return null;
  }
  if (open.diskGb !== s.diskGb) return 'resize';
  if (open.storagePriceMicros !== s.storagePriceMicros) return 'price';
  return null;
}

/**
 * Why this settlement cannot extend this open segment, or null if it can.
 *
 * ORDER IS MEANINGFUL — the reason recorded is the FIRST true one, and the first
 * two are the ones that mark a non-uniform span:
 *
 *   'gap'  the settlement's base is not where the last one ended. Something
 *          billed, or refused to bill, in between: a restart bumped started_at
 *          past the anchor, a flush advanced the watermark, metering was off.
 *          Extending across it would claim uniform accrual over a hole.
 *   'cap'  the settlement was TRUNCATED (see isolates). It SPANS more wall-clock
 *          than it BILLED, and no state change marks it — this is the
 *          discontinuity with no other signal, and the reason billed_secs exists.
 *          A settlement that is merely long is not one of these.
 *   'period' / 'resize' / 'price' are ordinary boundaries: the span stays
 *          uniform, it simply must not be shared across a month or a price.
 */
export function closeReasonFor(
  open: OpenSegment, s: ResourceSettlement, boundaryMs?: number | null,
): CloseReason | null {
  // THE COVERAGE BOUNDARY IS A HARD CUT, checked before anything else.
  //
  // Readers count raw rows below the boundary and segments above it. A segment
  // that absorbed settlements from BOTH sides is therefore counted twice for its
  // lower half: once as raw rows, once inside the segment.
  //
  // Continuity does not prevent this, which is what makes it easy to miss. A
  // stop flush that captured its timestamp before the cutover but settles after
  // it leaves a segment whose settled_through is below the boundary; the next
  // sampler's base equals that settled_through exactly, so the span extends
  // cleanly past the boundary and nothing looks wrong. Nor does the cutover's
  // open_ver fence help: that segment is created AFTER the cutover, so a
  // creation-time check cannot see it either.
  if (boundaryMs != null
      && (open.settledThroughMs >= boundaryMs) !== (s.toMs >= boundaryMs)) return 'cutover';
  if (open.settledThroughMs !== s.fromMs) return 'gap';
  // 'cap_next', NOT 'cap'. The capped interval belongs to the segment this
  // settlement is about to OPEN, not to the one it is closing -- that one accrued
  // uniformly right up to its settled_through and is perfectly apportionable.
  //
  // Stamping 'cap' here made the reader refuse to apportion it, because the
  // uniformity guard excludes 'cap' outright: a six-hour uniform segment
  // followed by one twenty-minute control-plane outage was attributed WHOLESALE
  // to the single bucket containing its end, dropping six hours of usage into
  // one bar of a chart. Totals stayed correct, which is why it survived review.
  if (isolates(s)) return 'cap_next';
  if (open.periodStartMs !== periodStartMs(s.toMs)) return 'period';
  return shapeOrPriceReason(open, s);
}

/** The GPU part of a settlement and of the segment it opens: nothing without GPUs, no price while they have none. */
function gpuFields(s: { gpus?: number | null; gpuModel?: string | null; gpuPriceMicros?: number }) {
  if (!s.gpus) return {};
  return { gpus: s.gpus, ...(s.gpuModel ? { gpuModel: s.gpuModel } : {}), ...(s.gpuPriceMicros ? { gpuPriceMicros: s.gpuPriceMicros } : {}) };
}

/**
 * What one settlement does to one sandbox's open segments.
 *
 * `billable` says whether each resource is STILL billable at all, which is not
 * the same question as "did it bill this cycle". A running sandbox whose RAM
 * rounds to zero GiB-seconds bills nothing for compute and must keep its compute
 * segment open; a sandbox that STOPPED must have it closed. Conflating the two
 * would close and reopen a segment every cycle for small boxes — reinstating
 * per-minute row growth through the back door — or leave a compute segment
 * accruing across a stop, which is the exact non-uniformity this file prevents.
 */
export function planSegments(args: {
  sandboxId: string;
  orgId: string;
  userId: string | null;
  open: readonly OpenSegment[];
  settlements: readonly ResourceSettlement[];
  /** Is each resource still billable after this settlement? */
  billable: { compute: boolean; storage: boolean };
  /** `open_ver` AFTER the winning compare-and-swap (observed + 1). */
  newOpenVer: number;
  /**
   * The compact-read boundary, or null when it is unset. Resolved ONCE per
   * settlement by the caller, from the same config snapshot as the sinks.
   */
  boundaryMs?: number | null;
}): SegmentPlan {
  const plan: SegmentPlan = { accumulate: [], close: [], open: [] };

  for (const kind of RESOURCE_KINDS) {
    const cur = args.open.find((o) => o.kind === kind) ?? null;
    const s = args.settlements.find((x) => x.kind === kind) ?? null;

    if (!s) {
      // Nothing billed for this resource. Close the open segment only if the
      // resource stopped being billable — never merely because it metered zero.
      if (cur && !args.billable[kind]) {
        plan.close.push({ id: cur.id, endedAtMs: cur.settledThroughMs, reason: kind === 'compute' ? 'stop' : 'flag' });
      }
      continue;
    }

    const reason = cur ? closeReasonFor(cur, s, args.boundaryMs) : null;
    if (cur && reason === null) {
      plan.accumulate.push({
        id: cur.id,
        cpuSecs: s.cpuSecs, ramGibSecs: s.ramGibSecs, storageGibSecs: s.storageGibSecs,
        micros: s.micros, secs: s.secs, settledThroughMs: s.toMs,
      });
      continue;
    }
    if (cur && reason !== null) {
      // The old segment ends where it last settled, NOT at this settlement's
      // base: the interval in between is what made it a discontinuity, and
      // stretching ended_at over it would re-create the un-apportionable span.
      plan.close.push({ id: cur.id, endedAtMs: cur.settledThroughMs, reason });
    }

    // A truncated settlement is ISOLATED: opened and closed by itself, so its
    // non-uniformity is confined to one row that readers detect via the bound
    // (span - billed_secs > settle_count) and attribute wholesale instead of
    // apportioning. Every other segment stays uniform.
    const capped = isolates(s);
    // A settlement that itself STRADDLES the boundary is isolated too, for the
    // same reason a capped one is: so that every other segment sits wholly on
    // one side and the invariant is stateable rather than approximate.
    //
    // It is not double-counted -- its raw row carries ts = toMs, which is above
    // the boundary and therefore excluded, while the segment is included -- but
    // if it were left OPEN it would go on absorbing settlements from above the
    // boundary, and then no property of the row would distinguish "one
    // settlement that happens to cross" from "a segment that swallowed usage
    // from both sides". Closing it immediately makes
    //
    //     started_at < C <= settled_through  AND  settle_count > 1
    //
    // an exact statement of the defect, which is what verifyCutover checks.
    const crossesBoundary = args.boundaryMs != null
      && s.fromMs < args.boundaryMs && s.toMs >= args.boundaryMs;
    plan.open.push({
      sandboxId: args.sandboxId,
      orgId: args.orgId,
      userId: args.userId,
      kind,
      startedAtMs: s.fromMs,
      settledThroughMs: s.toMs,
      periodStartMs: periodStartMs(s.toMs),
      endedAtMs: capped || crossesBoundary ? s.toMs : null,
      closeReason: capped ? 'cap' : crossesBoundary ? 'cutover' : null,
      cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb,
      cpuPriceMicros: s.cpuPriceMicros,
      ramPriceMicros: s.ramPriceMicros,
      storagePriceMicros: s.storagePriceMicros,
      cpuSecs: s.cpuSecs, ramGibSecs: s.ramGibSecs, storageGibSecs: s.storageGibSecs,
      micros: s.micros,
      billedSecs: s.secs,
      segmentVersion: segmentVersionFor(args.newOpenVer, kind),
      ...gpuFields(s),
    });
  }

  return plan;
}

/**
 * Split the rows one settlement produced into per-resource settlements.
 *
 * Derived from the ROWS, never re-metered — same rule as billingAccumulator.
 * A resource with no rows produces no settlement, which is what leaves its
 * segment untouched rather than closed.
 */
export function settlementsFromRows(args: {
  rows: readonly { sizeClass: string; quantity: number; micros: number; unitPriceMicros?: number }[];
  computeFromMs: number;
  computeSecs: number;
  storageFromMs: number;
  storageSecs: number;
  /**
   * Where the settlement ends. `toMs` is the shared default; the two optional
   * per-resource overrides exist because a clamped compute interval and an
   * unclamped storage one on the SAME sandbox end at different instants once
   * the watermark advances only to what was billed. A segment's settled_through
   * has to be the base the next settlement continues from — that equality IS
   * the planner's continuity test — so a shared end would read as a gap and
   * close and reopen a segment every cycle for anything in catch-up.
   */
  toMs: number;
  computeToMs?: number;
  storageToMs?: number;
  /**
   * Whether each resource's settlement was truncated (settlementTruncated).
   * Required, not defaulted: both writers meter differently (the sampler
   * carries a clipped remainder, a flush writes compute's off), and only the
   * writer knows which seconds it was asked to cover.
   */
  computeTruncated: boolean;
  storageTruncated: boolean;
  shape: { cpu: number | null; ramMb: number | null; diskGb: number | null; gpus?: number | null; gpuModel?: string | null };
  prices: { cpu: number; ram: number; storage: number };
}): ResourceSettlement[] {
  const out: ResourceSettlement[] = [];
  const pick = (classes: string[]) => args.rows.filter((r) => classes.includes(r.sizeClass));
  const computeTo = args.computeToMs ?? args.toMs;
  const storageTo = args.storageToMs ?? args.toMs;

  const compute = pick(['cpu', 'ram_gib', 'gpu']);
  if (compute.length > 0 && args.computeSecs > 0) {
    out.push({
      kind: 'compute',
      fromMs: args.computeFromMs,
      toMs: computeTo,
      secs: args.computeSecs,
      cpuSecs: compute.filter((r) => r.sizeClass === 'cpu').reduce((a, r) => a + Number(r.quantity), 0),
      ramGibSecs: compute.filter((r) => r.sizeClass === 'ram_gib').reduce((a, r) => a + Number(r.quantity), 0),
      storageGibSecs: 0,
      micros: compute.reduce((a, r) => a + Number(r.micros), 0),
      cpu: args.shape.cpu, ramMb: args.shape.ramMb, diskGb: null,
      cpuPriceMicros: args.prices.cpu, ramPriceMicros: args.prices.ram, storagePriceMicros: null,
      truncated: args.computeTruncated,
      ...gpuFields({
        gpus: args.shape.gpus, gpuModel: args.shape.gpuModel,
        // From its row: there is one only while the model has a price (billingMeter.ts meterGpu).
        gpuPriceMicros: pick(['gpu'])[0]?.unitPriceMicros,
      }),
    });
  }

  const storage = pick(['storage']);
  if (storage.length > 0 && args.storageSecs > 0) {
    out.push({
      kind: 'storage',
      fromMs: args.storageFromMs,
      toMs: storageTo,
      secs: args.storageSecs,
      cpuSecs: 0, ramGibSecs: 0,
      storageGibSecs: storage.reduce((a, r) => a + Number(r.quantity), 0),
      micros: storage.reduce((a, r) => a + Number(r.micros), 0),
      cpu: null, ramMb: null, diskGb: args.shape.diskGb,
      cpuPriceMicros: null, ramPriceMicros: null, storagePriceMicros: args.prices.storage,
      truncated: args.storageTruncated,
    });
  }

  return out;
}
