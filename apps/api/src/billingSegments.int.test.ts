// billingSegments — end-to-end, against a real Postgres.
//
// billingSegments.ts (the planner) and billingSegmentWriter.ts (the writer) are
// unit-tested against synthetic inputs elsewhere. This file drives the REAL
// pipeline instead — sampleUptime() (the 60s sampler) and finalizeInterval()
// (the stop/delete flush) against real sandboxes, real watermarks and real
// billing_events rows — and asserts on what actually landed in
// billing_usage_segments. Everything a unit test has to assume (the sampler's
// candidate query reads the right open segments, the CAS fences the plan it was
// built against, the settle-then-close ordering on a flush is real) is instead
// observed.
//
// TIMING WITHOUT SLEEPING. To bill a nontrivial interval without waiting for
// wall-clock time to pass, the fixture is aged BACKWARD: the watermark and the
// currently-open segment's own timestamps are pushed into the past by the same
// offset (see ageBack, the same trick .rig/segbench.ts uses, scoped to only
// this suite's own sandbox ids — never the shared fleet). Because a settlement
// only ever looks at the DIFFERENCE between its base and the DB's own now(),
// aging both sides uniformly is indistinguishable from time actually passing.
// period_start is never aged — it names a calendar month, not an offset.
//
// Every assertion that claims a segment's stored quantity is correct compares
// it against a SUM over the very billing_events rows the same settlements
// wrote (windowed by the segment's own started_at/ended_at boundaries, which
// are exact real values at every close/open — see the comment on eventSums
// below), rather than against a hand-computed expected number. That is the
// same non-negotiable .rig/parity.ts leans on: segment quantities are folded
// from the rows a transaction already wrote, never re-metered.

import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, K, __setPolicyForTest, __resetPolicyForTest } from './config';
import { sampleUptime } from './billing';
import { finalizeInterval, type Spec } from './billingFinalize';
import { MAX_SAMPLE_SECS } from './billingMeter';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TEMPLATE = '';
const USER = 'usr_segit_test';

// Every sandbox id this suite creates, in creation order — the ONLY ids the
// aggregate checks (8, 9) and the afterAll cleanup ever touch.
const IDS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const sbxId = (tag: string) => `sbx_segit_${RUN}_${tag}`;

// Fleet rotation may resume past these fixtures. This suite owns one org and
// proves segment accounting, so settle that org without reading or moving the
// fleet cursor (whose rotation is covered by billingSamplerFairness.int).
const sample = () => sampleUptime(undefined, { orgId: ORG });

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg();
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);

  // Segments are written only in 'dual' mode (see billingSinks). Enforcement
  // stays OFF so no money moves — this suite is about the metering rows, not
  // the wallet. Exactly the rig scripts' own setup (.rig/parity.ts).
  await setConfig(K.BILL_STORAGE, true, 'segit-int-test');
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'segit-int-test');
  await setConfig(K.BILLING_ENFORCED, false, 'segit-int-test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  // Billing config is GLOBAL, so a suite that flips a flag and walks away
  // reconfigures whatever runs next. bill_storage left on here red-lined three
  // billingSettlement.int assertions with fractional micros, because that suite
  // reasonably assumes storage is off. Clear the rows this suite wrote rather
  // than guessing at a prior value.
  await pg`DELETE FROM app_config WHERE updated_by = 'segit-int-test'`;
  await loadConfig();
  if (IDS.length > 0) {
    await pg`DELETE FROM billing_usage_segments    WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandbox_billing_watermark  WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandboxes                  WHERE id = ANY(${IDS})`;
  }
  // cleanupOrg deletes billing_events / billing_usage_period_{org,user} by
  // org_id — every sandbox above used the ONE org this suite made — plus the
  // org row itself.
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`;
  await pg.end();
});

// ── fixture helpers ─────────────────────────────────────────────────────────

const isoMs = (d: Date) => d.toISOString();

/** A fresh sandbox + its watermark, shaped like .rig/seed.ts's insert. */
async function insertSandbox(
  id: string,
  opts: { state: string; cpu: number; ramMb: number; diskGb: number; billedThrough: Date },
): Promise<void> {
  // started_at MUST be no later than billedThrough AND far enough in the past
  // to survive every ageBack() this suite does: computeSampleSecs clamps
  // compute's base to max(anchor, startedAt), and ageBack only ages the
  // watermark + segments, never the sandbox row itself (started_at is a real
  // fact about the box, not a billing cursor) -- so if startedAt were close to
  // "now", aging the watermark back past it would make the clamp win instead
  // of the aged anchor, and the next settlement would see a manufactured
  // 'gap' where there is none. One hour of headroom comfortably covers every
  // offset this suite ages by (the largest single jump is 1800s, scenario 7).
  const farPast = new Date(Date.now() - 3600_000);
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_by, created_at, started_at, runtime)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, ${opts.state}, ${opts.cpu}, ${opts.ramMb}, ${opts.diskGb},
            ${USER}, ${isoMs(farPast)}::timestamptz, ${isoMs(farPast)}::timestamptz, 'microvm')`;
  await pg!`INSERT INTO sandbox_billing_watermark
      (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${id}, ${isoMs(opts.billedThrough)}::timestamptz, ${isoMs(opts.billedThrough)}::timestamptz, now())`;
  IDS.push(id);
}

