// A CAPPED STOP FLUSH MUST STAMP ITS ROW WHERE IT SETTLED, NOT WHERE IT LOOKED.
//
// The sampler already does this, and billingClampDeferral.int.test.ts locks it
// in ("a capped row is stamped at the instant it settled through, not at the
// sample"): buildSampleRows carries a PER-ROW `tsMs` precisely because a clamped
// compute interval and an unclamped storage one on the same sandbox legitimately
// end at different instants (billing.ts:494-504, billing.ts:1262).
//
// The stop/delete flush never got the same treatment. finalizeInterval computes
// `newStorageMs` — the instant storage actually settled through, which on a
// capped, deferrable stop is `storageBase + MAX_SAMPLE_SECS` and can be HOURS
// before `endAt` — writes it to `storage_billed_through`, and hands it to the
// segment planner as `storageToMs`. Then it stamps EVERY billing_events row,
// storage included, with a single shared `endAt` (billingFinalize.ts:727 ->
// insertRows at :242).
//
// So one settlement records three different instants for the same seconds:
//
//   storage_billed_through    = newStorageMs        (base + 900s)
//   storage segment           settled_through/ended_at = newStorageMs
//   storage billing_events.ts = endAt               (up to max_arrears later)
//
// WHY IT COSTS MONEY. The compact-read contract splits the two representations
// on the coverage boundary C: raw uptime rows count only where `ts < C`
// (usageSource.ts:116) and segments only where `settled_through >= C`
// (usageSource.ts:233, :311). A storage settlement with
// `newStorageMs < C <= endAt` is therefore excluded from BOTH sides — the row
// sits above C and its segment ends below it — and the seconds vanish from every
// windowed usage reader, the dashboard, and per-sandbox usage. The direction is
// always undercount, never double-count, because settled_through <= ts always.
//
// It is also a standing page: alert-cron's cutoverUncoveredRows requires, for
// every uptime row above C, a segment whose span CONTAINS its ts. A capped stop
// flush violates that by construction.
//
// Run: `DATABASE_URL=... bun test src/billingFlushClampStamp.int.test.ts`
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { finalizeInterval } from './billingFinalize';
import { MAX_SAMPLE_SECS } from './billingMeter';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
let snapshot: Array<{ key: string; value: unknown; updated_by: string }> = [];

const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE, K.BILL_STORAGE,
                  K.BILLING_ENFORCED] as const;

/**
 * A running sandbox whose BOTH watermarks are `behindSecs` in the past.
 *
 * started_at is pushed well back so the compute base is the watermark and not
 * the started_at clamp — the clamp is not what is under test here.
 */
async function seed(behindSecs: number, diskGb = 10): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running', diskGb });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** The stop flush, exactly as api/hosts.ts runs it for running -> stopped. */
async function stopFlush(id: string): Promise<void> {
  const [s] = await pg!`SELECT org_id, created_by, cpu, ram_mb, disk_gb FROM sandboxes WHERE id = ${id}` as any[];
  await finalizeInterval({
    spec: { sandboxId: id, orgId: s.org_id, userId: s.created_by ?? null,
            cpu: Number(s.cpu), ramMb: Number(s.ram_mb), diskGb: Number(s.disk_gb) },
    endAt: new Date(),
    computeUntil: true,
    terminal: false,
  });
}

type Stamps = {
  storage_ts: Date | null;
  storage_wm: Date;
  seg_settled: Date | null;
  compute_ts: Date | null;
  compute_wm: Date;
};

async function stamps(id: string): Promise<Stamps> {
  const [r] = await pg!`
    SELECT (SELECT ts FROM billing_events
             WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'storage'
             ORDER BY ts DESC LIMIT 1)                              AS storage_ts,
           (SELECT ts FROM billing_events
             WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'
             ORDER BY ts DESC LIMIT 1)                              AS compute_ts,
           w.storage_billed_through                                  AS storage_wm,
           w.billed_through                                          AS compute_wm,
           (SELECT settled_through FROM billing_usage_segments
             WHERE sandbox_id = ${id} AND bill_state = 'storage'
             ORDER BY segment_version DESC LIMIT 1)                 AS seg_settled
      FROM sandbox_billing_watermark w
     WHERE w.sandbox_id = ${id}` as any[];
  return r as Stamps;
}

