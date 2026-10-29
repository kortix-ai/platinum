// The segment planner is the entire correctness argument for compact usage (see
// the module's own header comment): get a close/extend decision wrong and the
// damage is silent — totals still add up, only a windowed read is lying. So
// this suite is adversarial rather than coverage-driven: one test per reason,
// the precedence between reasons, the negative cases (leave alone vs close),
// and a deterministic property-fold over ~200 settlements that checks the
// uniformity invariant the module's docstring states as its reason to exist.
import { describe, test, expect } from 'bun:test';
import {
  segmentVersionFor, closeReasonFor, planSegments, settlementsFromRows,
  parseBoundaryText,
  type OpenSegment, type ResourceSettlement, type CloseReason,
} from './billingSegments';
import { writerBoundaryMs } from './billingFinalize';
import { MAX_SAMPLE_SECS } from './billingMeter';
import { periodStartMs } from './billingAccumulator';

// ── fixtures ─────────────────────────────────────────────────────────────

const BASE = Date.UTC(2026, 2, 15, 12, 0, 0); // mid-March, nowhere near a month edge
const BASE_PERIOD = Date.UTC(2026, 2, 1); // periodStartMs(BASE) — the period the fixtures live in

function mkOpenCompute(over: Partial<OpenSegment> = {}): OpenSegment {
  return {
    id: 'open-compute',
    kind: 'compute',
    cpu: 2,
    ramMb: 2048,
    diskGb: null,
    cpuPriceMicros: 14,
    ramPriceMicros: 4,
    storagePriceMicros: null,
    periodStartMs: BASE_PERIOD,
    settledThroughMs: BASE,
    ...over,
  };
}

function mkOpenStorage(over: Partial<OpenSegment> = {}): OpenSegment {
  return {
    id: 'open-storage',
    kind: 'storage',
    cpu: null,
    ramMb: null,
    diskGb: 10,
    cpuPriceMicros: null,
    ramPriceMicros: null,
    storagePriceMicros: 110,
    periodStartMs: BASE_PERIOD,
    settledThroughMs: BASE,
    ...over,
  };
}

function mkComputeSettlement(over: Partial<ResourceSettlement> = {}): ResourceSettlement {
  const fromMs = BASE;
  const secs = 100;
  return {
    kind: 'compute',
    fromMs,
    toMs: fromMs + secs * 1000,
    secs,
    cpuSecs: secs * 2,
    ramGibSecs: secs * 2,
    storageGibSecs: 0,
    micros: secs * 2 * 14 + secs * 2 * 4,
    cpu: 2,
    ramMb: 2048,
    diskGb: null,
    cpuPriceMicros: 14,
    ramPriceMicros: 4,
    storagePriceMicros: null,
    truncated: false,
    ...over,
  };
}

