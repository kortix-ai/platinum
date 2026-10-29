// A LONG SETTLEMENT IS NOT A TRUNCATED ONE.
//
// Prod 2026-10-28: sampler cycles of 400-760 s plus the wait put every archived
// box more than MAX_SAMPLE_SECS (900 s) past its last settlement. The planner
// isolated every settlement of 900 s or more into its own 'cap' segment, so each
// archived box closed one segment and opened-and-closed another on every cycle:
// ~2.5 M segment rows a day, a 50x bigger table, a slower sampler, longer cycles.
//
// Since catch-up bills the whole debt inside billing.max_arrears_secs, such a
// settlement is complete: it spans what it billed. Only a TRUNCATED settlement
// (part carried or written off) is isolated now. These tests drive the real
// sampler arithmetic (buildSampleRows) through the real planner and check that
// the change moves row granularity only:
//
//   * every customer total, per resource and per billing period, is identical
//     to what the rows say and to what the old rule produced;
//   * every segment the readers apportion still satisfies the uniformity bound;
//   * a truncated settlement is still isolated, one 'cap' row each.
import { describe, test, expect } from 'bun:test';
import { buildSampleRows, type SampleCandidate } from './billing';
import {
  planSegments, settlementsFromRows,
  type OpenSegment, type ResourceKind, type ResourceSettlement, type CloseReason,
} from './billingSegments';
import { MAX_SAMPLE_SECS } from './billingMeter';
import { periodStartMs } from './billingAccumulator';

// Integer micros throughout so totals compare EXACTLY, not to a tolerance:
// storage is qty * price / 3600, so a per-GiB-hour price that is a multiple of
// 3600 keeps every row a whole number.
const PRICES = { cpu: 10, ram: 3, storage: 7200, requests: 0, archivedStorage: 3600 };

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

type Seg = OpenSegment & {
  startedAtMs: number;
  endedAtMs: number | null;
  closeReason: CloseReason | null;
  billedSecs: number;
  settleCount: number;
  micros: number;
  cpuSecs: number;
  ramGibSecs: number;
  storageGibSecs: number;
};

type Totals = Map<string, { micros: number; secs: number; cpu: number; ram: number; gib: number }>;

function add(t: Totals, key: string, v: { micros: number; secs: number; cpu: number; ram: number; gib: number }) {
  const cur = t.get(key) ?? { micros: 0, secs: 0, cpu: 0, ram: 0, gib: 0 };
  t.set(key, {
    micros: cur.micros + v.micros, secs: cur.secs + v.secs,
    cpu: cur.cpu + v.cpu, ram: cur.ram + v.ram, gib: cur.gib + v.gib,
  });
}

const sorted = (t: Totals) => [...t.entries()].sort(([a], [b]) => a.localeCompare(b));

/**
 * One sandbox, `cycles` sampler cycles, settled exactly as sampleUptime does:
 * buildSampleRows -> settlementsFromRows -> planSegments, with the watermarks
 * advanced to built.computeToMs / built.storageToMs when that resource billed.
 *
 * `oldRule` replays origin/main's planner: isolate whenever secs >= 900.
 */
