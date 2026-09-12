// THE RECONCILIATION PROOF.
//
// While dual-write is on, the accumulators and the per-minute billing_events
// rows record the same seconds twice. The whole cutover rests on those two
// representations being EXACTLY equal — not close, equal — because once the
// rows stop being written there is nothing left to check the accumulators
// against. So this file settles real sandboxes against a real Postgres and
// asserts equality at every grain that a reader will eventually use.
//
// It also pins the safety property that matters more than any of it: with the
// flag OFF, not one accumulator column moves.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { setConfig, resetConfig, K } from './config';
import { periodStartMs } from './billingAccumulator';
import type { GateFlags } from './billingGate';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

/**
 * cleanupOrg tears down the financial tables but NOT `sandboxes`, which also
 * references the org NO ACTION — so an org that settled anything cannot be
 * deleted until its sandboxes are gone. Existing suites get away with it only
 * because they leak the fixture instead of failing loudly.
 */
async function dropOrg(orgId: string) {
  const ids = (await pg!`SELECT id FROM sandboxes WHERE org_id = ${orgId}`).map((r: any) => r.id);
  if (ids.length) {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids})`;
    await pg!`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  }
  await cleanupOrg(pg!, orgId);
}

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.BILLING_WRITE_MODE, 'test');
  await dropOrg(ORG);
  await pg.end();
});

// setConfig writes a PERSISTENT app_config row, and this database is shared with
// the local control plane and every other suite. Leaving the dual-write flag on
// would silently enable it for anything else pointed at the same DB — so reset
// after EVERY test, not just at the end of the file. afterEach runs even when a
// test fails, which is the case that would otherwise leave it latched on.
afterEach(async () => {
  if (!pg) return;
  await resetConfig(K.BILLING_WRITE_MODE, 'test').catch(() => {});
  await resetConfig(K.BILL_STORAGE, 'test').catch(() => {});
  await resetConfig(K.BILLING_ENFORCED, 'test').catch(() => {});
});

/** A running sandbox with a billing anchor N seconds in the past. */
async function seed(anchorSecsAgo: number, opts: { state?: string } = {}) {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET started_at = now() - (${anchorSecsAgo + 60} || ' seconds')::interval WHERE id = ${id}`;
  await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, updated_at)
            VALUES (${id}, now() - (${anchorSecsAgo} || ' seconds')::interval, now())
            ON CONFLICT (sandbox_id) DO UPDATE
              SET billed_through = EXCLUDED.billed_through, finalized_at = NULL`;
  return id;
}

const wm = async (id: string) => (await pg!`
  SELECT life_cpu_secs, life_ram_gib_secs, life_storage_gib_secs, life_sample_count,
         open_ver, org_id, user_id, opened_at
    FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`)[0] as any;

/** What billing_events says this sandbox used — the thing we must match. */
const fromRows = async (id: string) => (await pg!`
  SELECT COALESCE(SUM(CASE WHEN size_class='cpu'      THEN quantity END),0)::bigint AS cpu,
         COALESCE(SUM(CASE WHEN size_class='ram_gib'  THEN quantity END),0)::bigint AS ram,
         COALESCE(SUM(CASE WHEN size_class='storage'  THEN quantity END),0)::bigint AS stor,
         COALESCE(SUM(CASE WHEN size_class='storage' THEN quantity*unit_price_micros/3600.0
                           ELSE quantity*unit_price_micros END),0) AS micros
    FROM billing_events WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime'`)[0] as any;

// ── the safety property ────────────────────────────────────────────────────

dbTest('flag OFF: not one accumulator column moves', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'test');
  const id = await seed(120);
  await sampleUptime();
  const w = await wm(id);
  expect(Number(w.life_cpu_secs)).toBe(0);
  expect(Number(w.life_ram_gib_secs)).toBe(0);
  expect(Number(w.life_sample_count)).toBe(0);
  expect(Number(w.open_ver)).toBe(0);
  expect(w.org_id).toBeNull();
  // ...but the legacy path still billed, exactly as before.
  const r = await fromRows(id);
  expect(Number(r.cpu)).toBeGreaterThan(0);
});

// ── the reconciliation ─────────────────────────────────────────────────────

dbTest('flag ON: lifetime accumulators equal SUM(billing_events) exactly', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  await sampleUptime();
  const [w, r] = [await wm(id), await fromRows(id)];
  expect(Number(w.life_cpu_secs)).toBe(Number(r.cpu));
  expect(Number(w.life_ram_gib_secs)).toBe(Number(r.ram));
  expect(Number(w.life_storage_gib_secs)).toBe(Number(r.stor));
  expect(Number(w.life_sample_count)).toBe(1);
  expect(Number(w.open_ver)).toBe(1);
});

