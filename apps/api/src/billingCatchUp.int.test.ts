// A SANDBOX THAT FELL BEHIND IS CAUGHT UP IN ONE SETTLEMENT, NOT 15 MIN AT A TIME.
//
// Prod 2026-10-28: the sampler fell ~20 h behind on the whole fleet. Each
// settlement billed at most MAX_SAMPLE_SECS (900 s), so a cycle retired 15 min
// of debt per sandbox — and with every archived box due every cycle, a cycle
// took ~12 min, so the backlog drained at ~1.3x wall-clock and would have
// crossed billing.max_arrears_secs before it cleared. Worse, every stop /
// archive / delete flush billed 900 s and WROTE OFF the rest (54,000 s per
// archived box in the logs), though the debt was well inside the arrears bound.
//
// max_arrears_secs is the one bound on debt; a single settlement now covers
// everything inside it.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { billingSamplerCounters } from './billingSamplerCounters';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import { ARCHIVED_SETTLE_SECS } from './billingMeter';

const ACTOR = 'billingCatchUp.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.BILL_STORAGE,
                  K.BILLING_ENFORCED, 'billing.max_arrears_secs'] as const;
const H = 3600;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 24 * H);
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (HOST) await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

/** A 1 vCPU / 10 GiB sandbox in `state` whose watermarks sit `behindSecs` back. */
async function seed(state: string, behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = 1, ram_mb = 1024, disk_gb = 10, billable_since = NULL,
                                 started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** Seconds each watermark still lags now(). */
async function lag(id: string): Promise<{ compute: number; storage: number }> {
  const [r] = await pg!`SELECT EXTRACT(EPOCH FROM now() - billed_through)::float8 AS c,
                               EXTRACT(EPOCH FROM now() - storage_billed_through)::float8 AS s
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return { compute: Number(r.c), storage: Number(r.s) };
}

/** Wall-clock seconds billed per resource (cpu: 1 vCPU; storage: 10 GiB). */
async function billed(id: string): Promise<{ cpu: number; storage: number }> {
  const r = await pg!`SELECT size_class, SUM(quantity)::float8 AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' GROUP BY 1`;
  const q = (c: string) => Number(r.find((x: any) => x.size_class === c)?.q ?? 0);
  return { cpu: q('cpu'), storage: q('storage') / 10 };
}

const forgiven = () => billingSamplerCounters().forgivenSecs ?? 0;

dbTest('the sampler settles a sandbox 6 h behind in one cycle', async () => {
  const id = await seed('running', 6 * H);
  await sampleUptime(undefined, { sandboxId: id });

  const l = await lag(id);
  expect(l.compute, 'compute watermark must be current after one cycle').toBeLessThan(5);
  expect(l.storage, 'storage watermark must be current after one cycle').toBeLessThan(5);
  const b = await billed(id);
  expect(b.cpu).toBeGreaterThanOrEqual(6 * H - 2);
  expect(b.storage).toBeGreaterThanOrEqual(6 * H - 2);
});

dbTest('a terminal flush 6 h behind bills all of it and writes nothing off', async () => {
  const id = await seed('running', 6 * H);
  const before = forgiven();
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
    endAt: new Date(), computeUntil: true, terminal: true,
  });
  expect(res.computeSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(res.storageSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(forgiven() - before, 'nothing inside max_arrears_secs may be written off').toBe(0);
});

dbTest('an archive flush 6 h behind bills all of its stopped storage', async () => {
  const id = await seed('stopped', 6 * H);
  const before = forgiven();
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
    endAt: new Date(), computeUntil: false, terminal: false, archive: true,
  });
  expect(res.storageSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(forgiven() - before).toBe(0);
});

dbTest('max_arrears_secs still bounds the debt: 30 h behind bills 24 h and forgives 6 h', async () => {
  const id = await seed('running', 30 * H);
  const before = forgiven();
  await sampleUptime(undefined, { sandboxId: id });
  const b = await billed(id);
  expect(b.cpu).toBeGreaterThanOrEqual(24 * H - 2);
  expect(b.cpu).toBeLessThanOrEqual(24 * H + 2);
  expect(forgiven() - before).toBeGreaterThanOrEqual(6 * H * 2 - 4); // compute + storage
  expect((await lag(id)).compute).toBeLessThan(5);
});

// ── A LONG SETTLEMENT EXTENDS ITS SEGMENT; ONLY A TRUNCATED ONE IS ISOLATED ──
//
// Prod 2026-10-28: with sampler cycles past 900 s, every archived box closed its
// storage segment 'cap_next' and opened-and-closed a 'cap' one on every cycle
// (~2.5 M rows a day). A catch-up settlement bills its whole span, so it is
// uniform and extends the open segment. A truncated one -- compute written off
// on a flush, a remainder carried past the cap -- is still isolated.

type SegRow = { bill_state: string; ended_at: string | null; close_reason: string | null;
                billed_secs: number; settle_count: number };

async function segments(id: string): Promise<SegRow[]> {
  return await pg!`SELECT bill_state, ended_at::text AS ended_at, close_reason,
                          billed_secs::int AS billed_secs, settle_count::int AS settle_count
                     FROM billing_usage_segments WHERE sandbox_id = ${id}
                    ORDER BY bill_state, segment_version` as any;
}