function simulate(seed: number, opts: { maxArrearsSecs: number; oldRule: boolean; cycles?: number }) {
  const rnd = mulberry32(seed);
  const randInt = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
  const cycles = opts.cycles ?? 600;

  // Start two days before a month boundary so periods roll mid-run.
  let now = Date.UTC(2026, 0, 30, 0, 0, 0) + 137;
  let state = 'running';
  let shape = { cpu: 2, ramMb: 2048, diskGb: 10 };
  let startedAtMs: number | null = now - 3_600_000;
  let wmCompute = now - 30_000;
  let wmStorage = now - 30_000;

  const open: Record<ResourceKind, Seg | null> = { compute: null, storage: null };
  const segs: Seg[] = [];
  const rowTotals: Totals = new Map();
  let truncatedSettlements = 0;
  let longSettlements = 0;
  let nextId = 0;

  for (let step = 1; step <= cycles; step++) {
    // Cycle length: mostly a minute, often the 10-16 min prod saw, sometimes
    // hours (an outage), rarely more than a day (past the arrears bound).
    const r = rnd();
    const lenMs = r < 0.45 ? randInt(55_000, 65_000)
      : r < 0.80 ? randInt(400_000, 1_000_000)
        : r < 0.97 ? randInt(1_000_000, 6 * 3_600_000)
          : randInt(25 * 3_600_000, 30 * 3_600_000);
    const prev = now;
    now += lenMs;

    // State changes happen between samples, as the API makes them.
    if (rnd() < 0.06) {
      const next = ['running', 'stopped', 'archived'][randInt(0, 2)];
      if (next === 'running' && state !== 'running') startedAtMs = prev + randInt(1, lenMs - 1);
      state = next;
    }
    if (rnd() < 0.03) shape = { ...shape, cpu: [1, 2, 4][randInt(0, 2)] };

    const c: SampleCandidate = {
      id: 'sbx_sim', orgId: 'org_sim', userId: null, state,
      cpu: shape.cpu, ramMb: shape.ramMb, diskGb: shape.diskGb,
      anchorMs: wmCompute, storageAnchorMs: wmStorage,
      createdAtMs: Date.UTC(2026, 0, 1), startedAtMs,
    };
    const built = buildSampleRows(c, {
      sampledAtMs: now, prices: PRICES, billStorage: true, maxArrearsSecs: opts.maxArrearsSecs,
    });
    if (built.rows.length === 0) continue;

    for (const row of built.rows) {
      const kind = row.sizeClass === 'storage' ? 'storage' : 'compute';
      add(rowTotals, `${kind}|${periodStartMs(row.tsMs)}`, {
        micros: row.micros, secs: 0,
        cpu: row.sizeClass === 'cpu' ? row.quantity : 0,
        ram: row.sizeClass === 'ram_gib' ? row.quantity : 0,
        gib: row.sizeClass === 'storage' ? row.quantity : 0,
      });
    }

    let settlements: ResourceSettlement[] = settlementsFromRows({
      rows: built.rows,
      computeFromMs: built.computeFromMs, computeSecs: built.computeSecs,
      storageFromMs: built.storageFromMs, storageSecs: built.storageSecs,
      computeToMs: built.computeToMs, storageToMs: built.storageToMs,
      computeTruncated: built.computeTruncated, storageTruncated: built.storageTruncated,
      toMs: now,
      shape,
      prices: { cpu: PRICES.cpu, ram: PRICES.ram, storage: built.storagePrice },
    });
    for (const s of settlements) {
      add(rowTotals, `${s.kind}|${periodStartMs(s.toMs)}`, { micros: 0, secs: s.secs, cpu: 0, ram: 0, gib: 0 });
      if (s.truncated) truncatedSettlements++;
      if (s.secs >= MAX_SAMPLE_SECS) longSettlements++;
    }
    if (opts.oldRule) settlements = settlements.map((s) => ({ ...s, truncated: s.secs >= MAX_SAMPLE_SECS }));

    const plan = planSegments({
      sandboxId: 'sbx_sim', orgId: 'org_sim', userId: null,
      open: [open.compute, open.storage].filter((x): x is Seg => x !== null),
      settlements,
      billable: { compute: state === 'running', storage: true },
      newOpenVer: step,
    });

    for (const a of plan.accumulate) {
      const seg = open.compute?.id === a.id ? open.compute : open.storage;
      expect(seg?.id).toBe(a.id);
      seg!.settledThroughMs = a.settledThroughMs;
      seg!.billedSecs += a.secs;
      seg!.settleCount += 1;
      seg!.micros += a.micros;
      seg!.cpuSecs += a.cpuSecs;
      seg!.ramGibSecs += a.ramGibSecs;
      seg!.storageGibSecs += a.storageGibSecs;
    }
    for (const cl of plan.close) {
      const kind: ResourceKind = open.compute?.id === cl.id ? 'compute' : 'storage';
      const seg = open[kind]!;
      expect(seg.id).toBe(cl.id);
      seg.endedAtMs = cl.endedAtMs;
      seg.closeReason = cl.reason;
      open[kind] = null;
    }
    for (const op of plan.open) {
      expect(open[op.kind]).toBeNull();
      const seg: Seg = {
        id: `seg_${nextId++}`, kind: op.kind,
        cpu: op.cpu, ramMb: op.ramMb, diskGb: op.diskGb,
        cpuPriceMicros: op.cpuPriceMicros, ramPriceMicros: op.ramPriceMicros,
        storagePriceMicros: op.storagePriceMicros,
        periodStartMs: op.periodStartMs, settledThroughMs: op.settledThroughMs,
        startedAtMs: op.startedAtMs, endedAtMs: op.endedAtMs, closeReason: op.closeReason,
        billedSecs: op.billedSecs, settleCount: 1, micros: op.micros,
        cpuSecs: op.cpuSecs, ramGibSecs: op.ramGibSecs, storageGibSecs: op.storageGibSecs,
      };
      segs.push(seg);
      if (op.endedAtMs === null) open[op.kind] = seg;
    }

    if (built.rows.some((x) => x.sizeClass !== 'storage')) wmCompute = built.computeToMs;
    if (built.rows.some((x) => x.sizeClass === 'storage')) wmStorage = built.storageToMs;
  }

  const segTotals: Totals = new Map();
  for (const s of segs) {
    add(segTotals, `${s.kind}|${s.periodStartMs}`, {
      micros: s.micros, secs: s.billedSecs, cpu: s.cpuSecs, ram: s.ramGibSecs, gib: s.storageGibSecs,
    });
  }
  return { segs, rowTotals, segTotals, truncatedSettlements, longSettlements };
}

