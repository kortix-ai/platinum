// THE PENDING-ACCRUAL READS PLAN WITHOUT WALKING THE CLAIMS INDEX.
//
// pendingOrgAccruals and the per-member pending read check each unshipped
// outbox row against billing_settlement_claims. As a plain NOT EXISTS, Postgres
// plans that as an anti-join, and estimating the join reads the actual extreme
// keys of both primary key indexes. The settlement prune deletes the oldest
// keys from both tables all day, so that read walks the dead entries at the low
// end, on every planning. PROD 2026-11-05: planning 1,288 ms (2,915 buffers
// read from disk) for an execution of 0.25 ms; the spend sweep paid it on every
// new connection, every minute, and GET/PUT of the limits wait for it.
//
// Here the low end of the claims index holds 60,000 dead keys, as the prune
// leaves it, and each statement the code sends is EXPLAINed twice on one
// backend (the second planning has the catalog cached, so what is left is the
// planner's own reads).
import { afterAll, beforeAll, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, DB_READY, intPg } from './test/integration';
import { pendingOrgAccruals } from './spendLimits';
import { userPeriodSpendMicros } from './userSpendLimits';

const pg = intPg(2);
const dialect = new PgDialect();
const TAG = `pendplan${Date.now().toString(36)}`;
const ORG = `org_${TAG}`;
const USER = `user_${TAG}`;
const PERIOD_MS = Date.UTC(2026, 10, 1);
const DEAD_KEYS = 60_000;
let autovacuumWasSet = false;

beforeAll(async () => {
  if (!DB_READY) return;
  // Autovacuum would remove the dead keys this test is about.
  const [rel] = await pg`SELECT coalesce(reloptions, '{}') AS o FROM pg_class WHERE relname = 'billing_settlement_claims'` as any[];
  autovacuumWasSet = (rel?.o as string[] ?? []).some((o) => o.startsWith('autovacuum_enabled='));
  if (!autovacuumWasSet) await pg`ALTER TABLE billing_settlement_claims SET (autovacuum_enabled = false)`;
  // Shipped and claimed rows, so both key columns have statistics to estimate a join from.
  await pg`INSERT INTO billing_settlement_outbox (key, org_id, user_id, period_start, micros, settles, kind, target, created_at, shipped_at)
           SELECT 'acc:' || ${TAG} || ':' || lpad(g::text, 6, '0'), ${ORG}, ${USER}, ${new Date(PERIOD_MS).toISOString()}::timestamptz,
                  1, 1, 'sampler', CASE WHEN g % 2 = 0 THEN 'org' ELSE 'user' END, now(), now()
             FROM generate_series(1, 4000) g`;
  await pg`INSERT INTO billing_settlement_claims (key, org_id)
           SELECT 'acc:' || ${TAG} || ':' || lpad(g::text, 6, '0'), ${ORG} FROM generate_series(1, 4000) g`;
  // The prune's leftovers: keys at the low end of the index, deleted, not vacuumed.
  await pg`INSERT INTO billing_settlement_claims (key, org_id)
           SELECT '000:' || ${TAG} || ':' || lpad(g::text, 6, '0'), ${ORG} FROM generate_series(1, ${DEAD_KEYS}::int) g`;
  await pg`DELETE FROM billing_settlement_claims WHERE key LIKE ${`000:${TAG}:%`}`;
  await pg`ANALYZE billing_settlement_claims`;
  await pg`ANALYZE billing_settlement_outbox`;
});

afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM billing_settlement_claims WHERE org_id = ${ORG}`;
    await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${ORG}`;
    if (!autovacuumWasSet) await pg`ALTER TABLE billing_settlement_claims RESET (autovacuum_enabled)`;
  }
  await pg.end();
});

type Explained = { planningBuffers: number; plan: string };

/** An executor that EXPLAINs every statement touching the claims, twice on one backend, and answers no rows. */
async function explaining(): Promise<{ ex: { execute: (q: any) => Promise<any> }; seen: Explained[]; release: () => void }> {
  const conn = await pg.reserve();
  const seen: Explained[] = [];
  const ex = {
    execute: async (q: any) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      if (!text.includes('billing_settlement_claims')) return [];
      let out: any;
      for (let i = 0; i < 2; i++) {
        const [row] = await conn.unsafe(`EXPLAIN (FORMAT JSON, BUFFERS, SUMMARY) ${text}`, params as any[]) as any[];
        out = row['QUERY PLAN'][0];
      }
      const p = out.Planning ?? {};
      seen.push({ planningBuffers: (p['Shared Hit Blocks'] ?? 0) + (p['Shared Read Blocks'] ?? 0), plan: JSON.stringify(out.Plan) });
      return [];
    },
  };
  return { ex, seen, release: () => conn.release() };
}

function expectUnjoined(e: Explained, what: string) {
  // The claims are probed from a SubPlan, per unshipped row, and never joined.
  expect(e.plan, `${what}: the claim check was planned as a join`).not.toContain('"Join Type":"Anti"');
  expect(e.plan, `${what}: the claim check is not a SubPlan`).toContain('"Parent Relationship":"SubPlan"');
  expect(e.planningBuffers, `${what}: planning read ${e.planningBuffers} buffers`).toBeLessThanOrEqual(20);
}

dbTest('the org pending read plans the claim check as a SubPlan, without reading the claims index', async () => {
  const { ex, seen, release } = await explaining();
  try {
    await pendingOrgAccruals(ORG, PERIOD_MS, ex);
  } finally { release(); }
  expect(seen.length).toBe(1);
  expectUnjoined(seen[0], 'pendingOrgAccruals');
}, 60_000);

dbTest('the member pending read plans the claim check as a SubPlan, without reading the claims index', async () => {
  const { ex, seen, release } = await explaining();
  try {
    await userPeriodSpendMicros(ORG, USER, PERIOD_MS, ex);
  } finally { release(); }
  expect(seen.length).toBe(1);
  expectUnjoined(seen[0], 'the member pending read');
}, 60_000);
