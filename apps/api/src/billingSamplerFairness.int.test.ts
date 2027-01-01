// NO SANDBOX MAY BE STARVED BY THE SAMPLER.
//
// The keyset cursor was reset to '' at the top of every cycle and the candidate
// query orders by s.id, so a fleet larger than SAMPLE_BATCH * SAMPLE_MAX_BATCHES
// had a FIXED id-ordered tail that no cycle ever reached. Not "settled late":
// never settled. Proven clean-room on 250,000 uniformly billable sandboxes over
// 8 cycles — id-rank <= 200,000 produced 3,766,656 billing events, id-rank
// > 200,000 produced exactly zero, and their watermarks still sat at the seed
// instant. With flags.bill_storage on the predicate includes 'stopped', so the
// ceiling is on total non-deleted sandboxes, not on live VMs.
//
// The same cycle also spent its budget on rows that could never be charged for
// anything: in one measured run 99,995 of 200,000 slots went to sandboxes with
// cpu=0, ram_mb=0, disk_gb=0.
//
// Both are reproduced here at a scale a test can run, by shrinking the budget
// rather than by growing the fleet — the cliff is a ratio, so 5 sandboxes
// against a budget of 2 is the same defect as 250,000 against 200,000.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
let cursorSnapshot: Array<{ value: unknown; updated_by: string; updated_at: string }> = [];
/** Watermarks this suite closed out so the rotation arithmetic is about ITS
 *  fleet, restored in afterAll. */
let quiesced: string[] = [];

// The rotation cursor lives in region_state, NOT app_config: it is this
// REGION's scan position, and every region runs its own sampler
// (db/ownership.ts). app_config is global and shared, so a cursor there would
// have one region overwriting another's place in the rotation.
const CURSOR_KEY = 'billing.sample_cursor';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE, K.BILL_STORAGE] as const;

/**
 * Close out every watermark that is currently open, and remember which.
 *
 * The sampler is fleet-wide and the rotation is a property of the WHOLE
 * candidate set, so this suite cannot scope itself with `only` the way the
 * others do — that path deliberately bypasses the cursor. Rather than demand an
 * empty database (which makes the suite depend on the order the runner picked),
 * it closes out whatever is already there and puts it back afterwards. Only
 * rows that were open are touched, and only the one column.
 */
async function quiesceForeignWatermarks(): Promise<string[]> {
  const r = await pg!`UPDATE sandbox_billing_watermark w
                         SET finalized_at = now()
                        FROM sandboxes s
                       WHERE s.id = w.sandbox_id AND w.finalized_at IS NULL
                         AND s.deleted_at IS NULL AND s.state IN ('running', 'stopping', 'stopped')
                    RETURNING w.sandbox_id`;
  return r.map((x: any) => x.sandbox_id as string);
}

async function seed(opts: { cpu?: number; ramMb?: number; diskGb?: number } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg!`UPDATE sandboxes
               SET started_at = now() - interval '1 day',
                   cpu = ${opts.cpu ?? 1}, ram_mb = ${opts.ramMb ?? 512}, disk_gb = ${opts.diskGb ?? 2}
             WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - interval '120 seconds',
                   storage_billed_through = now() - interval '120 seconds'
             WHERE sandbox_id = ${id}`;
  return id;
}

async function billedIds(): Promise<Set<string>> {
  const r = await pg!`SELECT DISTINCT sandbox_id FROM billing_events
                       WHERE org_id = ${ORG} AND event_type = 'sandbox.uptime'`;
  return new Set(r.map((x: any) => x.sandbox_id as string));
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                               FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  cursorSnapshot = await pg`SELECT value, updated_by, updated_at::text AS updated_at
                              FROM region_state WHERE key = ${CURSOR_KEY}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await pg`DELETE FROM region_state WHERE key = ${CURSOR_KEY}`;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingSamplerFairness.int');
  __setPolicyForTest(K.CPU_PRICE, 9);
  __setPolicyForTest(K.RAM_PRICE, 3);
  await setConfig(K.BILL_STORAGE, false, 'billingSamplerFairness.int');
  await pg`DELETE FROM app_config WHERE key = ${K.BILLING_RESUME_AT}`;
  await loadConfig();
  quiesced = await quiesceForeignWatermarks();
  ORG = await makeOrg(pg);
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
  await cleanupOrg(pg, ORG);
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
  await pg`DELETE FROM region_state WHERE key = ${CURSOR_KEY}`;
  for (const row of cursorSnapshot) {
    await pg`INSERT INTO region_state (key, value, updated_by, updated_at)
             VALUES (${CURSOR_KEY}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await pg.end();
});