/** The checks segmentInvariants and the reader's UNIFORM guard make, per segment. */
function assertInvariants(segs: Seg[]) {
  const openPerKind = new Map<string, number>();
  for (const s of segs) {
    const spanSecs = ((s.endedAtMs ?? s.settledThroughMs) - s.startedAtMs) / 1000;
    if (s.endedAtMs === null) openPerKind.set(s.kind, (openPerKind.get(s.kind) ?? 0) + 1);
    else expect(s.endedAtMs).toBe(s.settledThroughMs);                    // misaligned_close
    expect(s.billedSecs).toBeLessThanOrEqual(spanSecs + 1e-9);           // billed_over_span
    if (s.closeReason !== 'cap') {
      expect(spanSecs - s.billedSecs).toBeLessThanOrEqual(s.settleCount + 1e-9); // nonuniform
    }
  }
  for (const n of openPerKind.values()) expect(n).toBeLessThanOrEqual(1); // duplicate_open
}

const ARREARS = [
  ['the prod bound (24 h)', 86_400],
  ['a tight bound (1 h)', 3_600],
  ['the bound disabled', 0],
] as const;

describe('property: only a truncated settlement is isolated, and totals do not move', () => {
  for (const [label, maxArrearsSecs] of ARREARS) {
    for (const seed of [1, 7, 0xC0FFEE, 0xB111, 2026]) {
      test(`${label}, seed ${seed}`, () => {
        const neu = simulate(seed, { maxArrearsSecs, oldRule: false });
        const old = simulate(seed, { maxArrearsSecs, oldRule: true });

        // Every total, per resource and per billing period, is what the rows
        // say -- under both rules, so the two are identical to each other.
        expect(sorted(neu.segTotals)).toEqual(sorted(neu.rowTotals));
        expect(sorted(old.segTotals)).toEqual(sorted(old.rowTotals));
        expect(sorted(neu.segTotals)).toEqual(sorted(old.segTotals));

        assertInvariants(neu.segs);
        assertInvariants(old.segs);

        // Exactly one 'cap' row per truncated settlement, and no others.
        const caps = neu.segs.filter((s) => s.closeReason === 'cap');
        expect(caps.length).toBe(neu.truncatedSettlements);
        for (const s of caps) expect(s.settleCount).toBe(1);
        expect(old.segs.filter((s) => s.closeReason === 'cap').length).toBe(old.longSettlements);

        // The point of the change: long complete settlements no longer churn
        // rows. With the bound disabled the 900 s cap still clips, so nearly
        // every long settlement IS truncated and the two rules agree.
        expect(neu.segs.length).toBeLessThanOrEqual(old.segs.length);
        if (maxArrearsSecs > 0) {
          expect(neu.longSettlements).toBeGreaterThan(neu.truncatedSettlements);
          expect(neu.segs.length).toBeLessThan(old.segs.length);
        }
      });
    }
  }
});