/** segmentInvariants' four checks, scoped to one sandbox. */
async function breaches(id: string): Promise<Record<string, number>> {
  const [r] = await pg!`
    SELECT (SELECT count(*) FROM (SELECT bill_state FROM billing_usage_segments
              WHERE sandbox_id = ${id} AND ended_at IS NULL GROUP BY 1 HAVING count(*) > 1) d)::int AS duplicate_open,
           count(*) FILTER (WHERE ended_at IS NOT NULL AND ended_at <> settled_through)::int AS misaligned_close,
           count(*) FILTER (WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))::int AS billed_over_span,
           count(*) FILTER (WHERE close_reason IS DISTINCT FROM 'cap'
               AND EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at)) - billed_secs
                   > settle_count)::int AS nonuniform
      FROM billing_usage_segments WHERE sandbox_id = ${id}`;
  return { ...r };
}
const CLEAN = { duplicate_open: 0, misaligned_close: 0, billed_over_span: 0, nonuniform: 0 };

/** Move a sandbox's whole billing history `secs` into the past, keeping it contiguous. */
async function rewind(id: string, secs: number): Promise<void> {
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - (${secs} || ' seconds')::interval,
                   settled_through = settled_through - (${secs} || ' seconds')::interval,
                   ended_at = ended_at - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = billed_through - (${secs} || ' seconds')::interval,
                   storage_billed_through = storage_billed_through - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
}

// An archived box is a candidate once per ARCHIVED_SETTLE_SECS (hourly), so
// every archived settlement is longer than MAX_SAMPLE_SECS: it must extend the
// open segment like any complete settlement, never isolate a cap.
const ARCHIVED_BEHIND = ARCHIVED_SETTLE_SECS + 360;

dbTest('an archived box a full cadence behind (past MAX_SAMPLE_SECS) extends its open storage segment instead of isolating a cap', async () => {
  const id = await seed('archived', ARCHIVED_SETTLE_SECS + 100);
  await sampleUptime(undefined, { sandboxId: id });
  const first = await segments(id);
  expect(first).toHaveLength(1);
  expect(first[0].ended_at).toBeNull();

  await rewind(id, ARCHIVED_BEHIND);
  await sampleUptime(undefined, { sandboxId: id });

  const after = await segments(id);
  expect(after, `a complete ${ARCHIVED_BEHIND} s settlement must not write a new segment`).toHaveLength(1);
  expect(after[0].ended_at).toBeNull();
  expect(after[0].settle_count).toBe(2);
  expect(after[0].billed_secs).toBeGreaterThanOrEqual(first[0].billed_secs + ARCHIVED_BEHIND);
  expect(await breaches(id)).toEqual(CLEAN);
  expect((await billed(id)).storage).toBe(after[0].billed_secs);
});

dbTest('a running box 960 s behind extends both of its segments', async () => {
  const id = await seed('running', 60);
  await sampleUptime(undefined, { sandboxId: id });
  expect(await segments(id)).toHaveLength(2);

  await rewind(id, 960);
  await sampleUptime(undefined, { sandboxId: id });

  const after = await segments(id);
  expect(after).toHaveLength(2);
  for (const s of after) {
    expect(s.ended_at).toBeNull();
    expect(s.settle_count).toBe(2);
  }
  expect(await breaches(id)).toEqual(CLEAN);
});

dbTest('an archive flush 960 s behind folds into the open storage segment', async () => {
  const id = await seed('stopped', 60);
  await sampleUptime(undefined, { sandboxId: id });
  expect(await segments(id)).toHaveLength(1);

  await rewind(id, 960);
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
    endAt: new Date(), computeUntil: false, terminal: false, archive: true,
  });
  expect(res.storageSecs).toBeGreaterThanOrEqual(960);

  const after = await segments(id);
  expect(after).toHaveLength(1);
  expect(after[0].settle_count).toBe(2);
  expect(after[0].close_reason).not.toBe('cap');
  expect(await breaches(id)).toEqual(CLEAN);
});

dbTest('a stop flush that writes compute off and defers storage still isolates both', async () => {
  const id = await seed('running', 60);
  await sampleUptime(undefined, { sandboxId: id });
  expect(await segments(id)).toHaveLength(2);

  // 2 h behind with a 1 h bound: compute bills 3600 s and forgives the rest
  // (the watermark goes to endAt), storage bills 3600 s and carries the rest.
  await rewind(id, 2 * H);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 1 * H);
  try {
    const before = forgiven();
    const res = await finalizeInterval({
      spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
      endAt: new Date(), computeUntil: true, terminal: false,
    });
    expect(res.computeSecs).toBe(H);
    expect(res.storageSecs).toBe(H);
    expect(forgiven() - before).toBeGreaterThan(0);
  } finally {
    __setPolicyForTest(K.MAX_ARREARS_SECS, 24 * H);
  }

  const after = await segments(id);
  const compute = after.filter((s) => s.bill_state === 'compute');
  const storage = after.filter((s) => s.bill_state === 'storage');
  expect(compute.map((s) => s.close_reason)).toEqual(['cap_next', 'cap']);
  expect(storage.map((s) => s.close_reason)).toEqual(['cap_next', 'cap']);
  expect(await breaches(id)).toEqual(CLEAN);
});

dbTest('with the arrears bound disabled the 900 s cap still truncates and isolates', async () => {
  const id = await seed('running', 60);
  await sampleUptime(undefined, { sandboxId: id });
  await rewind(id, 2 * H);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 0);
  try {
    await sampleUptime(undefined, { sandboxId: id });
  } finally {
    __setPolicyForTest(K.MAX_ARREARS_SECS, 24 * H);
  }
  const after = await segments(id);
  for (const kind of ['compute', 'storage']) {
    const rows = after.filter((s) => s.bill_state === kind);
    expect(rows.map((s) => s.close_reason)).toEqual(['cap_next', 'cap']);
    expect(rows[1].billed_secs).toBe(900);
  }
  expect(await breaches(id)).toEqual(CLEAN);
});