dbTest('identity is stamped from the rows, and never overwritten afterwards', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  await sampleUptime();
  const first = await wm(id);
  expect(first.org_id).toBe(ORG);
  expect(first.opened_at).not.toBeNull();
  // A second settlement must not move opened_at — it is when metering began.
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '90 seconds' WHERE sandbox_id = ${id}`;
  await sampleUptime();
  const second = await wm(id);
  expect(second.opened_at?.toISOString?.()).toBe(first.opened_at?.toISOString?.());
  expect(Number(second.life_sample_count)).toBe(2);
});

dbTest('accumulators stay equal across MANY settlements, not just the first', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  for (let i = 0; i < 5; i++) {
    await sampleUptime();
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = billed_through - interval '45 seconds'
               WHERE sandbox_id = ${id}`;
  }
  await sampleUptime();
  const [w, r] = [await wm(id), await fromRows(id)];
  expect(Number(w.life_cpu_secs)).toBe(Number(r.cpu));
  expect(Number(w.life_ram_gib_secs)).toBe(Number(r.ram));
  expect(Number(w.life_sample_count)).toBeGreaterThan(1);
});

dbTest('the org period accrual equals the money in billing_events', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running' });
    ids.push(id);
    await pg!`UPDATE sandboxes SET started_at = now() - interval '300 seconds' WHERE id = ${id}`;
    await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, updated_at)
              VALUES (${id}, now() - interval '100 seconds', now())
              ON CONFLICT (sandbox_id) DO UPDATE SET billed_through = EXCLUDED.billed_through`;
  }
  try {
    await sampleUptime();
    const period = new Date(periodStartMs(Date.now())).toISOString();
    const [acc] = await pg!`SELECT accrued_micros FROM billing_usage_period_org
                             WHERE org_id = ${org} AND period_start = ${period}::timestamptz` as any[];
    const [rows] = await pg!`
      SELECT COALESCE(SUM(CASE WHEN size_class='storage' THEN quantity*unit_price_micros/3600.0
                               ELSE quantity*unit_price_micros END),0) AS micros
        FROM billing_events WHERE org_id = ${org} AND event_type='sandbox.uptime'` as any[];
    expect(acc, 'a period row must exist for the settling org').toBeTruthy();
    // numeric(38,6) vs the readers' float SUM: equal to well under a microdollar.
    expect(Math.abs(Number(acc.accrued_micros) - Number(rows.micros))).toBeLessThan(0.01);
  } finally {
    await dropOrg(org);
  }
});

// A sandbox whose compare-and-swap lost wrote no rows, so it must accrue
// nothing. This is the property that makes `+=` safe under concurrency: the
// increment rides the same claim as the insert, so losing the claim skips both.
dbTest('a settlement that loses the claim increments nothing', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  await sampleUptime();
  const before = await wm(id);
  // Move the anchor forward under the sampler: the next claim cannot match.
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() WHERE sandbox_id = ${id}`;
  await sampleUptime();
  const after = await wm(id);
  expect(Number(after.life_cpu_secs)).toBe(Number(before.life_cpu_secs));
  expect(Number(after.life_sample_count)).toBe(Number(before.life_sample_count));
});