describe('the writers flag truncation from what they billed, not from how long it was', () => {
  const NOW = Date.UTC(2026, 6, 22, 12, 0, 0);
  const archived = (behindMs: number): SampleCandidate => ({
    id: 'sbx_1', orgId: 'org_1', userId: null, state: 'archived',
    cpu: 2, ramMb: 2048, diskGb: 10,
    anchorMs: NOW - behindMs, storageAnchorMs: NOW - behindMs,
    createdAtMs: NOW - 90 * 86_400_000, startedAtMs: null,
  });

  test('a 960 s archived catch-up is complete, and extends its open storage segment', () => {
    const built = buildSampleRows(archived(960_400), { sampledAtMs: NOW, prices: PRICES, billStorage: true });
    expect(built.capped).toBe(true);              // the catch-up counter still counts it
    expect(built.storageSecs).toBe(960);
    expect(built.storageTruncated).toBe(false);
    const [s] = settlementsFromRows({
      rows: built.rows, computeFromMs: built.computeFromMs, computeSecs: built.computeSecs,
      storageFromMs: built.storageFromMs, storageSecs: built.storageSecs,
      computeToMs: built.computeToMs, storageToMs: built.storageToMs,
      computeTruncated: built.computeTruncated, storageTruncated: built.storageTruncated,
      toMs: NOW, shape: { cpu: 2, ramMb: 2048, diskGb: 10 },
      prices: { cpu: PRICES.cpu, ram: PRICES.ram, storage: built.storagePrice },
    });
    const open: OpenSegment = {
      id: 'seg_open', kind: 'storage', cpu: null, ramMb: null, diskGb: 10,
      cpuPriceMicros: null, ramPriceMicros: null, storagePriceMicros: PRICES.archivedStorage,
      periodStartMs: periodStartMs(NOW), settledThroughMs: built.storageFromMs,
    };
    const plan = planSegments({
      sandboxId: 'sbx_1', orgId: 'org_1', userId: null, open: [open], settlements: [s],
      billable: { compute: false, storage: true }, newOpenVer: 3,
    });
    expect(plan.close).toEqual([]);
    expect(plan.open).toEqual([]);
    expect(plan.accumulate).toEqual([expect.objectContaining({ id: 'seg_open', secs: 960 })]);
  });

  test('a 960 s running catch-up extends both segments', () => {
    const c: SampleCandidate = { ...archived(960_400), state: 'running', startedAtMs: NOW - 86_400_000 };
    const built = buildSampleRows(c, { sampledAtMs: NOW, prices: PRICES, billStorage: true });
    expect(built.computeSecs).toBe(960);
    expect(built.computeTruncated).toBe(false);
    expect(built.storageTruncated).toBe(false);
  });

  test('past the arrears bound the write-off truncates both resources', () => {
    const c: SampleCandidate = { ...archived(30 * 3_600_000), state: 'running', startedAtMs: NOW - 40 * 3_600_000 };
    const built = buildSampleRows(c, { sampledAtMs: NOW, prices: PRICES, billStorage: true, maxArrearsSecs: 86_400 });
    expect(built.forgivenSecs).toBeGreaterThan(0);
    expect(built.computeTruncated).toBe(true);
    expect(built.storageTruncated).toBe(true);
  });

  test('with the bound disabled the 900 s cap carries a remainder, which truncates', () => {
    const built = buildSampleRows(archived(2 * 3_600_000), { sampledAtMs: NOW, prices: PRICES, billStorage: true, maxArrearsSecs: 0 });
    expect(built.storageSecs).toBe(MAX_SAMPLE_SECS);
    expect(built.storageTruncated).toBe(true);
    // ...and a settlement just under the cap is complete.
    const ok = buildSampleRows(archived(899_500), { sampledAtMs: NOW, prices: PRICES, billStorage: true, maxArrearsSecs: 0 });
    expect(ok.storageTruncated).toBe(false);
  });
});