/**
 * Age this sandbox's watermark AND its open/closed segment timestamps
 * backward by `secs`, scoped to this one sandbox_id only — never the shared
 * fleet's rows. period_start is deliberately untouched (see file header).
 */
async function ageBack(id: string, secs: number): Promise<void> {
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = billed_through - (${secs} || ' seconds')::interval,
                   storage_billed_through = storage_billed_through - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - (${secs} || ' seconds')::interval,
                   settled_through = settled_through - (${secs} || ' seconds')::interval,
                   ended_at = CASE WHEN ended_at IS NOT NULL
                                   THEN ended_at - (${secs} || ' seconds')::interval
                                   ELSE NULL END
             WHERE sandbox_id = ${id}`;
}

type SegRow = {
  id: string; sandbox_id: string; bill_state: 'compute' | 'storage';
  started_at: Date; ended_at: Date | null; settled_through: Date; period_start: Date;
  cpu: number | null; ram_mb: number | null; disk_gb: number | null;
  cpu_secs: number; ram_gib_secs: number; storage_gib_secs: number;
  accrued_micros: number; billed_secs: number; settle_count: number;
  close_reason: string | null;
};

async function segmentsFor(id: string): Promise<SegRow[]> {
  const rows = await pg!`
    SELECT id, sandbox_id, bill_state, started_at, ended_at, settled_through, period_start,
           cpu, ram_mb, disk_gb,
           cpu_secs::float8 AS cpu_secs, ram_gib_secs::float8 AS ram_gib_secs,
           storage_gib_secs::float8 AS storage_gib_secs, accrued_micros::float8 AS accrued_micros,
           billed_secs::float8 AS billed_secs, settle_count::float8 AS settle_count,
           close_reason
      FROM billing_usage_segments
     WHERE sandbox_id = ${id}
     ORDER BY started_at, bill_state`;
  return rows as unknown as SegRow[];
}

/** SUM(quantity) for cpu/ram_gib billing_events in (start, end], plus their µ$. */
async function computeEventSum(id: string, start: Date, end: Date) {
  const [r] = await pg!`
    SELECT
      COALESCE(SUM(quantity) FILTER (WHERE size_class = 'cpu'), 0)::float8 AS cpu_secs,
      COALESCE(SUM(quantity) FILTER (WHERE size_class = 'ram_gib'), 0)::float8 AS ram_gib_secs,
      COALESCE(SUM(quantity * unit_price_micros) FILTER (WHERE size_class IN ('cpu', 'ram_gib')), 0)::float8 AS micros
    FROM billing_events
    WHERE sandbox_id = ${id}
      AND ts > ${isoMs(start)}::timestamptz AND ts <= ${isoMs(end)}::timestamptz`;
  return r as { cpu_secs: number; ram_gib_secs: number; micros: number };
}

/** SUM(quantity) for storage billing_events in (start, end], plus their µ$ (÷3600, per the meter). */
async function storageEventSum(id: string, start: Date, end: Date) {
  const [r] = await pg!`
    SELECT
      COALESCE(SUM(quantity) FILTER (WHERE size_class = 'storage'), 0)::float8 AS storage_gib_secs,
      COALESCE(SUM(quantity * unit_price_micros / 3600.0) FILTER (WHERE size_class = 'storage'), 0)::float8 AS micros
    FROM billing_events
    WHERE sandbox_id = ${id}
      AND ts > ${isoMs(start)}::timestamptz AND ts <= ${isoMs(end)}::timestamptz`;
  return r as { storage_gib_secs: number; micros: number };
}

const MICROS_TOL = 1e-4; // JS toFixed(6) vs SQL division can differ in the last decimal

// ── sandbox ids used across the scenarios ───────────────────────────────────
const A = sbxId('a_chain');   // 1 -> 2 -> 3 -> 4 -> 5 (open -> steady -> cpu-resize -> disk-resize -> stop)
const D = sbxId('d_delete');  // 6: terminal flush, both open at once
const E = sbxId('e_cap');     // 7: a long catch-up extends
const E2 = sbxId('e2_trunc'); // 7b: a truncated settlement is isolated

// ── 1. first settlement opens exactly two segments ─────────────────────────

dbTest('1. first settlement opens exactly two open segments: compute and storage', async () => {
  const start = new Date(Date.now() - 12_000);
  await insertSandbox(A, { state: 'running', cpu: 2, ramMb: 1024, diskGb: 3, billedThrough: start });

  await sample();

  const segs = await segmentsFor(A);
  expect(segs.length).toBe(2);
  const compute = segs.find((s) => s.bill_state === 'compute');
  const storage = segs.find((s) => s.bill_state === 'storage');
  expect(compute).toBeTruthy();
  expect(storage).toBeTruthy();

  for (const s of [compute!, storage!]) {
    expect(s.ended_at).toBeNull();
    expect(s.close_reason).toBeNull();
    expect(s.settle_count).toBe(1);
    expect(new Date(s.started_at).getTime()).toBe(start.getTime());
    expect(new Date(s.settled_through).getTime()).toBeGreaterThan(start.getTime());

    const st = new Date(s.settled_through);
    const expectedPeriod = Date.UTC(st.getUTCFullYear(), st.getUTCMonth(), 1);
    expect(new Date(s.period_start).getTime()).toBe(expectedPeriod);
  }

  // cpu=2, ramMb=1024, diskGb=3: with a single settlement, billed_secs is the
  // same for both resources (one interval), and ram_gib_secs === billed_secs
  // exactly (round(secs*1024/1024) === secs, no rounding involved).
  expect(compute!.ram_gib_secs).toBe(compute!.billed_secs);
  expect(compute!.cpu_secs).toBe(compute!.billed_secs * 2);
  expect(storage!.storage_gib_secs).toBe(storage!.billed_secs * 3);

  // quantities equal the billing_events rows THIS cycle wrote
  const cEv = await computeEventSum(A, start, new Date(compute!.settled_through));
  expect(compute!.cpu_secs).toBe(cEv.cpu_secs);
  expect(compute!.ram_gib_secs).toBe(cEv.ram_gib_secs);
  expect(Math.abs(compute!.accrued_micros - cEv.micros)).toBeLessThan(MICROS_TOL);

  const sEv = await storageEventSum(A, start, new Date(storage!.settled_through));
  expect(storage!.storage_gib_secs).toBe(sEv.storage_gib_secs);
  expect(Math.abs(storage!.accrued_micros - sEv.micros)).toBeLessThan(MICROS_TOL);
});

// ── 2. steady state adds no rows ────────────────────────────────────────────

dbTest('2. steady state: 5 more cycles add no new segment rows; totals reconcile exactly', async () => {
  const before = await segmentsFor(A);
  expect(before.length).toBe(2);
  const compute0 = before.find((s) => s.bill_state === 'compute')!;
  const storage0 = before.find((s) => s.bill_state === 'storage')!;

  const loopStart = Date.now();
  for (let i = 0; i < 5; i++) {
    await ageBack(A, 10);
    await sample();
  }
  // Each cycle bills its 10 aged seconds plus the real time since the last
  // settlement, so the five together bill 50 s plus whatever the runner took
  // (1.26 s here gave +52 on a loaded CI runner, 2026-11-06). The +2 covers the
  // real time before the loop and whole-second rounding. The exact check is the
  // reconciliation against billing_events below.
  const realSecs = Math.ceil((Date.now() - loopStart) / 1000) + 2;

  const after = await segmentsFor(A);
  expect(after.length).toBe(2); // exactly the same 2 rows -- no per-cycle growth

  const compute1 = after.find((s) => s.id === compute0.id)!;
  const storage1 = after.find((s) => s.id === storage0.id)!;
  expect(compute1).toBeTruthy();
  expect(storage1).toBeTruthy();
  expect(compute1.ended_at).toBeNull();
  expect(storage1.ended_at).toBeNull();

  expect(compute1.settle_count).toBe(compute0.settle_count + 5);
  expect(storage1.settle_count).toBe(storage0.settle_count + 5);
  expect(compute1.billed_secs).toBeGreaterThanOrEqual(compute0.billed_secs + 50);
  expect(compute1.billed_secs).toBeLessThanOrEqual(compute0.billed_secs + 50 + realSecs);
  expect(storage1.billed_secs).toBeGreaterThanOrEqual(storage0.billed_secs + 50);
  expect(storage1.billed_secs).toBeLessThanOrEqual(storage0.billed_secs + 50 + realSecs);

  // Cumulative totals for the still-open segment equal the SUM over every
  // billing_events row this sandbox has ever written for that resource: the
  // segment has never closed, so its whole life is one window.
  const cEv = await computeEventSum(A, new Date(compute1.started_at), new Date(compute1.settled_through));
  expect(compute1.cpu_secs).toBe(cEv.cpu_secs);
  expect(compute1.ram_gib_secs).toBe(cEv.ram_gib_secs);
  expect(Math.abs(compute1.accrued_micros - cEv.micros)).toBeLessThan(MICROS_TOL);

  const sEv = await storageEventSum(A, new Date(storage1.started_at), new Date(storage1.settled_through));
  expect(storage1.storage_gib_secs).toBe(sEv.storage_gib_secs);
  expect(Math.abs(storage1.accrued_micros - sEv.micros)).toBeLessThan(MICROS_TOL);
});

// ── 3. cpu resize closes compute only ───────────────────────────────────────

dbTest('3. cpu resize closes the compute segment (resize) and opens a new one; storage is untouched', async () => {
  const before = await segmentsFor(A);
  const oldCompute = before.find((s) => s.bill_state === 'compute')!;
  const oldStorage = before.find((s) => s.bill_state === 'storage')!;

  await pg!`UPDATE sandboxes SET cpu = 4 WHERE id = ${A}`; // was 2
  await ageBack(A, 10);
  // ageBack moves the OPEN segment's settled_through too (that's the whole
  // trick), so the value the planner will treat as "where this segment last
  // settled" is the AGED one, not the pre-ageBack snapshot above.
  const aged = await segmentsFor(A);
  const agedCompute = aged.find((s) => s.id === oldCompute.id)!;
  await sample();

  const after = await segmentsFor(A);
  expect(after.length).toBe(3); // old compute (closed) + new compute (open) + storage (unchanged id)

  const closedCompute = after.find((s) => s.id === oldCompute.id)!;
  expect(closedCompute).toBeTruthy();
  expect(closedCompute.ended_at).not.toBeNull();
  expect(closedCompute.close_reason).toBe('resize');
  // the old segment ends where it LAST settled, not folded with this cycle
  expect(new Date(closedCompute.ended_at!).getTime()).toBe(new Date(agedCompute.settled_through).getTime());
  expect(closedCompute.billed_secs).toBe(oldCompute.billed_secs);
  expect(closedCompute.settle_count).toBe(oldCompute.settle_count);

  const newCompute = after.find((s) => s.bill_state === 'compute' && s.id !== oldCompute.id)!;
  expect(newCompute).toBeTruthy();
  expect(newCompute.ended_at).toBeNull();
  expect(newCompute.close_reason).toBeNull();
  expect(newCompute.cpu).toBe(4);
  expect(newCompute.settle_count).toBe(1);
  // opens exactly where the old one ended -- no gap, no overlap
  expect(new Date(newCompute.started_at).getTime()).toBe(new Date(closedCompute.ended_at!).getTime());

  const storage = after.find((s) => s.id === oldStorage.id)!;
  expect(storage).toBeTruthy();
  expect(storage.ended_at).toBeNull(); // untouched by the compute resize: still open, same id
  expect(storage.settle_count).toBe(oldStorage.settle_count + 1); // still accrued normally this cycle
});

// ── 4. disk resize closes storage only (mirror of 3) ────────────────────────

dbTest('4. disk resize closes the storage segment (resize) and opens a new one; compute is untouched', async () => {
  const before = await segmentsFor(A);
  const oldStorage = before.find((s) => s.bill_state === 'storage')!;
  // segmentsFor orders by started_at, so a plain .find would return the
  // ALREADY-CLOSED compute segment from scenario 3, not the currently open
  // one -- filter on ended_at explicitly.
  const currentCompute = before.find((s) => s.bill_state === 'compute' && s.ended_at === null)!;

  await pg!`UPDATE sandboxes SET disk_gb = 7 WHERE id = ${A}`; // was 3
  await ageBack(A, 10);
  const aged = await segmentsFor(A);
  const agedStorage = aged.find((s) => s.id === oldStorage.id)!;
  await sample();

  const after = await segmentsFor(A);
  const closedStorage = after.find((s) => s.id === oldStorage.id)!;
  expect(closedStorage).toBeTruthy();
  expect(closedStorage.ended_at).not.toBeNull();
  expect(closedStorage.close_reason).toBe('resize');
  expect(new Date(closedStorage.ended_at!).getTime()).toBe(new Date(agedStorage.settled_through).getTime());
  expect(closedStorage.billed_secs).toBe(oldStorage.billed_secs);

  const newStorage = after.find((s) => s.bill_state === 'storage' && s.id !== oldStorage.id)!;
  expect(newStorage).toBeTruthy();
  expect(newStorage.ended_at).toBeNull();
  expect(newStorage.disk_gb).toBe(7);
  expect(newStorage.settle_count).toBe(1);
  expect(new Date(newStorage.started_at).getTime()).toBe(new Date(closedStorage.ended_at!).getTime());

  const compute = after.find((s) => s.id === currentCompute.id)!;
  expect(compute).toBeTruthy();
  expect(compute.ended_at).toBeNull(); // untouched by the disk resize: still open, same id
  expect(compute.settle_count).toBe(currentCompute.settle_count + 1);
});

// ── 5. stop flush: settle then close (compute only); storage keeps accruing ─

dbTest('5. stop flush folds the residual into compute THEN closes it; storage stays open and keeps accruing', async () => {
  const before = await segmentsFor(A);
  const compute = before.find((s) => s.bill_state === 'compute' && s.ended_at === null)!;
  const storage = before.find((s) => s.bill_state === 'storage' && s.ended_at === null)!;
  expect(compute).toBeTruthy();
  expect(storage).toBeTruthy();

  await ageBack(A, 8); // residual seconds the stop flush must fold in before closing
  const stopAt = new Date();
  const spec: Spec = { sandboxId: A, orgId: ORG, userId: USER, cpu: 4, ramMb: 1024, diskGb: 7 };
  const res = await finalizeInterval({ spec, endAt: stopAt, computeUntil: true, terminal: false });
  expect(res.billed).toBe(true);
  // finalizeInterval only meters and closes the segment; the state transition
  // is the caller's job in production too. Without this, sandboxes.state is
  // still 'running' and the very next sampleUptime() cycle would treat A as
  // compute-billable again and open a THIRD compute segment from the flush's
  // advanced watermark -- exactly the double-bill a real stop must prevent.
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${A}`;

  const afterStop = await segmentsFor(A);
  const closedCompute = afterStop.find((s) => s.id === compute.id)!;
  expect(closedCompute.ended_at).not.toBeNull();
  expect(closedCompute.close_reason).toBe('stop');
  // SETTLE THEN CLOSE: this flush's own interval is folded in first -- proven
  // by settle_count and billed_secs growing by the flush's own contribution,
  // not merely frozen at the pre-flush value the way a plain resize freezes.
  expect(closedCompute.settle_count).toBe(compute.settle_count + 1);
  expect(closedCompute.billed_secs).toBeGreaterThan(compute.billed_secs);
  // and ended_at is exactly its own (just-updated) settled_through
  expect(new Date(closedCompute.ended_at!).getTime()).toBe(new Date(closedCompute.settled_through).getTime());

  const stillStorage = afterStop.find((s) => s.id === storage.id)!;
  expect(stillStorage.ended_at).toBeNull();
  expect(stillStorage.settle_count).toBe(storage.settle_count + 1); // storage flushed too, but stays open

  // one more real sample: storage keeps accruing; compute contributes nothing
  // new (the sandbox is no longer in a compute-billable state at all -- there
  // is no open compute segment left to extend or reopen from this flush).
  await ageBack(A, 5);
  await sample();
  const later = await segmentsFor(A);
  const storageAgain = later.find((s) => s.id === storage.id)!;
  expect(storageAgain.settle_count).toBe(stillStorage.settle_count + 1);
  // compute contributed nothing new: no OPEN compute segment exists (by now A
  // has two compute rows total across its life -- test3's resize-closed one
  // and this test's stop-closed one -- but none of them is open).
  expect(later.filter((s) => s.bill_state === 'compute' && s.ended_at === null).length).toBe(0);
});

