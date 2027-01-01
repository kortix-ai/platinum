// What watches the uptime sampler, against real rows.
//
// Three findings from a load-test campaign are fenced here:
//
//  1. platinum_billing_oldest_unsettled_compute_s — the ONE gauge whose HELP
//     text says "a sustained climb is lost revenue" — scoped to
//     s.state IN ('running','stopping'). With flags.bill_storage on, a STOPPED
//     sandbox's rootfs still accrues against storage_billed_through, and no
//     gauge anywhere could see it. A sandbox stranded in 'stopped' accumulated
//     unbilled storage invisibly.
//
//  2. The same gauge is pinned for ever by a sandbox whose shape meters
//     nothing: it can never advance its compute watermark, so MIN() sticks to it
//     and the gauge reports the age of a row that is not owed anything.
//
//  3. The cycle log's `micros` was one Math.round of a float total while
//     `debited` was a sum of per-org Math.round()s. The two are rounded at
//     different granularities, so subtracting them yields a number that is a
//     rounding artefact rather than a fact — measured drift of +639 and +2,942
//     µ$, always upward. An operator reconciling the line reads that as money
//     that disappeared.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { readBillingHealth, resetBillingHealthCache } from './billingHealth';
import { readBillingCycleGauges } from './billingCycleGauges';
import { sampleUptime } from './billing';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import type { GateFlags } from './billingGate';
import { gather, readConfig, evaluate } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const ORGS: string[] = [];
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
/** Watermarks this suite closed out so the gauges and the cycle line are about
 *  ITS fixtures, restored in afterAll. */
let quiesced: string[] = [];

const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE, K.BILL_STORAGE] as const;

async function newOrg(): Promise<string> {
  const id = await makeOrg(pg!);
  ORGS.push(id);
  return id;
}

/**
 * A sandbox whose watermark is `secsAgo` behind, in both resources.
 *
 * `126` is not arbitrary anywhere it appears below: at disk_gb = 2 and a
 * storage price of 90 µ$/GiB-hour the storage row is worth 126 * 2 * 90 / 3600
 * = 6.3 µ$ — an exact fraction of 0.3, which is what makes the two rounding
 * granularities distinguishable. cpu and ram are integral by construction, so
 * storage is the only source of a fraction.
 */
async function seed(orgId: string, opts: { state?: string; secsAgo?: number; cpu?: number; ramMb?: number; diskGb?: number } = {}) {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  await pg!`UPDATE sandboxes
               SET started_at = now() - interval '1 day',
                   cpu     = ${opts.cpu ?? 1},
                   ram_mb  = ${opts.ramMb ?? 512},
                   disk_gb = ${opts.diskGb ?? 2}
             WHERE id = ${id}`;
  if (opts.secsAgo != null) {
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - (${opts.secsAgo} || ' seconds')::interval,
                     storage_billed_through = now() - (${opts.secsAgo} || ' seconds')::interval
               WHERE sandbox_id = ${id}`;
  }
  return id;
}

/** µ$ this org's uptime rows are worth, under the readers' own scaling. */
async function orgMicros(orgId: string): Promise<number> {
  const r = await pg!`SELECT COALESCE(SUM(CASE WHEN size_class = 'storage'
                                               THEN quantity * unit_price_micros / 3600.0
                                               ELSE quantity * unit_price_micros END), 0) AS m
                        FROM billing_events
                       WHERE org_id = ${orgId} AND event_type = 'sandbox.uptime'`;
  return Number(r[0].m);
}

/** Capture one sampler cycle's summary line. */
async function captureCycle(flags?: GateFlags): Promise<Record<string, string>> {
  const original = console.log;
  let line = '';
  console.log = (...args: unknown[]) => {
    const s = args.map(String).join(' ');
    if (s.startsWith('[billing] sample cycle:')) line = s;
    original(...args);
  };
  try { await sampleUptime(flags); } finally { console.log = original; }
  expect(line).not.toBe('');
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/(\w+)=([^\s]+)/g)) out[m[1]] = m[2];
  return out;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingSamplerBudget.int');
  __setPolicyForTest(K.CPU_PRICE, 9);
  __setPolicyForTest(K.RAM_PRICE, 3);
  __setPolicyForTest(K.STORAGE_PRICE, 90);
  await setConfig(K.BILL_STORAGE, true, 'billingSamplerBudget.int');
  await pg`DELETE FROM app_config WHERE key = ${K.BILLING_RESUME_AT}`;
  await loadConfig();
  // CLOSE OUT WHATEVER IS ALREADY OPEN, AND PUT IT BACK AFTERWARDS.
  //
  // The sampler is fleet-wide and the two health gauges are MIN() over every
  // live watermark, so both are properties of the whole database. api-int runs
  // every suite against one Postgres, and this file failed there while passing
  // locally: two sandboxes another suite had left behind were settled by this
  // cycle, so `candidates` was 7 rather than 5 and the per-org arithmetic was
  // not about this cycle. Demanding an empty database would only move the
  // dependency to the order the runner happened to pick.
  quiesced = (await pg`UPDATE sandbox_billing_watermark w
                          SET finalized_at = now()
                         FROM sandboxes s
                        WHERE s.id = w.sandbox_id AND w.finalized_at IS NULL
                          AND s.deleted_at IS NULL
                    RETURNING w.sandbox_id`).map((x: any) => x.sandbox_id as string);
  TPL = await makeTemplate(pg);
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
  for (const o of ORGS) await cleanupOrg(pg, o);
  if (quiesced.length > 0) {
    await pg`UPDATE sandbox_billing_watermark SET finalized_at = NULL
              WHERE sandbox_id IN ${pg(quiesced)}`;
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// ── 1. the storage half of settlement lag is visible ───────────────────────

dbTest('a STOPPED sandbox with unbilled storage shows up in a health gauge', async () => {
  const org = await newOrg();
  // Deliberately far enough back that no ordinary lag could produce it.
  await seed(org, { state: 'stopped', secsAgo: 7200 });

  // The compute gauge cannot see it and MUST NOT: a stopped sandbox burns no
  // vCPU, so widening that gauge would make every stopped box look like a
  // settlement failure. The point is that the storage half exists at all.
  expect(Math.max(0, (await readBillingCycleGauges(db)).storageAgeRawS ?? 0)).toBeGreaterThanOrEqual(7200);
});

// ── 2. a shape that meters nothing must not pin the compute gauge ──────────

dbTest('a zero-shape sandbox does not pin the oldest-unsettled compute gauge', async () => {
  const org = await newOrg();
  // cpu=0, ram=0, disk=0: a candidate that meters nothing. Its compute
  // watermark can never advance, so before the fix MIN() stuck to it for good.
  await seed(org, { state: 'running', secsAgo: 86_400, cpu: 0, ramMb: 0, diskGb: 0 });
  resetBillingHealthCache();
  const h = await readBillingHealth(db);

  expect(Number(h.oldest_unsettled_compute_s ?? 0)).toBeLessThan(86_400);
});

// ── 2b. and the alert rule sees the same thing from the database ───────────

dbTest('alert-cron sees a stranded stopped sandbox that the compute gauge cannot', async () => {
  // The fixtures above are still live: one stopped box 2h behind on storage and
  // one zero-shape box a day behind on compute. The check must report the
  // former and ignore the latter, which is exactly the pair of mistakes the old
  // single compute-scoped gauge made.
  const g = await gather(pg!, readConfig({}));
  expect(g.failed).toEqual([]);
  expect(g.metrics.billingUnsettledSec).toBeGreaterThanOrEqual(7200);
  expect(g.metrics.billingUnsettledSec).toBeLessThan(86_400);
  const fired = evaluate(g.metrics, readConfig({})).filter((a) => a.key === 'billing_unsettled_age');
  expect(fired).toHaveLength(1);
  expect(fired[0].severity).toBe('critical');
});

// ── 2c. a warm-pool VM is inventory, not a settlement backlog ──────────────

dbTest('a warm-pool VM two days behind pins neither the gauges nor the unsettled alert', async () => {
  // The sampler never bills pool:true rows, so their watermark sits at creation
  // for as long as the pool keeps the VM warm. Prod paged billing_unsettled_age
  // at 143,533 s on exactly this while settlement was healthy.
  const org = await newOrg();
  const pool = await seed(org, { state: 'running', secsAgo: 2 * 86_400 });
  await pg!`UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"pool":"true"}'::jsonb WHERE id = ${pool}`;
  resetBillingHealthCache();
  const h = await readBillingHealth(db);
  expect(Number(h.oldest_unsettled_compute_s ?? 0)).toBeLessThan(86_400);
  expect(Math.max(0, (await readBillingCycleGauges(db)).storageAgeRawS ?? 0)).toBeLessThan(86_400);
  const g = await gather(pg!, readConfig({}));
  expect(g.failed).toEqual([]);
  expect(g.metrics.billingUnsettledSec).toBeLessThan(86_400);
});