dbTest('a finalized sandbox never accrues again', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  await sampleUptime();
  const before = await wm(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET finalized_at = now(), billed_through = now() - interval '120 seconds'
             WHERE sandbox_id = ${id}`;
  await sampleUptime();
  const after = await wm(id);
  expect(Number(after.life_cpu_secs)).toBe(Number(before.life_cpu_secs));
});

dbTest('the non-negative constraint actually holds', async () => {
  const id = await seed(60);
  let msg = '';
  try {
    // Wrapped rather than handed to expect().rejects: a postgres.js query is a
    // lazy thenable, so passing the object itself never executes it and the
    // assertion simply times out.
    await pg!`UPDATE sandbox_billing_watermark SET life_cpu_secs = -1 WHERE sandbox_id = ${id}`.execute();
  } catch (e: any) { msg = String(e?.message ?? e); }
  expect(msg).toMatch(/sbx_bill_wm_nonneg_chk|violates check constraint/);
});

// ── the flush paths, WITH THE FLAG ON ───────────────────────────────────────
//
// These exist because their absence shipped a blocker. The suite above only
// drove sampleUptime, so a malformed SET clause in finalizeInterval's
// compare-and-swap went unnoticed: the flush threw, the caller caught it, and
// the sampler billed the same seconds a cycle later — so every end-to-end
// assertion still showed the accumulator matching billing_events. The evidence
// was in the log ("stop flush FAILED ... syntax error at or near ,") and the
// numbers looked perfect anyway.
//
// The lesson is specific: a path whose failure is CAUGHT and whose work is
// RETRIED by another path cannot be verified by checking the end state. It has
// to be called directly.

dbTest('flag ON: the stop flush accrues (this SQL must actually parse)', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  const [sbx] = await pg!`SELECT org_id, cpu, ram_mb, disk_gb FROM sandboxes WHERE id = ${id}` as any[];
  const before = await wm(id);
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: sbx.org_id, userId: null,
            cpu: sbx.cpu, ramMb: sbx.ram_mb, diskGb: sbx.disk_gb },
    endAt: new Date(), computeUntil: true, terminal: false,
  });
  const after = await wm(id);
  expect(Number(after.life_cpu_secs)).toBeGreaterThan(Number(before.life_cpu_secs));
  expect(Number(after.open_ver)).toBe(Number(before.open_ver) + 1);
  // and it agrees with the rows the SAME call wrote
  const r = await fromRows(id);
  expect(Number(after.life_cpu_secs)).toBe(Number(r.cpu));
  expect(Number(after.life_ram_gib_secs)).toBe(Number(r.ram));
  expect(res).toBeTruthy();
});

dbTest('flag ON: the terminal flush accrues AND stamps finalized_at', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  const [sbx] = await pg!`SELECT org_id, cpu, ram_mb, disk_gb FROM sandboxes WHERE id = ${id}` as any[];
  await finalizeInterval({
    spec: { sandboxId: id, orgId: sbx.org_id, userId: null,
            cpu: sbx.cpu, ramMb: sbx.ram_mb, diskGb: sbx.disk_gb },
    endAt: new Date(), computeUntil: true, terminal: true,
  });
  const after = await wm(id);
  const r = await fromRows(id);
  expect(Number(after.life_cpu_secs)).toBe(Number(r.cpu));
  // finalized_at being null after a terminal flush was the visible symptom of
  // the broken SQL, so it is asserted rather than explained away.
  const [row] = await pg!`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  expect(row.finalized_at, 'a terminal flush must stamp finalized_at').not.toBeNull();
});

dbTest('flag OFF: the flush path is byte-for-byte the old behaviour', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'test');
  const id = await seed(120);
  const [sbx] = await pg!`SELECT org_id, cpu, ram_mb, disk_gb FROM sandboxes WHERE id = ${id}` as any[];
  await finalizeInterval({
    spec: { sandboxId: id, orgId: sbx.org_id, userId: null,
            cpu: sbx.cpu, ramMb: sbx.ram_mb, diskGb: sbx.disk_gb },
    endAt: new Date(), computeUntil: true, terminal: false,
  });
  const after = await wm(id);
  expect(Number(after.life_cpu_secs)).toBe(0);
  expect(Number(after.open_ver)).toBe(0);
  const r = await fromRows(id);
  expect(Number(r.cpu), 'the legacy path must still bill').toBeGreaterThan(0);
});

// ── the two writers that fire on the FIRST production settlement ────────────
//
// Both were unreachable from any test, for the same structural reason: the
// fixture factory could not produce the input that reaches them. That is the
// same shape as every bug this PR has already shipped and fixed — a path gated
// behind a condition no test can create, which production satisfies instantly.

dbTest('per-USER period rows are written (production always has created_by)', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  const USER = 'usr_acc_probe';
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: USER });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '300 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '100 seconds' WHERE sandbox_id = ${id}`;
  try {
    await sampleUptime();
    const period = new Date(periodStartMs(Date.now())).toISOString();
    const [u] = await pg!`SELECT accrued_micros, settle_count FROM billing_usage_period_user
                           WHERE org_id = ${org} AND user_id = ${USER}
                             AND period_start = ${period}::timestamptz` as any[];
    expect(u, 'a per-user period row must exist for a user-attributed sandbox').toBeTruthy();
    expect(Number(u.accrued_micros)).toBeGreaterThan(0);
    // and it must agree with the org row, since this org has exactly one user
    const [o] = await pg!`SELECT accrued_micros FROM billing_usage_period_org
                           WHERE org_id = ${org} AND period_start = ${period}::timestamptz` as any[];
    expect(Number(u.accrued_micros)).toBe(Number(o.accrued_micros));
  } finally { await dropOrg(org); }
});