// ── 6. terminal flush closes BOTH with delete ───────────────────────────────

dbTest('6. terminal flush closes BOTH segments with delete; a later sample writes nothing more', async () => {
  const start = new Date(Date.now() - 9_000);
  await insertSandbox(D, { state: 'running', cpu: 1, ramMb: 1024, diskGb: 2, billedThrough: start });
  await sample(); // opens compute + storage

  const opened = await segmentsFor(D);
  expect(opened.length).toBe(2);
  expect(opened.every((s) => s.ended_at === null)).toBe(true);

  await ageBack(D, 6);
  const deleteAt = new Date();
  const spec: Spec = { sandboxId: D, orgId: ORG, userId: USER, cpu: 1, ramMb: 1024, diskGb: 2 };
  const res = await finalizeInterval({ spec, endAt: deleteAt, computeUntil: true, terminal: true });
  expect(res.billed).toBe(true);

  const closed = await segmentsFor(D);
  expect(closed.length).toBe(2); // no new rows -- both existing rows closed
  for (const s of closed) {
    expect(s.ended_at).not.toBeNull();
    expect(s.close_reason).toBe('delete');
    const pre = opened.find((o) => o.id === s.id)!;
    // settle-then-close here too: the terminal flush's own interval folds in
    expect(s.settle_count).toBe(pre.settle_count + 1);
    expect(s.billed_secs).toBeGreaterThan(pre.billed_secs);
    expect(new Date(s.ended_at!).getTime()).toBe(new Date(s.settled_through).getTime());
  }

  // finalized_at is now stamped: the sampler's own candidate query INNER JOINs
  // on finalized_at IS NULL, so this sandbox is no longer even a candidate.
  await sample();
  const after = await segmentsFor(D);
  expect(after.length).toBe(2);
  expect(after.every((s) => s.ended_at !== null)).toBe(true);
});