// ── 3. the cycle line's three money numbers reconcile ──────────────────────

dbTest('the cycle log rounds `micros` where the money is rounded', async () => {
  // FIVE orgs, each metering a 0.3 µ$ fraction. One rounding of the sum keeps
  // 1.5 of that and rounds it to 2; five roundings of the parts keep none. The
  // gap is the drift an operator cannot reconcile, and it exists for any
  // population whose fractions sum past a half.
  // The sampler is fleet-wide, so the fixtures the two tests above left behind
  // would be settled by this cycle too and the per-org arithmetic below would
  // not be this cycle's. Close them out the way a terminal flush does.
  await pg!`UPDATE sandbox_billing_watermark SET finalized_at = now()
             WHERE sandbox_id IN ${pg!(SBX)}`;
  const orgs: string[] = [];
  for (let i = 0; i < 5; i++) {
    const o = await newOrg();
    orgs.push(o);
    await makeCreditAccount(pg!, o, 50_000_000);
    await seed(o, { secsAgo: 126 });
  }
  // Enforcement covers the first two only, so `enforced` is a real subset and
  // the line's three numbers are three different quantities rather than one
  // printed thrice.
  const flags: GateFlags = { enforced: true, allowlist: [orgs[0], orgs[1]] };

  const cycle = await captureCycle(flags);
  // This suite owns its database (see the resource contract); if anything else
  // is billable in it the per-org arithmetic below is not this cycle's.
  expect(Number(cycle.candidates)).toBe(orgs.length);

  let expectedMetered = 0, expectedEnforced = 0;
  for (const o of orgs) {
    const rounded = Math.round(await orgMicros(o));
    expectedMetered += rounded;
    if (o === orgs[0] || o === orgs[1]) expectedEnforced += rounded;
  }
  // Rounded per org, exactly like the integer handed to useCredits.
  expect(Number(cycle.micros)).toBe(expectedMetered);
  expect(Number(cycle.enforced)).toBe(expectedEnforced);
  // First application of these idempotency keys, so every enforced µ$ moved.
  expect(Number(cycle.debited)).toBe(expectedEnforced);
  // And the whole point: the differences are facts, not rounding.
  expect(Number(cycle.micros) - Number(cycle.enforced)).toBe(expectedMetered - expectedEnforced);
});
