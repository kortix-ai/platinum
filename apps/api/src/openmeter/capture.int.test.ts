// Drives the REAL settleRequestBucket (native request settlement) end to end
// against a real Postgres, and asserts the shadow-capture hook it now calls:
// exact outbox identity/quantity when capture is on, exactly nothing when it's
// off, no duplicate on replay, distinct rows (never the cumulative watermark)
// across sequential settlements, no shadow row surviving a native rollback, a
// shadow row even for a zero-price/unenforced settlement (shadow meters
// physical usage, not money), and backlog shedding that never blocks billing.
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { settleRequestBucket, type RequestBatch } from '../requestMeter';
import { setConfig, resetConfig, K } from '../config';
import { setBacklogEstimate, backlogShedding, __resetCaptureStateForTest } from './capture';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });

afterEach(async () => {
  __resetCaptureStateForTest();
  if (!pg) return;
  for (const k of [K.USAGE_EXPORT_CAPTURE_ENABLED, K.USAGE_EXPORT_MAX_BACKLOG]) {
    await resetConfig(k, 'test').catch(() => {});
  }
});

afterAll(async () => { if (pg) await pg.end(); });

let seq = 0;
const uniqId = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

// A valid, normalized UTC-hour timestamp (settleRequestBucket requires this
// exact shape: `new Date(ts).toISOString() === ts` and `ts.endsWith(':00:00.000Z')`).
const HOUR = '2026-02-01T03:00:00.000Z';

/** A minimal, valid RequestBatch. `id`/`sandbox_id` default to fresh unique
 * values per call so unrelated tests can never collide on the same stream. */
function batch(overrides: Partial<RequestBatch> & { org_id: string }): RequestBatch {
  return {
    id: uniqId('req'),
    sandbox_id: uniqId('sbx'),
    user_id: null,
    ts: HOUR,
    unit: 10,
    rows_enabled: false,
    accumulators: false,
    enforced: false,
    from: 0,
    quantity: 5,
    ...overrides,
  };
}

/** Outbox/gap rows are NOT covered by factories.cleanupOrg (it predates this
 * integration), so this suite deletes its own org-scoped rows in those two
 * tables before deferring to the shared org teardown. */
async function dropOrg(orgId: string) {
  await pg!`DELETE FROM billing_usage_outbox WHERE org_id = ${orgId}`;
  await pg!`DELETE FROM billing_usage_export_gaps WHERE org_id = ${orgId}`;
  await cleanupOrg(pg!, orgId);
}

const outboxRows = (orgId: string) => pg!`SELECT * FROM billing_usage_outbox WHERE org_id = ${orgId} ORDER BY settlement_from`;
const outboxCount = async (orgId: string) => Number((await pg!`SELECT count(*)::int AS n FROM billing_usage_outbox WHERE org_id = ${orgId}`)[0].n);
const gapCount = async (orgId: string) => Number((await pg!`SELECT count(*)::int AS n FROM billing_usage_export_gaps WHERE org_id = ${orgId}`)[0].n);
const watermark = async (id: string) => (await pg!`SELECT * FROM billing_request_watermarks WHERE id = ${id}`)[0] as any;

// ── C1: capture ON ───────────────────────────────────────────────────────────

dbTest('C1 capture ON: exactly one outbox row with the right identity/quantity, and the native watermark still advances', async () => {
  const org = await makeOrg(pg!);
  try {
    await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
    const b = batch({ org_id: org, from: 0, quantity: 7 });
    const delta = await settleRequestBucket(b);
    expect(delta).toBe(7);

    const rows = await outboxRows(org);
    expect(rows.length).toBe(1);
    const row = rows[0] as any;
    expect(row.id).toBe(`requests:${b.id}:${b.from}:${b.quantity}`);
    expect(Number(row.quantity)).toBe(b.quantity - b.from);
    expect(new Date(row.usage_ts).toISOString()).toBe(b.ts);
    expect(row.state).toBe('pending');
    expect(Number(row.schema_version)).toBe(1);
    expect(row.payload.id).toBe(row.id);

    const wm = await watermark(b.id);
    expect(Number(wm.quantity)).toBe(7);
  } finally { await dropOrg(org); }
});

// ── C2: capture OFF (default) ───────────────────────────────────────────────

dbTest('C2 capture OFF (default): settlement succeeds, zero outbox rows, zero gap rows', async () => {
  const org = await makeOrg(pg!);
  try {
    const b = batch({ org_id: org, from: 0, quantity: 4 });
    const delta = await settleRequestBucket(b);
    expect(delta).toBe(4);
    expect(await outboxCount(org)).toBe(0);
    expect(await gapCount(org)).toBe(0);
    const wm = await watermark(b.id);
    expect(Number(wm.quantity)).toBe(4);
  } finally { await dropOrg(org); }
});

// ── C3: settlement replay ───────────────────────────────────────────────────

dbTest('C3 settlement replay: the same batch settled twice returns 0 the second time, and the outbox stays at exactly one row', async () => {
  const org = await makeOrg(pg!);
  try {
    await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
    const b = batch({ org_id: org, from: 0, quantity: 6 });
    expect(await settleRequestBucket(b)).toBe(6);
    expect(await settleRequestBucket(b)).toBe(0);

    const rows = await outboxRows(org);
    expect(rows.length).toBe(1);
    expect((rows[0] as any).id).toBe(`requests:${b.id}:0:6`);
  } finally { await dropOrg(org); }
});

// ── C4: sequential settlements on the same stream ───────────────────────────

