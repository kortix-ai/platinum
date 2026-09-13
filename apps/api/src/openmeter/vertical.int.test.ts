// The vertical slice, driven from the metering entry point rather than from
// settlement.
//
// The other capture tests call `settleRequestBucket` directly, which proves the
// transaction. This one goes in one step earlier: it reserves and serves
// requests exactly as the sandbox proxy does, lets the real buffer aggregate
// and flush them, and then checks what came out the far end. That is what
// catches a disagreement between what the meter counted and what the export
// says was counted.

import { describe, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from '../test/integration';

const DB = process.env.DATABASE_URL || '';
const RUN = DB_READY && !!DB;
const ID = Math.random().toString(36).slice(2, 7);

let pg: ReturnType<typeof postgres>;
let bumpRequests: typeof import('../requestMeter')['bumpRequests'];
let reserveRequest: typeof import('../requestMeter')['reserveRequest'];
let flushRequestUsage: typeof import('../requestMeter')['flushRequestUsage'];
let drainRequestUsage: typeof import('../requestMeter')['drainRequestUsage'];

async function setFlags(capture: boolean) {
  await pg`INSERT INTO app_config (key, value) VALUES
      ('flags.usage_export_capture_enabled', ${JSON.stringify(capture)}::jsonb),
      ('flags.billing_enforced', 'false'::jsonb),
      ('pricing.requests_price_micros', '0'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const { loadConfig } = await import('../config');
  await loadConfig();
}

const org = (n: string) => `org_vert_${ID}_${n}`;

beforeAll(async () => {
  if (!RUN) return;
  pg = postgres(DB, { max: 3, onnotice() {} });
  const rm = await import('../requestMeter');
  bumpRequests = rm.bumpRequests; reserveRequest = rm.reserveRequest;
  flushRequestUsage = rm.flushRequestUsage; drainRequestUsage = rm.drainRequestUsage;
});
afterAll(async () => {
  if (!RUN) return;
  try { await drainRequestUsage(3000); } catch {}
  const like = `org_vert_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_events WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_request_watermarks WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM bauth_organization WHERE id LIKE ${like}`;
  await pg`DELETE FROM app_config WHERE key IN ('flags.usage_export_capture_enabled','flags.billing_enforced','pricing.requests_price_micros')`;
  await pg.end();
});

async function makeOrg(id: string) {
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at)
           VALUES (${id}, 'vert', ${id}, now()) ON CONFLICT DO NOTHING`;
}
const exported = async (o: string) => (await pg`SELECT COALESCE(SUM(quantity),0)::int q,
    count(*)::int n FROM billing_usage_outbox WHERE org_id = ${o}`)[0] as any;
const nativeCount = async (o: string) => (await pg`SELECT COALESCE(SUM(quantity),0)::int q
    FROM billing_request_watermarks WHERE org_id = ${o}`)[0] as any;

describe('request metering vertical slice', () => {
  dbTest('served requests reach the export with the same total the meter counted', async () => {
    const o = org('a'); await makeOrg(o); await setFlags(true);
    const SERVED = 37;
    for (let i = 0; i < SERVED; i++) bumpRequests(`sbx_${ID}`, o, `usr_${ID}`);
    await flushRequestUsage();

    const nat = await nativeCount(o);
    const exp = await exported(o);
    expect(nat.q).toBe(SERVED);
    // The number the export carries is the number the meter settled. Not an
    // approximation of it, and not a cumulative watermark.
    expect(exp.q).toBe(SERVED);
    expect(exp.n).toBeGreaterThan(0);
  });

  dbTest('a released reservation is never exported', async () => {
    const o = org('b'); await makeOrg(o); await setFlags(true);
    for (let i = 0; i < 5; i++) reserveRequest(`sbx_${ID}`, o, null).served();
    // An edge rejection or a failed upstream releases instead of serving; that
    // request was never delivered and must not appear anywhere.
    for (let i = 0; i < 9; i++) reserveRequest(`sbx_${ID}`, o, null).release();
    await flushRequestUsage();
    expect((await nativeCount(o)).q).toBe(5);
    expect((await exported(o)).q).toBe(5);
  });

  dbTest('successive flushes export deltas that sum to the native total', async () => {
    const o = org('c'); await makeOrg(o); await setFlags(true);
    for (let i = 0; i < 4; i++) bumpRequests(`sbx_${ID}`, o, null);
    await flushRequestUsage();
    for (let i = 0; i < 6; i++) bumpRequests(`sbx_${ID}`, o, null);
    await flushRequestUsage();

    const rows = await pg`SELECT quantity, settlement_from, settlement_to FROM billing_usage_outbox
                          WHERE org_id = ${o} ORDER BY settlement_from`;
    expect(rows.length).toBe(2);
    expect(rows.map((r: any) => Number(r.quantity))).toEqual([4, 6]);
    // The second export is the advance, not the running total of 10.
    expect(Number(rows[1]!.settlement_from)).toBe(4);
    expect(Number(rows[1]!.settlement_to)).toBe(10);
    expect((await exported(o)).q).toBe(10);
    expect((await nativeCount(o)).q).toBe(10);
  });

  dbTest('capture off leaves the meter working and exports nothing', async () => {
    const o = org('d'); await makeOrg(o); await setFlags(false);
    for (let i = 0; i < 11; i++) bumpRequests(`sbx_${ID}`, o, null);
    await flushRequestUsage();
    expect((await nativeCount(o)).q).toBe(11);
    expect((await exported(o)).n).toBe(0);
  });

  dbTest('two tenants served through one meter export separately', async () => {
    const a = org('e'), b = org('f');
    await makeOrg(a); await makeOrg(b); await setFlags(true);
    for (let i = 0; i < 8; i++) bumpRequests(`sbx_${ID}_a`, a, null);
    for (let i = 0; i < 3; i++) bumpRequests(`sbx_${ID}_b`, b, null);
    await flushRequestUsage();
    expect((await exported(a)).q).toBe(8);
    expect((await exported(b)).q).toBe(3);
  });
});