// ── 7. a long catch-up extends its segment; a truncated one is isolated ─────

dbTest('7. a 1800 s catch-up bills its whole span and extends the open segments', async () => {
  const start = new Date(Date.now() - 5_000);
  await insertSandbox(E, { state: 'running', cpu: 1, ramMb: 1024, diskGb: 2, billedThrough: start });
  await sample(); // small, ordinary first settlement

  const first = await segmentsFor(E);
  expect(first.length).toBe(2);
  for (const s of first) {
    expect(s.close_reason).toBeNull();
    expect(s.billed_secs).toBeLessThan(MAX_SAMPLE_SECS);
  }

  await ageBack(E, 1800); // 30 minutes -- well past MAX_SAMPLE_SECS (900s)
  await sample();

  // The settlement billed all 1800 s from where the segment last settled, so
  // it is uniform: it extends the open segment instead of isolating a 'cap'
  // row. Isolating it is what wrote ~2.5 M segment rows a day on prod.
  const after = await segmentsFor(E);
  expect(after.length).toBe(2);
  for (const oldSeg of first) {
    const seg = after.find((s) => s.id === oldSeg.id)!;
    expect(seg).toBeTruthy();
    expect(seg.ended_at).toBeNull();
    expect(seg.settle_count).toBe(oldSeg.settle_count + 1);
    expect(seg.billed_secs - oldSeg.billed_secs).toBeGreaterThan(MAX_SAMPLE_SECS);
    expect(seg.billed_secs - oldSeg.billed_secs).toBeLessThanOrEqual(1800 + 10);
  }
});