function mkStorageSettlement(over: Partial<ResourceSettlement> = {}): ResourceSettlement {
  const fromMs = BASE;
  const secs = 100;
  return {
    kind: 'storage',
    fromMs,
    toMs: fromMs + secs * 1000,
    secs,
    cpuSecs: 0,
    ramGibSecs: 0,
    storageGibSecs: secs * 10,
    micros: secs * 10 * 110,
    cpu: null,
    ramMb: null,
    diskGb: 10,
    cpuPriceMicros: null,
    ramPriceMicros: null,
    storagePriceMicros: 110,
    truncated: false,
    ...over,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// segmentVersionFor
// ═══════════════════════════════════════════════════════════════════════

describe('segmentVersionFor', () => {
  test('compute and storage from the same open_ver never collide', () => {
    for (let v = 0; v < 2000; v++) {
      expect(segmentVersionFor(v, 'compute')).not.toBe(segmentVersionFor(v, 'storage'));
    }
  });

  test('consecutive open_vers never collide with each other across kinds', () => {
    for (let v = 0; v < 2000; v++) {
      expect(segmentVersionFor(v, 'storage')).not.toBe(segmentVersionFor(v + 1, 'compute'));
      expect(segmentVersionFor(v, 'compute')).not.toBe(segmentVersionFor(v + 1, 'storage'));
      expect(segmentVersionFor(v, 'compute')).not.toBe(segmentVersionFor(v + 1, 'compute'));
      expect(segmentVersionFor(v, 'storage')).not.toBe(segmentVersionFor(v + 1, 'storage'));
    }
  });

  test('no collisions at all across a wide sweep of (open_ver, kind)', () => {
    const seen = new Set<number>();
    for (let v = 0; v < 5000; v++) {
      for (const kind of ['compute', 'storage'] as const) {
        const ver = segmentVersionFor(v, kind);
        expect(seen.has(ver)).toBe(false);
        seen.add(ver);
      }
    }
    expect(seen.size).toBe(10000);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// closeReasonFor
// ═══════════════════════════════════════════════════════════════════════

describe('closeReasonFor: one reason at a time', () => {
  test('null when the settlement cleanly extends the segment', () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, secs: 899, toMs: open.settledThroughMs + 899 * 1000 });
    expect(closeReasonFor(open, s)).toBeNull();
  });

  test('null: same holds for storage', () => {
    const open = mkOpenStorage();
    const s = mkStorageSettlement({ fromMs: open.settledThroughMs, secs: 899, toMs: open.settledThroughMs + 899 * 1000 });
    expect(closeReasonFor(open, s)).toBeNull();
  });

  test("'gap' when the settlement's base is ahead of settled_through", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs + 1000 });
    expect(closeReasonFor(open, s)).toBe('gap');
  });

  test("'gap' when the settlement's base is behind settled_through", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs - 1000 });
    expect(closeReasonFor(open, s)).toBe('gap');
  });

  test("'cap_next' only for a TRUNCATED settlement; a long complete one extends", () => {
    const open = mkOpenCompute();
    const mk = (secs: number, over: Partial<ResourceSettlement> = {}) => mkComputeSettlement({
      fromMs: open.settledThroughMs, secs, toMs: open.settledThroughMs + secs * 1000, ...over,
    });
    // Length alone isolates nothing: each of these billed its whole span.
    expect(closeReasonFor(open, mk(899))).toBeNull();
    expect(closeReasonFor(open, mk(900))).toBeNull();
    expect(closeReasonFor(open, mk(901))).toBeNull();
    expect(closeReasonFor(open, mk(86_400))).toBeNull();
    expect(MAX_SAMPLE_SECS).toBe(900); // pin the constant the old rule keyed on
    // The writer's flag isolates, at any length: the sampler carried a remainder.
    expect(closeReasonFor(open, mk(900, { truncated: true }))).toBe('cap_next');
    expect(closeReasonFor(open, mk(60, { truncated: true }))).toBe('cap_next');
    // So does a span a whole second longer than what was billed, flag or not:
    // a flush that wrote compute's tail off with the watermark at endAt.
    expect(closeReasonFor(open, mk(900, { toMs: open.settledThroughMs + 901_000 }))).toBe('cap_next');
    // ...but not the sub-second remainder every ordinary settlement carries.
    expect(closeReasonFor(open, mk(900, { toMs: open.settledThroughMs + 900_999 }))).toBeNull();
  });

  test("'period' when toMs lands in a different UTC month; computed from toMs, not fromMs", () => {
    // fromMs is in January; open.periodStartMs is periodStartMs(fromMs) — exactly
    // what a real row would have stored. If the code compared against fromMs's
    // period this would wrongly return null; it must compare against toMs's.
    const fromMs = Date.UTC(2026, 0, 31, 23, 50, 0);
    const secs = 700; // 11m40s -> crosses into February, well under the 900s cap
    const toMs = fromMs + secs * 1000;
    expect(periodStartMs(fromMs)).toBe(Date.UTC(2026, 0, 1));
    expect(periodStartMs(toMs)).toBe(Date.UTC(2026, 1, 1));

    const open = mkOpenCompute({ settledThroughMs: fromMs, periodStartMs: periodStartMs(fromMs) });
    const s = mkComputeSettlement({ fromMs, toMs, secs });
    expect(closeReasonFor(open, s)).toBe('period');
  });

  test("'resize' on compute: cpu change", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, cpu: 4 });
    expect(closeReasonFor(open, s)).toBe('resize');
  });

  test("'resize' on compute: ram change", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, ramMb: 4096 });
    expect(closeReasonFor(open, s)).toBe('resize');
  });

  test("'resize' on storage: disk change", () => {
    const open = mkOpenStorage();
    const s = mkStorageSettlement({ fromMs: open.settledThroughMs, diskGb: 20 });
    expect(closeReasonFor(open, s)).toBe('resize');
  });

  test("'price' on compute: cpu price change", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, cpuPriceMicros: 15 });
    expect(closeReasonFor(open, s)).toBe('price');
  });

  test("'price' on compute: ram price change", () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, ramPriceMicros: 5 });
    expect(closeReasonFor(open, s)).toBe('price');
  });

  test("'price' on storage: storage price change", () => {
    const open = mkOpenStorage();
    const s = mkStorageSettlement({ fromMs: open.settledThroughMs, storagePriceMicros: 120 });
    expect(closeReasonFor(open, s)).toBe('price');
  });
});

describe('closeReasonFor: irrelevant-field blindness per kind', () => {
  test('a compute segment ignores disk_gb and storage price changes entirely', () => {
    const open = mkOpenCompute();
    // s.diskGb / s.storagePriceMicros differ from anything the open segment has
    // (it has null for both), but compute must never look at them.
    const s = mkComputeSettlement({
      fromMs: open.settledThroughMs,
      diskGb: 999,
      storagePriceMicros: 12345,
    });
    expect(closeReasonFor(open, s)).toBeNull();
  });

  test('a storage segment ignores cpu/ram and their prices entirely', () => {
    const open = mkOpenStorage();
    const s = mkStorageSettlement({
      fromMs: open.settledThroughMs,
      cpu: 999,
      ramMb: 999999,
      cpuPriceMicros: 12345,
      ramPriceMicros: 54321,
    });
    expect(closeReasonFor(open, s)).toBeNull();
  });
});