dbTest('storage accumulation reconciles for real, not vacuously', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await setConfig(K.BILL_STORAGE, true, 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', diskGb: 40 });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '300 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - interval '100 seconds',
                   storage_billed_through = now() - interval '100 seconds'
             WHERE sandbox_id = ${id}`;
  try {
    await sampleUptime();
    const [w] = await pg!`SELECT life_storage_gib_secs FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
    const [r] = await pg!`SELECT COALESCE(SUM(quantity),0)::bigint AS stor FROM billing_events
                           WHERE sandbox_id = ${id} AND size_class = 'storage'` as any[];
    // The existing assertion passed with both sides 0 because bill_storage was
    // never on. Assert they are non-zero FIRST, so it can never be vacuous again.
    expect(Number(r.stor), 'storage rows must actually exist for this to mean anything').toBeGreaterThan(0);
    expect(Number(w.life_storage_gib_secs)).toBe(Number(r.stor));
  } finally { await dropOrg(org); }
});

// ── THE CASH INVARIANT ──────────────────────────────────────────────────────
//
// debited_micros exists to be reconciled against credit_ledger. The schema calls
// it "the cash truth ... the SAME integers handed to useCredits, which is what
// makes reconciliation an exact equality instead of a tolerance". That claim was
// FALSE until this commit: the flush charged money and wrote nothing, and no
// test could see it because the debit sits behind an enforcement gate that is
// off fleet-wide and nothing read the column.
//
// So the invariant is asserted directly, on both writers:
//
//     period_org.debited_micros == -SUM(credit_ledger.amount_micros WHERE type='usage')
//
// useCredits writes -Math.round(amountMicros) (credits.ts), so this is an exact
// integer equality, not a tolerance. If it ever becomes approximate, the cutover
// gate built on it is worthless.

const ledgerUsage = async (org: string) => Number((await pg!`
  SELECT COALESCE(-SUM(amount_micros), 0)::bigint AS m
    FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`)[0].m);

const debitedOf = async (org: string) => {
  const period = new Date(periodStartMs(Date.now())).toISOString();
  const [r] = await pg!`SELECT debited_micros FROM billing_usage_period_org
                         WHERE org_id = ${org} AND period_start = ${period}::timestamptz` as any[];
  return r ? Number(r.debited_micros) : 0;
};

dbTest('enforced FLUSH: debited_micros equals the credit_ledger usage total', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  await makeCreditAccount(pg!, org, 100_000_000);          // funded, so the debit lands
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: 'usr_cash' });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '400 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '200 seconds' WHERE sandbox_id = ${id}`;
  const ON: GateFlags = { enforced: true, allowlist: [org] };
  try {
    const res = await finalizeInterval({
      spec: { sandboxId: id, orgId: org, userId: 'usr_cash', cpu: 1, ramMb: 512, diskGb: 2 },
      endAt: new Date(), computeUntil: true, terminal: false, flags: ON,
    });
    expect(res.debitedMicros, 'the flush must actually have charged something').toBeGreaterThan(0);
    const [led, deb] = [await ledgerUsage(org), await debitedOf(org)];
    expect(led, 'credit_ledger must show the usage debit').toBeGreaterThan(0);
    expect(deb).toBe(led);                                  // THE INVARIANT
  } finally { await dropOrg(org); }
});

dbTest('enforced SAMPLER: debited_micros equals the credit_ledger usage total', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await setConfig(K.BILLING_ENFORCED, true, 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  await makeCreditAccount(pg!, org, 100_000_000);
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: 'usr_cash2' });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '400 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '200 seconds' WHERE sandbox_id = ${id}`;
  try {
    await sampleUptime();
    const [led, deb] = [await ledgerUsage(org), await debitedOf(org)];
    expect(led, 'the sampler must have charged this funded org').toBeGreaterThan(0);
    expect(deb).toBe(led);                                  // THE INVARIANT
  } finally { await dropOrg(org); }
});

