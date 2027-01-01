// The billing sampler's candidate read ships each fact once.
//
// Prod 2026-11-05 the read was the largest single source of PlanetScale egress
// (~126 KB/s, Frankfurt -> Paris at $0.06/GB): ~725 KB per 1,000-row batch,
// ~10 batches a minute. Of every row, ~60 B were the two watermarks sent twice
// (as timestamptz and again as ::text, byte-identical through drizzle's
// transparent timestamp parser), ~110 B were four values that are the same for
// the whole statement (now(), write mode, resume epoch, cutover boundary), and
// ~130 B were the key names of the open-segment JSON. Measured on a prod batch:
// 725,317 -> 442,537 B.
//
// What must not move: the values the settlement computes from. The constants
// are read in the same statement (same snapshot) and now come back on the
// first row only; the anchors come back once, as the exact text the
// compare-and-swap already used; the open segments decode to the stored rows.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, K } from './config';
import * as billing from './billing';

const TAG = 'candread-int-test';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TEMPLATE = '';
const IDS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const KEYS = [K.BILL_STORAGE, K.BILLING_WRITE_MODE, K.BILLING_ENFORCED];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

async function insertSandbox(tag: string, o: { state: string; cpu: number; ramMb: number; diskGb: number }) {
  const id = `sbx_candread_${RUN}_${tag}`;
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_by, created_at, started_at, runtime)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, ${o.state}, ${o.cpu}, ${o.ramMb}, ${o.diskGb},
            'usr_candread_test', now() - interval '1 hour', now() - interval '1 hour', 'microvm')`;
  await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
            VALUES (${id}, now() - interval '120 seconds', now() - interval '120 seconds', now())`;
  IDS.push(id);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key = ANY(${KEYS})` as any;
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);
  // Segments are read back only in a mode that writes them; enforcement off so
  // no wallet moves.
  await setConfig(K.BILL_STORAGE, true, TAG);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', TAG);
  await setConfig(K.BILLING_ENFORCED, false, TAG);
  await loadConfig();
  // Ids sort the same under any collation: a < b < c.
  await insertSandbox('a', { state: 'running', cpu: 2, ramMb: 2048, diskGb: 4 });
  await insertSandbox('b', { state: 'stopped', cpu: 1, ramMb: 512, diskGb: 4 });
  await insertSandbox('c', { state: 'stopped', cpu: 1, ramMb: 512, diskGb: 8 });
  // The first cycle opens the segments the reads below decode.
  await billing.sampleUptime(undefined, { orgId: ORG });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${KEYS})`;
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  if (IDS.length) {
    await pg`DELETE FROM billing_usage_segments   WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandboxes                 WHERE id = ANY(${IDS})`;
  }
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`;
  await pg.end();
});

/**
 * One scoped cycle 60 s after the last, returning what its candidate read(s)
 * returned. Time passes by aging the watermarks AND the open segments back
 * together (billingSegments.int's ageBack), so the segments stay continuous.
 * `beforeSample` runs after the aging, i.e. against what the read will see.
 */
async function candidateBatches(beforeSample?: () => Promise<void>): Promise<any[][]> {
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = billed_through - interval '60 seconds',
                   storage_billed_through = storage_billed_through - interval '60 seconds'
             WHERE sandbox_id = ANY(${IDS})`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - interval '60 seconds',
                   settled_through = settled_through - interval '60 seconds'
             WHERE sandbox_id = ANY(${IDS}) AND ended_at IS NULL`;
  if (beforeSample) await beforeSample();
  const readDb = billing.billingReadDb() as any;
  const orig = readDb.execute;
  const batches: any[][] = [];
  readDb.execute = async (q: unknown) => {
    const res = await orig.call(readDb, q);
    if (Array.isArray(res) && res.length > 0 && res.every((r: any) => r && 'anchor_txt' in r && IDS.includes(r.id))) {
      batches.push(res as any[]);
    }
    return res;
  };
  try {
    await billing.sampleUptime(undefined, { orgId: ORG });
  } finally {
    readDb.execute = orig;
  }
  return batches;
}

dbTest('each statement-wide value comes back once, on the first row, and each watermark once', async () => {
  const batches = await candidateBatches();
  expect(batches.length).toBe(1);
  const [batch] = batches;
  expect(batch.map((r) => r.id)).toEqual(IDS);
  for (const r of batch) {
    expect('anchor_ts' in r, 'billed_through is read once, as text').toBe(false);
    expect('storage_anchor_ts' in r, 'storage_billed_through is read once, as text').toBe(false);
    expect(typeof r.anchor_txt).toBe('string');
    expect(typeof r.storage_anchor_txt).toBe('string');
  }
  const [head, ...rest] = batch;
  expect(head.mode_txt).toBe('dual');
  expect(Number.isFinite(new Date(head.sampled_at).getTime())).toBe(true);
  expect('resume_txt' in head && 'boundary_txt' in head).toBe(true);
  for (const r of rest) {
    expect(r.sampled_at, 'now() is one instant per statement').toBeNull();
    expect(r.mode_txt).toBeNull();
    expect(r.resume_txt).toBeNull();
    expect(r.boundary_txt).toBeNull();
  }
});

dbTest('the open segments come back positional and decode to the stored rows', async () => {
  const parse = (billing as any).parseOpenSegments as ((raw: unknown) => any[]) | undefined;
  expect(typeof parse, 'parseOpenSegments is exported for this check').toBe('function');
  // The open segments exactly as the candidate read will see them.
  let stored: any[] = [];
  const [batch] = await candidateBatches(async () => {
    stored = await pg!`
      SELECT sandbox_id, id::text AS id, bill_state AS kind, cpu, ram_mb, disk_gb,
             cpu_price_micros, ram_price_micros, storage_price_micros,
             floor(extract(epoch FROM period_start) * 1000)::float8 AS period_start_ms,
             floor(extract(epoch FROM settled_through) * 1000)::float8 AS settled_through_ms, gpus,
             gpu_model, gpu_price_micros
        FROM billing_usage_segments
       WHERE sandbox_id = ANY(${IDS}) AND ended_at IS NULL
       ORDER BY id` as any[];
  });
  expect(batch.length).toBe(3);
  const byId = (x: { id: string }, y: { id: string }) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  for (const r of batch) {
    expect(Array.isArray(r.open_segs) && r.open_segs.length > 0, `${r.id} has open segments`).toBe(true);
    for (const g of r.open_segs) expect(Array.isArray(g), 'one segment is a positional array, not a keyed object').toBe(true);
    const n = (v: unknown) => (v == null ? null : Number(v));
    const want = stored.filter((s) => s.sandbox_id === r.id).sort(byId).map((s) => ({
      id: s.id, kind: s.kind, cpu: n(s.cpu), ramMb: n(s.ram_mb), diskGb: n(s.disk_gb),
      cpuPriceMicros: n(s.cpu_price_micros), ramPriceMicros: n(s.ram_price_micros),
      storagePriceMicros: n(s.storage_price_micros),
      periodStartMs: Number(s.period_start_ms), settledThroughMs: Number(s.settled_through_ms),
      gpus: Number(s.gpus), gpuModel: s.gpu_model, gpuPriceMicros: n(s.gpu_price_micros),
    }));
    const got = parse!(r.open_segs).sort(byId);
    expect(want.length).toBeGreaterThan(0);
    expect(got).toEqual(want);
  }
  // The running box carries a compute and a storage segment; the stopped ones storage only.
  expect(batch.map((r) => r.open_segs.map((g: any[]) => g[1]).sort())).toEqual([['compute', 'storage'], ['storage'], ['storage']]);
});

dbTest('a cycle through the narrowed read still settles every candidate to the statement instant', async () => {
  const before = await pg!`SELECT sandbox_id, billed_through, storage_billed_through
                             FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${IDS}) ORDER BY sandbox_id` as any[];
  const [batch] = await candidateBatches();
  const sampledAtMs = new Date(batch[0].sampled_at).getTime();
  const after = await pg!`SELECT sandbox_id, billed_through, storage_billed_through
                            FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${IDS}) ORDER BY sandbox_id` as any[];
  // candidateBatches aged every watermark 60 s back. Each storage watermark
  // then advanced by whole seconds -- at least those 60 -- to within a second
  // of the ONE sampled_at the first row carried: the rows after the first,
  // which carry no sampled_at of their own, settled to the same instant.
  for (const [i, a] of after.entries()) {
    const aged = new Date(before[i].storage_billed_through).getTime() - 60_000;
    const st = new Date(a.storage_billed_through).getTime();
    expect(st - aged).toBeGreaterThanOrEqual(60_000);
    expect((st - aged) % 1000).toBe(0);
    expect(st).toBeLessThanOrEqual(sampledAtMs);
    expect(sampledAtMs - st).toBeLessThan(1000);
  }
  // Compute advances only for the running box, the same way.
  const i = after.findIndex((a) => a.sandbox_id === IDS[0]);
  const agedCompute = new Date(before[i].billed_through).getTime() - 60_000;
  const bt = new Date(after[i].billed_through).getTime();
  expect(bt - agedCompute).toBeGreaterThanOrEqual(60_000);
  expect(sampledAtMs - bt).toBeLessThan(1000);
  for (const j of [1, 2]) {
    expect(new Date(after[j].billed_through).getTime(), 'a stopped box bills no compute')
      .toBe(new Date(before[j].billed_through).getTime() - 60_000);
  }
});