describe('closeReasonFor: precedence gap > cap > period > resize > price', () => {
  test('gapped AND capped AND resized AND repriced => gap wins', () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({
      fromMs: open.settledThroughMs + 5000, // gap
      secs: 950, toMs: open.settledThroughMs + 5000 + 950 * 1000, truncated: true, // also capped
      cpu: 8, cpuPriceMicros: 99, // also resize + price
    });
    expect(closeReasonFor(open, s)).toBe('gap');
  });

  test('capped AND period-crossing AND resized AND repriced (no gap) => cap wins', () => {
    const fromMs = Date.UTC(2026, 0, 31, 23, 50, 0);
    const secs = 950; // capped, and crosses into February
    const toMs = fromMs + secs * 1000;
    const open = mkOpenCompute({ settledThroughMs: fromMs, periodStartMs: periodStartMs(fromMs) });
    const s = mkComputeSettlement({ fromMs, toMs, secs, cpu: 8, cpuPriceMicros: 99, truncated: true });
    expect(periodStartMs(toMs)).not.toBe(open.periodStartMs);
    expect(closeReasonFor(open, s)).toBe('cap_next');
    // The same settlement complete is just a month rollover.
    expect(closeReasonFor(open, { ...s, truncated: false })).toBe('period');
  });

  test('period-crossing AND resized AND repriced (no gap, no cap) => period wins', () => {
    const fromMs = Date.UTC(2026, 0, 31, 23, 50, 0);
    const secs = 700; // under the cap, crosses into February
    const toMs = fromMs + secs * 1000;
    const open = mkOpenCompute({ settledThroughMs: fromMs, periodStartMs: periodStartMs(fromMs) });
    const s = mkComputeSettlement({ fromMs, toMs, secs, cpu: 8, cpuPriceMicros: 99 });
    expect(closeReasonFor(open, s)).toBe('period');
  });

  test('resized AND repriced (no gap/cap/period) => resize wins', () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs, cpu: 8, cpuPriceMicros: 99 });
    expect(closeReasonFor(open, s)).toBe('resize');
  });

  test('storage precedence: gap beats cap beats period beats resize beats price', () => {
    const open = mkOpenStorage();
    const gapped = mkStorageSettlement({
      fromMs: open.settledThroughMs + 3000, secs: 950, truncated: true,
      toMs: open.settledThroughMs + 3000 + 950 * 1000, diskGb: 999, storagePriceMicros: 1,
    });
    expect(closeReasonFor(open, gapped)).toBe('gap');

    const fromMs = Date.UTC(2026, 0, 31, 23, 0, 0);
    const cappedOpen = mkOpenStorage({ settledThroughMs: fromMs, periodStartMs: periodStartMs(fromMs) });
    const capped = mkStorageSettlement({
      fromMs, secs: 950, toMs: fromMs + 950 * 1000, diskGb: 999, storagePriceMicros: 1, truncated: true,
    });
    expect(closeReasonFor(cappedOpen, capped)).toBe('cap_next');
  });
});

// ═══════════════════════════════════════════════════════════════════════
// planSegments
// ═══════════════════════════════════════════════════════════════════════

describe('planSegments: opening from nothing', () => {
  test('no open segments + one settlement per kind => two opens, nothing else', () => {
    const cs = mkComputeSettlement();
    const ss = mkStorageSettlement();
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: 'user-1',
      open: [], settlements: [cs, ss],
      billable: { compute: true, storage: true },
      newOpenVer: 7,
    });
    expect(plan.accumulate).toEqual([]);
    expect(plan.close).toEqual([]);
    expect(plan.open).toHaveLength(2);

    const compOp = plan.open.find((o) => o.kind === 'compute')!;
    expect(compOp.startedAtMs).toBe(cs.fromMs);
    expect(compOp.settledThroughMs).toBe(cs.toMs);
    expect(compOp.periodStartMs).toBe(periodStartMs(cs.toMs));
    expect(compOp.billedSecs).toBe(cs.secs);
    expect(compOp.cpuSecs).toBe(cs.cpuSecs);
    expect(compOp.ramGibSecs).toBe(cs.ramGibSecs);
    expect(compOp.micros).toBe(cs.micros);
    expect(compOp.cpu).toBe(cs.cpu);
    expect(compOp.ramMb).toBe(cs.ramMb);
    expect(compOp.endedAtMs).toBeNull();
    expect(compOp.closeReason).toBeNull();
    expect(compOp.segmentVersion).toBe(segmentVersionFor(7, 'compute'));

    const stoOp = plan.open.find((o) => o.kind === 'storage')!;
    expect(stoOp.startedAtMs).toBe(ss.fromMs);
    expect(stoOp.settledThroughMs).toBe(ss.toMs);
    expect(stoOp.periodStartMs).toBe(periodStartMs(ss.toMs));
    expect(stoOp.billedSecs).toBe(ss.secs);
    expect(stoOp.storageGibSecs).toBe(ss.storageGibSecs);
    expect(stoOp.micros).toBe(ss.micros);
    expect(stoOp.diskGb).toBe(ss.diskGb);
    expect(stoOp.endedAtMs).toBeNull();
    expect(stoOp.closeReason).toBeNull();
    expect(stoOp.segmentVersion).toBe(segmentVersionFor(7, 'storage'));
  });
});

describe('planSegments: clean extension', () => {
  test('compute: exactly one accumulate op, no close, no open', () => {
    const open = mkOpenCompute();
    const s = mkComputeSettlement({ fromMs: open.settledThroughMs });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 3,
    });
    expect(plan.close).toEqual([]);
    expect(plan.open).toEqual([]);
    expect(plan.accumulate).toHaveLength(1);
    expect(plan.accumulate[0]).toEqual({
      id: open.id,
      cpuSecs: s.cpuSecs, ramGibSecs: s.ramGibSecs, storageGibSecs: s.storageGibSecs,
      micros: s.micros, secs: s.secs, settledThroughMs: s.toMs,
    });
  });

  test('storage: exactly one accumulate op, no close, no open', () => {
    const open = mkOpenStorage();
    const s = mkStorageSettlement({ fromMs: open.settledThroughMs });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 3,
    });
    expect(plan.close).toEqual([]);
    expect(plan.open).toEqual([]);
    expect(plan.accumulate).toHaveLength(1);
    expect(plan.accumulate[0]).toEqual({
      id: open.id,
      cpuSecs: s.cpuSecs, ramGibSecs: s.ramGibSecs, storageGibSecs: s.storageGibSecs,
      micros: s.micros, secs: s.secs, settledThroughMs: s.toMs,
    });
  });
});

describe('planSegments: discontinuity', () => {
  test('close endedAtMs is the OLD settled_through, not the new fromMs; plus one open', () => {
    const open = mkOpenCompute({ settledThroughMs: BASE });
    const s = mkComputeSettlement({ fromMs: BASE + 10_000 }); // gap
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 11,
    });
    expect(plan.accumulate).toEqual([]);
    expect(plan.close).toHaveLength(1);
    expect(plan.close[0]).toEqual({ id: open.id, endedAtMs: open.settledThroughMs, reason: 'gap' });
    expect(plan.close[0].endedAtMs).not.toBe(s.fromMs);

    expect(plan.open).toHaveLength(1);
    expect(plan.open[0].startedAtMs).toBe(s.fromMs);
    expect(plan.open[0].segmentVersion).toBe(segmentVersionFor(11, 'compute'));
  });
});