const secsBetween = (a: Date | null, b: Date | null): number =>
  Math.abs(new Date(a as Date).getTime() - new Date(b as Date).getTime()) / 1000;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by FROM app_config
                       WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  // dual: rows AND segments, so both representations of the same settlement are
  // written and can be compared against each other and against the watermark.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'flushClampStamp.int');
  await setConfig(K.BILL_STORAGE, true, 'flushClampStamp.int');
  await setConfig(K.BILLING_ENFORCED, false, 'flushClampStamp.int');
  __setPolicyForTest(K.CPU_PRICE, 9);
  __setPolicyForTest(K.RAM_PRICE, 3);
  __setPolicyForTest(K.STORAGE_PRICE, 72);
  // A flush settles at most billing.max_arrears_secs (never less than
  // MAX_SAMPLE_SECS). Pin it to the floor so a 3600 s debt still produces the
  // capped, deferred stop this suite is about.
  __setPolicyForTest(K.MAX_ARREARS_SECS, MAX_SAMPLE_SECS);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (ORG) await cleanupOrg(pg, ORG);
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  // Billing config is GLOBAL. A suite that flips a flag owns putting it back, or
  // it silently reconfigures whatever runs next in the same process.
  await pg`DELETE FROM app_config WHERE updated_by = 'flushClampStamp.int'`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, now())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
  }
  await loadConfig();
  await pg.end({ timeout: 5 });
});

// ── 1. the premise: a capped stop DOES defer storage short of endAt ─────────
//
// If this fails the rest of the file proves nothing, so it is asserted first
// rather than assumed. 3600s behind, 900s billable in one settlement, so the
// storage watermark must land ~2700s before the stop instant.

dbTest('a capped stop defers storage: the watermark lands short of the stop instant', async () => {
  const id = await seed(3600);
  const before = new Date();

  await stopFlush(id);

  const s = await stamps(id);
  const shortfall = secsBetween(s.storage_wm, before);
  expect(shortfall).toBeGreaterThan(3600 - MAX_SAMPLE_SECS - 30);
  expect(shortfall).toBeLessThan(3600 - MAX_SAMPLE_SECS + 30);
});

// ── 2. THE DEFECT ──────────────────────────────────────────────────────────

dbTest('a capped stop flush stamps its storage row where it settled, not at the stop', async () => {
  const id = await seed(3600);

  await stopFlush(id);

  const s = await stamps(id);
  expect(s.storage_ts).not.toBeNull();
  // ts IS the end of the interval the row covers. Every reader treats it that
  // way; the coverage boundary splits on it; cutoverUncoveredRows asserts it
  // outright. It must equal the instant the watermark says was settled through.
  expect(secsBetween(s.storage_ts, s.storage_wm)).toBeLessThan(0.002);
});

dbTest('the row and its segment describe the same interval', async () => {
  const id = await seed(3600);

  await stopFlush(id);

  const s = await stamps(id);
  expect(s.seg_settled).not.toBeNull();
  // The segment already ends at newStorageMs. A row stamped ~45 minutes later
  // is a row no segment's span contains, which is the uncovered-row page.
  expect(secsBetween(s.storage_ts, s.seg_settled)).toBeLessThan(0.002);
});

dbTest('no uptime row sits outside the span of a segment for the same resource', async () => {
  const id = await seed(3600);

  await stopFlush(id);

  // cutoverUncoveredRows' own predicate, copied from scripts/alert-cron.ts:1089
  // and scoped to this sandbox — including the bill_state match, without which
  // the COMPUTE segment (which does span all the way to endAt) hides the
  // orphaned storage row and the check silently passes.
  const [r] = await pg!`
    SELECT count(*)::int AS uncovered
      FROM billing_events be
     WHERE be.sandbox_id = ${id}
       AND be.event_type = 'sandbox.uptime'
       AND NOT EXISTS (
             SELECT 1 FROM billing_usage_segments g
              WHERE g.sandbox_id = be.sandbox_id
                AND g.bill_state = CASE WHEN be.size_class = 'storage' THEN 'storage' ELSE 'compute' END
                AND g.started_at < be.ts
                AND COALESCE(g.ended_at, g.settled_through) >= be.ts)` as any[];
  expect(Number(r.uncovered)).toBe(0);
});

// ── 3. compute is a different case, and must NOT be changed ────────────────
//
// A capped COMPUTE settlement cannot defer: the box is leaving a compute state,
// so the remainder is forgiven on purpose (counted into
// platinum_billing_forgiven_secs_total and logged). Its watermark and its
// segment both go to endAt, so its row belongs at endAt too. Asserted so a fix
// to the storage stamp cannot quietly "tidy" compute into deferring as well.

dbTest('the compute row still stamps at the stop instant, where its watermark went', async () => {
  const id = await seed(3600);

  await stopFlush(id);

  const s = await stamps(id);
  expect(s.compute_ts).not.toBeNull();
  expect(secsBetween(s.compute_ts, s.compute_wm)).toBeLessThan(0.002);
});

// ── 4. an uncapped stop is unchanged ───────────────────────────────────────

dbTest('an uncapped stop still stamps every row at the stop instant', async () => {
  const id = await seed(120);

  await stopFlush(id);

  const s = await stamps(id);
  // Nothing was clamped, so storage settled through the stop instant and all
  // three stamps coincide exactly as they always did.
  expect(secsBetween(s.storage_ts, s.storage_wm)).toBeLessThan(0.002);
  expect(secsBetween(s.compute_ts, s.compute_wm)).toBeLessThan(0.002);
  expect(secsBetween(s.storage_ts, s.compute_ts)).toBeLessThan(0.002);
});