dbTest('C4 sequential settlements on one stream produce two distinct rows summing to the total advance, never the cumulative watermark', async () => {
  const org = await makeOrg(pg!);
  try {
    await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
    const streamId = uniqId('req');
    const sandboxId = uniqId('sbx');
    const first = batch({ org_id: org, id: streamId, sandbox_id: sandboxId, from: 0, quantity: 5 });
    expect(await settleRequestBucket(first)).toBe(5);
    const second = batch({ org_id: org, id: streamId, sandbox_id: sandboxId, from: 5, quantity: 12 });
    expect(await settleRequestBucket(second)).toBe(7);

    const rows = await outboxRows(org) as any[];
    expect(rows.length).toBe(2);
    expect(rows[0].id).toBe(`requests:${streamId}:0:5`);
    expect(Number(rows[0].quantity)).toBe(5);
    expect(rows[1].id).toBe(`requests:${streamId}:5:12`);
    expect(Number(rows[1].quantity)).toBe(7);
    expect(rows[0].id).not.toBe(rows[1].id);

    const sum = Number(rows[0].quantity) + Number(rows[1].quantity);
    expect(sum).toBe(12);
    // Neither row is the cumulative watermark (12) — each is a delta.
    for (const r of rows) expect(Number(r.quantity)).not.toBe(12);
  } finally { await dropOrg(org); }
});

// ── C5: native rollback ──────────────────────────────────────────────────────

dbTest('C5 native ROLLBACK: settling against a missing organization writes zero outbox rows and never advances the watermark', async () => {
  const missingOrg = uniqId('org_missing');
  await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
  const b = batch({ org_id: missingOrg, from: 0, quantity: 3 });
  try {
    await expect(settleRequestBucket(b)).rejects.toThrow('request settlement organization missing');
    expect(await outboxCount(missingOrg)).toBe(0);
    const wm = await watermark(b.id);
    expect(wm).toBeUndefined();
  } finally {
    // No org row was ever created (that's the point) — just sweep any stray rows.
    await pg!`DELETE FROM billing_usage_outbox WHERE org_id = ${missingOrg}`;
    await pg!`DELETE FROM billing_request_watermarks WHERE org_id = ${missingOrg}`;
  }
});

// ── C6: zero price, not enforced ─────────────────────────────────────────────

dbTest('C6 zero price + not enforced: the outbox row is still written with the correct delta (shadow meters physical usage, not money)', async () => {
  const org = await makeOrg(pg!);
  try {
    await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
    const b = batch({ org_id: org, unit: 0, enforced: false, rows_enabled: true, from: 0, quantity: 9 });
    expect(await settleRequestBucket(b)).toBe(9);

    const rows = await outboxRows(org) as any[];
    expect(rows.length).toBe(1);
    expect(Number(rows[0].quantity)).toBe(9);
    expect(rows[0].id).toBe(`requests:${b.id}:0:9`);
  } finally { await dropOrg(org); }
});

// ── C7: backlog shed ──────────────────────────────────────────────────────────

dbTest('C7 backlog shed: at/above the ceiling, no outbox row is written; a gap row accumulates shed_quantity/shed_settlements; native settlement still commits', async () => {
  const org = await makeOrg(pg!);
  try {
    await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, 'test');
    await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, 1, 'test');
    setBacklogEstimate(5); // >= ceiling of 1 -> shedding
    expect(backlogShedding()).toBe(true);

    const streamId = uniqId('req');
    const sandboxId = uniqId('sbx');

    const first = batch({ org_id: org, id: streamId, sandbox_id: sandboxId, from: 0, quantity: 4 });
    expect(await settleRequestBucket(first)).toBe(4);
    expect(await outboxCount(org)).toBe(0);

    let gaps = await pg!`SELECT shed_quantity, shed_settlements, reason FROM billing_usage_export_gaps
      WHERE org_id = ${org} AND meter = 'requests' AND usage_ts = ${HOUR}::timestamptz` as any[];
    expect(gaps.length).toBe(1);
    expect(Number(gaps[0].shed_quantity)).toBe(4);
    expect(Number(gaps[0].shed_settlements)).toBe(1);
    expect(gaps[0].reason).toBe('backlog_ceiling');

    let wm = await watermark(streamId);
    expect(Number(wm.quantity)).toBe(4); // native settlement committed despite the shed

    // Settle again in the same hour: the gap accumulates rather than replacing.
    const second = batch({ org_id: org, id: streamId, sandbox_id: sandboxId, from: 4, quantity: 10 });
    expect(await settleRequestBucket(second)).toBe(6);
    expect(await outboxCount(org)).toBe(0);

    gaps = await pg!`SELECT shed_quantity, shed_settlements FROM billing_usage_export_gaps
      WHERE org_id = ${org} AND meter = 'requests' AND usage_ts = ${HOUR}::timestamptz` as any[];
    expect(gaps.length).toBe(1);
    expect(Number(gaps[0].shed_quantity)).toBe(10); // 4 + 6
    expect(Number(gaps[0].shed_settlements)).toBe(2);

    wm = await watermark(streamId);
    expect(Number(wm.quantity)).toBe(10);
  } finally { await dropOrg(org); }
});

// ── C8: hysteresis ────────────────────────────────────────────────────────────
// Pure backlog-shedding logic, but the ceiling can only be changed through the
// config layer, which is DB-backed — hence living here rather than in the
// no-DB contract.test.ts.

dbTest('C8 hysteresis: shedding engages at the ceiling and releases only below 90% of it', async () => {
  await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, 100, 'test');
  __resetCaptureStateForTest();

  setBacklogEstimate(100);
  expect(backlogShedding()).toBe(true);

  setBacklogEstimate(95);
  expect(backlogShedding(), 'must stay shedding above the 90% release line').toBe(true);

  setBacklogEstimate(89);
  expect(backlogShedding(), 'must release once below 90% of the ceiling').toBe(false);
});