describe('planSegments: capped settlement opens and closes in one shot', () => {
  test('opened segment has endedAtMs === toMs and closeReason === cap', () => {
    const s = mkComputeSettlement({ secs: 900, toMs: BASE + 900 * 1000, truncated: true });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 4,
    });
    expect(plan.close).toEqual([]); // nothing pre-existing to close separately
    expect(plan.open).toHaveLength(1);
    expect(plan.open[0].endedAtMs).toBe(s.toMs);
    expect(plan.open[0].closeReason).toBe('cap');
    expect(plan.open[0].billedSecs).toBe(900);
  });

  test('capped settlement against an existing open segment: old closes AND new opens+closes', () => {
    const open = mkOpenCompute({ settledThroughMs: BASE });
    const s = mkComputeSettlement({ fromMs: BASE, secs: 900, toMs: BASE + 900 * 1000, truncated: true });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 5,
    });
    expect(plan.close).toHaveLength(1);
    // The OLD segment accrued uniformly right up to its settled_through, so it
    // must NOT be stamped 'cap' -- the reader excludes 'cap' from apportionment
    // outright, and marking a healthy span non-apportionable dumps all of it
    // into whichever bucket happens to contain its end.
    expect(plan.close[0]).toEqual({ id: open.id, endedAtMs: open.settledThroughMs, reason: 'cap_next' });
    expect(plan.open).toHaveLength(1);
    // The capped interval belongs to the segment this settlement OPENS, and that
    // one is genuinely non-uniform: it spans more wall-clock than it billed.
    expect(plan.open[0].endedAtMs).toBe(s.toMs);
    expect(plan.open[0].closeReason).toBe('cap');
  });
});

describe('planSegments: billable-but-unsettled leaves the segment alone', () => {
  test('compute: no settlement this cycle, still billable => no close/open/accumulate', () => {
    const open = mkOpenCompute();
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [], // e.g. RAM rounded to zero GiB-seconds
      billable: { compute: true, storage: true },
      newOpenVer: 9,
    });
    expect(plan).toEqual({ accumulate: [], close: [], open: [] });
  });

  test('storage: no settlement this cycle, still billable => no close/open/accumulate', () => {
    const open = mkOpenStorage();
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [],
      billable: { compute: true, storage: true },
      newOpenVer: 9,
    });
    expect(plan).toEqual({ accumulate: [], close: [], open: [] });
  });

  test('both kinds open, only compute settles => storage is untouched entirely', () => {
    const openC = mkOpenCompute();
    const openS = mkOpenStorage();
    const cs = mkComputeSettlement({ fromMs: openC.settledThroughMs });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [openC, openS], settlements: [cs],
      billable: { compute: true, storage: true },
      newOpenVer: 10,
    });
    expect(plan.accumulate).toHaveLength(1);
    expect(plan.accumulate[0].id).toBe(openC.id);
    expect(plan.close.some((c) => c.id === openS.id)).toBe(false);
    expect(plan.open.some((o) => o.kind === 'storage')).toBe(false);
  });
});

describe('planSegments: not billable, no settlement => close with stop/flag', () => {
  test("compute closes with reason 'stop'", () => {
    const open = mkOpenCompute();
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [],
      billable: { compute: false, storage: true },
      newOpenVer: 12,
    });
    expect(plan.close).toEqual([{ id: open.id, endedAtMs: open.settledThroughMs, reason: 'stop' }]);
    expect(plan.open).toEqual([]);
    expect(plan.accumulate).toEqual([]);
  });

  test("storage closes with reason 'flag'", () => {
    const open = mkOpenStorage();
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [],
      billable: { compute: true, storage: false },
      newOpenVer: 12,
    });
    expect(plan.close).toEqual([{ id: open.id, endedAtMs: open.settledThroughMs, reason: 'flag' }]);
    expect(plan.open).toEqual([]);
    expect(plan.accumulate).toEqual([]);
  });

  test('a not-billable resource with NO open segment produces no ops at all', () => {
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [], settlements: [],
      billable: { compute: false, storage: false },
      newOpenVer: 12,
    });
    expect(plan).toEqual({ accumulate: [], close: [], open: [] });
  });
});