// ── 1. the tail is reached ─────────────────────────────────────────────────

dbTest('a fleet larger than one cycle is settled by rotation, not starved', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await seed());

  // Budget of two candidates per cycle against five sandboxes: the id-ordered
  // tail is three deep. Before the fix the cursor restarted at '' every cycle,
  // so cycles two and three re-read the SAME first two rows (billing them ~0
  // seconds) and the last three were never read at all.
  await sampleUptime(undefined, undefined, { batch: 2, maxBatches: 1 });
  const afterOne = await billedIds();
  expect(afterOne.size).toBe(2);

  await sampleUptime(undefined, undefined, { batch: 2, maxBatches: 1 });
  await sampleUptime(undefined, undefined, { batch: 2, maxBatches: 1 });

  const settled = await billedIds();
  for (const id of ids) expect(settled.has(id)).toBe(true);
});

// ── 2. and the rotation survives the process that owns it ──────────────────

dbTest('the rotation is persisted, so a failover does not re-starve the same tail', async () => {
  // A leader failover, a redeploy or a crash-loop resets process memory. If the
  // cursor lived only there, every restart would begin the scan at the head of
  // the id order again and the tail would be starved exactly as before — which
  // is why this is in the database and not in a module-level variable.
  await pg!`DELETE FROM region_state WHERE key = ${CURSOR_KEY}`;
  const ordered = [...SBX].sort();

  await sampleUptime(undefined, undefined, { batch: 2, maxBatches: 1 });

  const r = await pg!`SELECT value #>> '{}' AS txt FROM region_state WHERE key = ${CURSOR_KEY}`;
  expect(r.length).toBe(1);
  // Exactly where the cycle stopped: the id order is s.id ASC, so a budget of
  // two leaves the cursor on the SECOND sandbox, and the next cycle — in this
  // process or the one that replaces it — resumes at the third.
  expect(String(r[0].txt ?? '').replace(/^"|"$/g, '')).toBe(ordered[1]);
});

// ── 3. unbillable rows do not consume the budget ───────────────────────────

dbTest('a shape that can meter nothing is not a candidate', async () => {
  // Clear the rotation so this case starts from the head deterministically.
  await pg!`DELETE FROM region_state WHERE key = ${CURSOR_KEY}`;
  await pg!`UPDATE sandbox_billing_watermark SET finalized_at = now()
             WHERE sandbox_id IN ${pg!(SBX)}`;

  // Four rows that can never be charged for anything, then one that can. With
  // flags.bill_storage off, disk_gb alone is not billable either.
  for (let i = 0; i < 4; i++) await seed({ cpu: 0, ramMb: 0, diskGb: 0 });
  const real = await seed();

  // A budget of ONE candidate. The zero-shape rows sort first (they were
  // created first), so before the fix they took the whole budget and the
  // chargeable sandbox was displaced — 99,995 of 200,000 slots, measured.
  await sampleUptime(undefined, undefined, { batch: 1, maxBatches: 1 });

  expect((await billedIds()).has(real)).toBe(true);
});

dbTest('a scoped settlement ignores and preserves a fleet cursor beyond its fixtures', async () => {
  const id = await seed();
  await pg!`INSERT INTO region_state (key, value, updated_by, updated_at)
           VALUES (${CURSOR_KEY}, '"zzzz_after_all_sandboxes"'::jsonb, 'fairness-fixture', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

  await sampleUptime(undefined, { orgId: ORG });

  expect((await billedIds()).has(id)).toBe(true);
  const [cursor] = await pg!`SELECT value #>> '{}' AS value FROM region_state WHERE key = ${CURSOR_KEY}`;
  expect(cursor.value).toBe('zzzz_after_all_sandboxes');
});