dbTest('7b. a TRUNCATED settlement still opens AND closes its own capped segment', async () => {
  const start = new Date(Date.now() - 5_000);
  await insertSandbox(E2, { state: 'running', cpu: 1, ramMb: 1024, diskGb: 2, billedThrough: start });
  await sample();
  const first = await segmentsFor(E2);
  expect(first.length).toBe(2);

  // With the arrears bound disabled one settlement bills at most
  // MAX_SAMPLE_SECS and carries the rest: it spans less than it was owed.
  await ageBack(E2, 1800);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 0);
  try { await sample(); } finally { __resetPolicyForTest(); }

  const after = await segmentsFor(E2);
  expect(after.length).toBe(4); // per resource: the old span (now closed) + one standalone capped row
  for (const oldSeg of first) {
    const closedOld = after.find((s) => s.id === oldSeg.id)!;
    // 'cap_next', not 'cap'. The prior span accrued uniformly right up to its
    // settled_through; it is the span this settlement OPENS that is capped.
    expect(closedOld.close_reason).toBe('cap_next');
    expect(closedOld.billed_secs).toBe(oldSeg.billed_secs);
    expect(closedOld.settle_count).toBe(oldSeg.settle_count);
    const capRows = after.filter((s) => s.bill_state === oldSeg.bill_state && s.id !== oldSeg.id);
    expect(capRows.length).toBe(1);
    expect(capRows[0].ended_at).not.toBeNull();
    expect(capRows[0].close_reason).toBe('cap');
    expect(capRows[0].settle_count).toBe(1);
    expect(capRows[0].billed_secs).toBe(MAX_SAMPLE_SECS);
    expect(new Date(capRows[0].started_at).getTime()).toBe(new Date(closedOld.ended_at!).getTime());
  }
});

// ── 8. uniformity bound, over everything this suite created ────────────────

dbTest('8. uniformity bound holds for every non-cap segment this suite created', async () => {
  const rows = await pg!`
    SELECT id, sandbox_id, bill_state, close_reason,
           settle_count::float8 AS settle_count,
           billed_secs::float8 AS billed_secs,
           EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at))::float8 AS span_secs
      FROM billing_usage_segments
     WHERE sandbox_id = ANY(${IDS})
       AND close_reason IS DISTINCT FROM 'cap'`;
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows as any[]) {
    const slack = r.span_secs - r.billed_secs;
    expect(slack).toBeGreaterThanOrEqual(0);
    expect(slack).toBeLessThanOrEqual(r.settle_count);
  }
});

// ── 9. at most one open segment per (sandbox, resource) ────────────────────

dbTest('9. at most one OPEN segment per (sandbox_id, bill_state), at the end of the run', async () => {
  const dupes = await pg!`
    SELECT sandbox_id, bill_state, count(*)::int AS n
      FROM billing_usage_segments
     WHERE sandbox_id = ANY(${IDS}) AND ended_at IS NULL
     GROUP BY sandbox_id, bill_state
    HAVING count(*) > 1`;
  expect(dupes.length).toBe(0);
});