describe('planSegments: the two kinds are independent', () => {
  test('a compute discontinuity does not touch an unrelated, cleanly-extending storage segment', () => {
    const openC = mkOpenCompute({ settledThroughMs: BASE });
    const openS = mkOpenStorage({ settledThroughMs: BASE });
    const csGap = mkComputeSettlement({ fromMs: BASE + 5000 }); // gap
    const ssClean = mkStorageSettlement({ fromMs: BASE }); // clean extension
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [openC, openS], settlements: [csGap, ssClean],
      billable: { compute: true, storage: true },
      newOpenVer: 20,
    });
    expect(plan.close).toEqual([{ id: openC.id, endedAtMs: openC.settledThroughMs, reason: 'gap' }]);
    expect(plan.open).toHaveLength(1);
    expect(plan.open[0].kind).toBe('compute');
    expect(plan.accumulate).toEqual([{
      id: openS.id, cpuSecs: ssClean.cpuSecs, ramGibSecs: ssClean.ramGibSecs,
      storageGibSecs: ssClean.storageGibSecs, micros: ssClean.micros, secs: ssClean.secs,
      settledThroughMs: ssClean.toMs,
    }]);
  });

  test('a storage discontinuity does not touch an unrelated, cleanly-extending compute segment', () => {
    const openC = mkOpenCompute({ settledThroughMs: BASE });
    const openS = mkOpenStorage({ settledThroughMs: BASE });
    const csClean = mkComputeSettlement({ fromMs: BASE });
    const ssGap = mkStorageSettlement({ fromMs: BASE - 5000 }); // gap
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [openC, openS], settlements: [csClean, ssGap],
      billable: { compute: true, storage: true },
      newOpenVer: 21,
    });
    expect(plan.close).toEqual([{ id: openS.id, endedAtMs: openS.settledThroughMs, reason: 'gap' }]);
    expect(plan.open).toHaveLength(1);
    expect(plan.open[0].kind).toBe('storage');
    expect(plan.accumulate).toEqual([{
      id: openC.id, cpuSecs: csClean.cpuSecs, ramGibSecs: csClean.ramGibSecs,
      storageGibSecs: csClean.storageGibSecs, micros: csClean.micros, secs: csClean.secs,
      settledThroughMs: csClean.toMs,
    }]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// settlementsFromRows
// ═══════════════════════════════════════════════════════════════════════

describe('settlementsFromRows', () => {
  const shape = { cpu: 2, ramMb: 2048, diskGb: 10 };
  const prices = { cpu: 14, ram: 4, storage: 110 };

  test('cpu+ram_gib rows fold into one compute settlement; storage rows fold separately', () => {
    const rows = [
      { sizeClass: 'cpu', quantity: 200, micros: 2800 },
      { sizeClass: 'ram_gib', quantity: 200, micros: 800 },
      { sizeClass: 'storage', quantity: 1000, micros: 110000 },
    ];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    expect(out).toHaveLength(2);
    const compute = out.find((s) => s.kind === 'compute')!;
    const storage = out.find((s) => s.kind === 'storage')!;
    expect(compute.cpuSecs).toBe(200);
    expect(compute.ramGibSecs).toBe(200);
    expect(compute.micros).toBe(3600);
    expect(storage.storageGibSecs).toBe(1000);
    expect(storage.micros).toBe(110000);
  });

  test('no compute rows => no compute settlement (not a zero-valued one)', () => {
    const rows = [{ sizeClass: 'storage', quantity: 500, micros: 55000 }];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    expect(out.find((s) => s.kind === 'compute')).toBeUndefined();
    expect(out).toHaveLength(1);
  });

  test('no storage rows => no storage settlement', () => {
    const rows = [{ sizeClass: 'cpu', quantity: 200, micros: 2800 }];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    expect(out.find((s) => s.kind === 'storage')).toBeUndefined();
    expect(out).toHaveLength(1);
  });

  test('computeSecs === 0 => no compute settlement even though compute rows are present', () => {
    const rows = [
      { sizeClass: 'cpu', quantity: 200, micros: 2800 },
      { sizeClass: 'ram_gib', quantity: 200, micros: 800 },
    ];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 0, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    expect(out.find((s) => s.kind === 'compute')).toBeUndefined();
  });

  test('storageSecs === 0 => no storage settlement even though storage rows are present', () => {
    const rows = [{ sizeClass: 'storage', quantity: 500, micros: 55000 }];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 0,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    expect(out.find((s) => s.kind === 'storage')).toBeUndefined();
  });

  test('micros are partitioned correctly and sum to the total of all rows', () => {
    const rows = [
      { sizeClass: 'cpu', quantity: 10, micros: 111 },
      { sizeClass: 'ram_gib', quantity: 20, micros: 222 },
      { sizeClass: 'storage', quantity: 30, micros: 333 },
    ];
    const totalRowMicros = rows.reduce((a, r) => a + r.micros, 0);
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    const compute = out.find((s) => s.kind === 'compute')!;
    const storage = out.find((s) => s.kind === 'storage')!;
    expect(compute.micros).toBe(333); // 111 + 222, no storage bleed-through
    expect(storage.micros).toBe(333);
    expect(compute.micros + storage.micros).toBe(totalRowMicros);
  });

  test('compute settlement carries cpu/ram + prices and NULL disk fields', () => {
    const rows = [{ sizeClass: 'cpu', quantity: 10, micros: 140 }];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 100, storageFromMs: BASE, storageSecs: 0,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    const compute = out.find((s) => s.kind === 'compute')!;
    expect(compute.cpu).toBe(shape.cpu);
    expect(compute.ramMb).toBe(shape.ramMb);
    expect(compute.diskGb).toBeNull();
    expect(compute.cpuPriceMicros).toBe(prices.cpu);
    expect(compute.ramPriceMicros).toBe(prices.ram);
    expect(compute.storagePriceMicros).toBeNull();
    expect(compute.fromMs).toBe(BASE);
    expect(compute.toMs).toBe(BASE + 100_000);
  });

  test('storage settlement carries diskGb + storage price and NULL compute fields', () => {
    const rows = [{ sizeClass: 'storage', quantity: 10, micros: 1100 }];
    const out = settlementsFromRows({
      rows, computeFromMs: BASE, computeSecs: 0, storageFromMs: BASE, storageSecs: 100,
      toMs: BASE + 100_000, shape, prices,
      computeTruncated: false, storageTruncated: false,
    });
    const storage = out.find((s) => s.kind === 'storage')!;
    expect(storage.diskGb).toBe(shape.diskGb);
    expect(storage.storagePriceMicros).toBe(prices.storage);
    expect(storage.cpu).toBeNull();
    expect(storage.ramMb).toBeNull();
    expect(storage.cpuPriceMicros).toBeNull();
    expect(storage.ramPriceMicros).toBeNull();
    expect(storage.fromMs).toBe(BASE);
    expect(storage.toMs).toBe(BASE + 100_000);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Property test: a deterministic ~200-step fold, checking the invariant the
// module exists to hold. mulberry32 so a failure reproduces from the seed.
// ═══════════════════════════════════════════════════════════════════════

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Tracked = OpenSegment & {
  startedAtMs: number;
  billedSecsTotal: number;
  microsTotal: number;
  settleCount: number;
  segmentVersion: number;
  closeReason: CloseReason | null;
};

test('property: ~200-settlement fold preserves totals, uniqueness, and the uniformity bound', () => {
  const rnd = mulberry32(0xC0FFEE ^ 0x5E67E1);
  const randInt = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)];

  const CPU_OPTS = [1, 2, 4];
  const RAM_OPTS = [512, 1024, 2048, 4096];
  const CPU_PRICE_OPTS = [10, 14, 20];
  const RAM_PRICE_OPTS = [2, 4, 6];
  const DISK_OPTS = [1, 5, 10, 50];
  const STORAGE_PRICE_OPTS = [80, 100, 110];

  let computeShape = { cpu: pick(CPU_OPTS), ramMb: pick(RAM_OPTS), cpuPrice: pick(CPU_PRICE_OPTS), ramPrice: pick(RAM_PRICE_OPTS) };
  let storageShape = { diskGb: pick(DISK_OPTS), storagePrice: pick(STORAGE_PRICE_OPTS) };
  let computeCursor = Date.UTC(2026, 3, 1, 0, 0, 0);
  let storageCursor = computeCursor;

  const openMap: Record<'compute' | 'storage', Tracked | null> = { compute: null, storage: null };
  const finished: Tracked[] = [];
  const versionSet = new Set<number>();
  let idCounter = 0;
  const nextId = () => `seg-${idCounter++}`;

  let totalGeneratedSecs = 0;
  let totalGeneratedMicros = 0;
  let totalSegmentsCreated = 0;

  function finalize(seg: Tracked, endedAtMs: number, reason: CloseReason) {
    finished.push({ ...seg, settledThroughMs: endedAtMs, closeReason: reason });
  }

  const STEPS = 200;
  for (let step = 1; step <= STEPS; step++) {
    const settlements: ResourceSettlement[] = [];
    let computeBillable = true;
    let storageBillable = true;

    // ── compute ──
    {
      const include = rnd() < 0.85;
      if (include) {
        const gap = rnd() < 0.12;
        const fromMs = gap ? computeCursor + (rnd() < 0.5 ? 1 : -1) * randInt(500, 5000) : computeCursor;
        if (rnd() < 0.08) computeShape = { ...computeShape, cpu: pick(CPU_OPTS), ramMb: pick(RAM_OPTS) };
        if (rnd() < 0.08) computeShape = { ...computeShape, cpuPrice: pick(CPU_PRICE_OPTS), ramPrice: pick(RAM_PRICE_OPTS) };
        // secs in [1, 2000]: many over the old 900 s line and complete, and
        // ~10% truncated -- half carrying the remainder (sampler: settles
        // through base + secs), half writing it off (flush: through endAt).
        const durationMs = randInt(1000, 2_000_999);
        const truncated = rnd() < 0.1 && durationMs > 2000;
        const secs = truncated ? randInt(1, Math.floor(durationMs / 1000) - 1) : Math.floor(durationMs / 1000);
        const toMs = truncated && rnd() < 0.5 ? fromMs + secs * 1000 : fromMs + durationMs;
        const cpuSecs = secs * computeShape.cpu;
        const ramGibSecs = secs * computeShape.ramMb;
        const micros = cpuSecs * computeShape.cpuPrice + ramGibSecs * computeShape.ramPrice;
        settlements.push({
          kind: 'compute', fromMs, toMs, secs, cpuSecs, ramGibSecs, storageGibSecs: 0, micros,
          cpu: computeShape.cpu, ramMb: computeShape.ramMb, diskGb: null,
          cpuPriceMicros: computeShape.cpuPrice, ramPriceMicros: computeShape.ramPrice, storagePriceMicros: null,
          truncated,
        });
        totalGeneratedSecs += secs;
        totalGeneratedMicros += micros;
        computeCursor = toMs;
      } else {
        computeBillable = rnd() < 0.9;
      }
    }

    // ── storage ──
    {
      const include = rnd() < 0.85;
      if (include) {
        const gap = rnd() < 0.12;
        const fromMs = gap ? storageCursor + (rnd() < 0.5 ? 1 : -1) * randInt(500, 5000) : storageCursor;
        if (rnd() < 0.08) storageShape = { ...storageShape, diskGb: pick(DISK_OPTS) };
        if (rnd() < 0.08) storageShape = { ...storageShape, storagePrice: pick(STORAGE_PRICE_OPTS) };
        const durationMs = randInt(1000, 2_000_999);
        const truncated = rnd() < 0.1 && durationMs > 2000;
        const secs = truncated ? randInt(1, Math.floor(durationMs / 1000) - 1) : Math.floor(durationMs / 1000);
        const toMs = truncated && rnd() < 0.5 ? fromMs + secs * 1000 : fromMs + durationMs;
        const storageGibSecs = secs * storageShape.diskGb;
        const micros = storageGibSecs * storageShape.storagePrice;
        settlements.push({
          kind: 'storage', fromMs, toMs, secs, cpuSecs: 0, ramGibSecs: 0, storageGibSecs, micros,
          cpu: null, ramMb: null, diskGb: storageShape.diskGb,
          cpuPriceMicros: null, ramPriceMicros: null, storagePriceMicros: storageShape.storagePrice,
          truncated,
        });
        totalGeneratedSecs += secs;
        totalGeneratedMicros += micros;
        storageCursor = toMs;
      } else {
        storageBillable = rnd() < 0.9;
      }
    }

    const openArg: OpenSegment[] = [];
    if (openMap.compute) openArg.push(openMap.compute);
    if (openMap.storage) openArg.push(openMap.storage);

    const plan = planSegments({
      sandboxId: 'sbx-prop', orgId: 'org-prop', userId: null,
      open: openArg, settlements,
      billable: { compute: computeBillable, storage: storageBillable },
      newOpenVer: step,
    });

    // (c) at most one open segment per kind, per call
    const openKindsThisCall = plan.open.map((o) => o.kind);
    expect(new Set(openKindsThisCall).size).toBe(openKindsThisCall.length);

    for (const acc of plan.accumulate) {
      const kind: 'compute' | 'storage' = acc.id === openMap.compute?.id ? 'compute' : 'storage';
      const seg = openMap[kind]!;
      expect(seg).not.toBeNull();
      seg.settledThroughMs = acc.settledThroughMs;
      seg.billedSecsTotal += acc.secs;
      seg.microsTotal += acc.micros;
      seg.settleCount += 1;
    }

    for (const cl of plan.close) {
      const kind: 'compute' | 'storage' = cl.id === openMap.compute?.id ? 'compute' : 'storage';
      const seg = openMap[kind]!;
      expect(seg).not.toBeNull();
      finalize(seg, cl.endedAtMs, cl.reason);
      openMap[kind] = null;
    }

    for (const op of plan.open) {
      totalSegmentsCreated++;
      expect(versionSet.has(op.segmentVersion)).toBe(false); // (d) uniqueness
      versionSet.add(op.segmentVersion);

      const seg: Tracked = {
        id: nextId(), kind: op.kind,
        cpu: op.cpu, ramMb: op.ramMb, diskGb: op.diskGb,
        cpuPriceMicros: op.cpuPriceMicros, ramPriceMicros: op.ramPriceMicros, storagePriceMicros: op.storagePriceMicros,
        periodStartMs: op.periodStartMs, settledThroughMs: op.settledThroughMs,
        startedAtMs: op.startedAtMs, billedSecsTotal: op.billedSecs, microsTotal: op.micros,
        settleCount: 1, segmentVersion: op.segmentVersion, closeReason: op.closeReason,
      };
      if (op.endedAtMs !== null) {
        finalize(seg, op.endedAtMs, op.closeReason!);
      } else {
        openMap[op.kind] = seg;
      }
    }
  }

  const allSegments = [...finished, ...Object.values(openMap).filter((s): s is Tracked => s !== null)];

  // (a) total billed seconds equals total settled seconds
  const sumBilledSecs = allSegments.reduce((a, s) => a + s.billedSecsTotal, 0);
  expect(sumBilledSecs).toBe(totalGeneratedSecs);

  // (b) total micros equals total settled micros
  const sumMicros = allSegments.reduce((a, s) => a + s.microsTotal, 0);
  expect(sumMicros).toBe(totalGeneratedMicros);

  // (d) segment-version uniqueness across every segment ever produced
  expect(versionSet.size).toBe(totalSegmentsCreated);
  expect(allSegments.length).toBe(totalSegmentsCreated);

  // (e) the uniformity bound, for every non-capped segment
  let boundedSegments = 0;
  for (const seg of allSegments) {
    if (seg.closeReason === 'cap') continue;
    boundedSegments++;
    const spanSecs = (seg.settledThroughMs - seg.startedAtMs) / 1000;
    expect(spanSecs - seg.billedSecsTotal).toBeGreaterThanOrEqual(-1e-9); // span never under-counts
    expect(spanSecs - seg.billedSecsTotal).toBeLessThanOrEqual(seg.settleCount + 1e-9);
  }
  // Sanity that the run actually exercised the interesting paths, not a
  // degenerate all-clean or all-capped sequence.
  expect(boundedSegments).toBeGreaterThan(0);
  expect(finished.some((s) => s.closeReason === 'cap')).toBe(true);
  expect(finished.some((s) => s.closeReason === 'gap')).toBe(true);
  // Long complete settlements were folded, not isolated.
  expect(allSegments.some((s) => s.closeReason !== 'cap' && s.settleCount > 1 && s.billedSecsTotal > 2 * 900)).toBe(true);
});

describe('closeReasonFor: the coverage boundary is a hard cut', () => {
  const B = 1_760_000_000_000;
  test('a settlement that lands above the boundary cannot extend a segment from below it', () => {
    // Continuity is INTACT here -- the settlement's base is exactly the
    // segment's settled_through -- and nothing about the shape or the price
    // changed. Only the boundary separates them, and without this rule the span
    // extends cleanly across it and its lower half is then counted twice: once
    // as raw rows below the boundary, once inside the segment above it.
    const open = mkOpenCompute({ settledThroughMs: B - 60_000, periodStartMs: periodStartMs(B) });
    const s = mkComputeSettlement({ fromMs: B - 60_000, secs: 120, toMs: B + 60_000 });
    expect(closeReasonFor(open, s, B)).toBe('cutover');
    // and with no boundary configured it is an ordinary clean extension
    expect(closeReasonFor(open, s, null)).toBeNull();
  });

  test('both sides below the boundary extend normally', () => {
    const open = mkOpenCompute({ settledThroughMs: B - 120_000, periodStartMs: periodStartMs(B) });
    const s = mkComputeSettlement({ fromMs: B - 120_000, secs: 60, toMs: B - 60_000 });
    expect(closeReasonFor(open, s, B)).toBeNull();
  });

  test('both sides above the boundary extend normally', () => {
    const open = mkOpenCompute({ settledThroughMs: B + 60_000, periodStartMs: periodStartMs(B) });
    const s = mkComputeSettlement({ fromMs: B + 60_000, secs: 60, toMs: B + 120_000 });
    expect(closeReasonFor(open, s, B)).toBeNull();
  });

  test('the boundary outranks every other reason', () => {
    // A crossing that is ALSO a gap and a resize still reports 'cutover': the
    // other reasons close the segment too, but only this one explains why the
    // two halves must never share a row.
    const open = mkOpenCompute({ settledThroughMs: B - 60_000, cpu: 1, periodStartMs: periodStartMs(B) });
    const s = mkComputeSettlement({ fromMs: B - 30_000, secs: 90, toMs: B + 60_000, cpu: 4 });
    expect(closeReasonFor(open, s, B)).toBe('cutover');
  });

  test('planSegments closes and reopens rather than spanning', () => {
    const open = mkOpenCompute({ settledThroughMs: B - 60_000, periodStartMs: periodStartMs(B) });
    const s = mkComputeSettlement({ fromMs: B - 60_000, secs: 120, toMs: B + 60_000 });
    const plan = planSegments({
      sandboxId: 'sbx-1', orgId: 'org-1', userId: null,
      open: [open], settlements: [s],
      billable: { compute: true, storage: true },
      newOpenVer: 9, boundaryMs: B,
    });
    expect(plan.accumulate).toHaveLength(0);
    expect(plan.close).toEqual([{ id: open.id, endedAtMs: open.settledThroughMs, reason: 'cutover' }]);
    expect(plan.open).toHaveLength(1);
    // The new segment starts at this settlement's base, which is BELOW the
    // boundary -- that is correct and harmless: what matters is that no single
    // row now holds settlements from both sides.
    expect(plan.open[0].startedAtMs).toBe(s.fromMs);
    expect(plan.open[0].settledThroughMs).toBe(s.toMs);
  });
});

// The one import in this file that is not pure. writerBoundaryMs is where the
// boundary's PRECISION is reconciled for the writers, and the rule below is a
// statement about the PLANNER, so it is asserted through the planner rather than
// on its own.
describe('the boundary the planner is told about must be the one the readers use', () => {
  // As Postgres rendered it on the rig: timestamptz keeps MICROSECONDS, and
  // every reader compares `ts < C` / `settled_through >= C` against exactly this
  // value. Date.parse, which is how a writer reads it, stops at milliseconds.
  const MICRO_C = '2026-09-09 06:34:10.127057+05:30';
  const FLOOR = Date.parse('2026-09-09T01:04:10.127Z');   // what Date.parse yields

  test('a settlement inside the boundary\'s own millisecond is still cut', () => {
    // The segment last settled at .127000, which is BELOW C (127000 < 127057 µs),
    // so its raw rows are counted by the raw side. The next settlement ends a
    // minute later, above C, where the segment side counts. Told the truncated
    // boundary the planner sees both instants as ">= C", extends across it, and
    // the minute below C is then billed as raw rows AND inside the segment --
    // permanently, and in every report.
    const b = writerBoundaryMs(MICRO_C);
    const open = mkOpenCompute({ settledThroughMs: FLOOR, periodStartMs: periodStartMs(FLOOR) });
    const s = mkComputeSettlement({ fromMs: FLOOR, secs: 60, toMs: FLOOR + 60_000 });
    expect(closeReasonFor(open, s, b)).toBe('cutover');
  });

  test('a boundary already on the millisecond grid is left exactly where it is', () => {
    // Which is what performCutover now stamps, and the reason rounding up is
    // safe: on the grid it is the identity, so it changes nothing about a
    // boundary this build wrote and only rescues one an older build did.
    expect(writerBoundaryMs('2026-09-09T01:04:10.127Z')).toBe(FLOOR);
    expect(writerBoundaryMs('2026-09-09 06:34:10.127000+05:30')).toBe(FLOOR);
    expect(writerBoundaryMs('"2026-09-09T01:04:10.127Z"')).toBe(FLOOR);
    expect(writerBoundaryMs(null)).toBeNull();
    // and an unreadable value still REFUSES rather than reading as absent
    expect(() => writerBoundaryMs('not-a-date')).toThrow(/unparseable compact-read boundary/);
  });

  test('below the sub-millisecond boundary both sides still extend normally', () => {
    // The rounding must not manufacture a cut where the readers see none: both
    // instants are below C for the reader and must stay below it for the planner.
    const b = writerBoundaryMs(MICRO_C);
    const open = mkOpenCompute({ settledThroughMs: FLOOR - 60_000, periodStartMs: periodStartMs(FLOOR) });
    const s = mkComputeSettlement({ fromMs: FLOOR - 60_000, secs: 60, toMs: FLOOR });
    expect(closeReasonFor(open, s, b)).toBeNull();
  });
});

describe('parseBoundaryText: an unreadable boundary must refuse, never read as absent', () => {
  test('unset reads as no boundary', () => {
    expect(parseBoundaryText(null)).toBeNull();
    expect(parseBoundaryText('')).toBeNull();
    expect(parseBoundaryText('   ')).toBeNull();
  });

  test('accepts both jsonb encodings this repo actually produces', () => {
    const ms = Date.UTC(2026, 8, 9);
    // drizzle binds the parameter as text and the cast yields a jsonb string,
    // so `value #>> \'{}\'` extracts it bare.
    expect(parseBoundaryText('2026-09-09T00:00:00.000Z')).toBe(ms);
    // postgres.js infers jsonb from the cast and JSON-encodes the string AGAIN,
    // so the extraction still carries its quotes. Both appear in this repo.
    expect(parseBoundaryText('"2026-09-09T00:00:00.000Z"')).toBe(ms);
  });

  test('THROWS on a value it cannot parse, rather than returning null', () => {
    // This is the whole point. Returning null would be a fail-open: the writer
    // would go on extending segments across a boundary that is really set, and
    // every second below it would be counted as raw rows AND inside a segment.
    // Throwing defers the batch, which the settlement path already treats as
    // "billed next cycle".
    for (const bad of ['not-a-date', '""', '"nope"', '2026-13-45T99:99:99Z']) {
      expect(() => parseBoundaryText(bad)).toThrow(/unparseable compact-read boundary/);
    }
  });
});