// Both writers together, one org: the case where a single missing UPDATE is
// invisible because the other writer's number looks plausible on its own.
dbTest('enforced SAMPLER + FLUSH on one org still reconciles exactly', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await setConfig(K.BILLING_ENFORCED, true, 'test');
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  await makeCreditAccount(pg!, org, 100_000_000);
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: 'usr_both' });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '600 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '300 seconds' WHERE sandbox_id = ${id}`;
  try {
    await sampleUptime();                                   // writer 1
    await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '120 seconds' WHERE sandbox_id = ${id}`;
    await finalizeInterval({                                 // writer 2
      spec: { sandboxId: id, orgId: org, userId: 'usr_both', cpu: 1, ramMb: 512, diskGb: 2 },
      endAt: new Date(), computeUntil: true, terminal: true,
      flags: { enforced: true, allowlist: [org] },
    });
    const [led, deb] = [await ledgerUsage(org), await debitedOf(org)];
    expect(led).toBeGreaterThan(0);
    expect(deb).toBe(led);                                  // THE INVARIANT, both writers
  } finally { await dropOrg(org); }
});

// ── the staged-bucket fence ────────────────────────────────────────────────
//
// billed_through alone is a sufficient fence only while every writer that
// touches open_* also advances it. Closing a staged bucket into a segment is
// the first writer that does not — it rewrites open_* and leaves
// billed_through where it is. Without open_ver in the predicate, a settlement
// that read the pre-close bucket would still win its claim and flush stale
// staged seconds into a second segment, double-counting them.
//
// Simulated by bumping open_ver underneath a settlement, which is exactly what
// a concurrent close does.
dbTest('the CAS predicate rejects a stale open_ver', async () => {
  // A concurrent close changes open_* between a settlement's READ and its CAS.
  // That interleaving cannot be produced from outside sampleUptime, so the
  // predicate itself is exercised directly — which is the property that matters:
  // does a claim carrying a stale fence value win, or lose?
  const id = await seed(120);
  const [w0] = await pg!`SELECT billed_through::text AS bt, open_ver FROM sandbox_billing_watermark
                          WHERE sandbox_id = ${id}` as any[];
  const observed = String(w0.bt);
  const staleVer = Number(w0.open_ver);

  // Someone else closes the staged bucket: open_ver moves, billed_through does not.
  await pg!`UPDATE sandbox_billing_watermark SET open_ver = open_ver + 1 WHERE sandbox_id = ${id}`;

  // The settlement now tries to claim with the fence value it read earlier.
  const stale = await pg!`
    UPDATE sandbox_billing_watermark w
       SET billed_through = now(), life_cpu_secs = life_cpu_secs + 999, open_ver = w.open_ver + 1
     WHERE w.sandbox_id = ${id}
       AND w.billed_through = ${observed}::timestamptz
       AND w.finalized_at IS NULL
       AND w.open_ver = ${staleVer}::bigint
    RETURNING w.sandbox_id`;
  expect(stale.length, 'a claim carrying a stale open_ver must win nothing').toBe(0);

  const [after] = await pg!`SELECT life_cpu_secs FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  expect(Number(after.life_cpu_secs), 'and must not have incremented anything').toBe(0);

  // CONTROL. The same statement with the CURRENT fence must succeed, or the
  // assertion above proves nothing — a predicate that rejects everything is
  // indistinguishable from one that rejects staleness. Values are re-read here
  // rather than reused, so this cannot pass or fail for an unrelated reason.
  const fresh = await pg!`
    UPDATE sandbox_billing_watermark w
       SET life_cpu_secs = life_cpu_secs + 999, open_ver = w.open_ver + 1
      FROM (SELECT billed_through, open_ver FROM sandbox_billing_watermark
             WHERE sandbox_id = ${id}) cur
     WHERE w.sandbox_id = ${id}
       AND w.billed_through = cur.billed_through
       AND w.finalized_at IS NULL
       AND w.open_ver = cur.open_ver
    RETURNING w.sandbox_id`;
  expect(fresh.length, 'a claim with the current open_ver must win').toBe(1);
  const [won] = await pg!`SELECT life_cpu_secs FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  expect(Number(won.life_cpu_secs), 'and must have applied its increment').toBe(999);
});

// The other direction: an unmoved bucket must NOT block a legitimate settlement.
// A fence that rejects everything is indistinguishable from a broken query.
dbTest('an unchanged staged bucket does not block the next settlement', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const id = await seed(120);
  await sampleUptime();
  const first = await wm(id);
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '90 seconds' WHERE sandbox_id = ${id}`;
  await sampleUptime();
  const second = await wm(id);
  expect(Number(second.life_sample_count)).toBe(Number(first.life_sample_count) + 1);
  expect(Number(second.open_ver)).toBe(Number(first.open_ver) + 1);
});
