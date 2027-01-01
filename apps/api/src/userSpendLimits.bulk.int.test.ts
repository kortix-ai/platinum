// getUserLimitsBulk — the fix for the /user-limits N+1.
//
// The endpoint used to run `getUserLimit` inside an unbounded Promise.all over the
// member list: 1 query for the members + 2 per member (cap read + a month-long
// billing_events aggregate), all of the aggregates in flight at once. 200 members
// = 401 round trips and 200 concurrent aggregates; 500 members = 1001 and 500.
// One owner opening the Billing tab could saturate the pool.
//
// This suite proves the replacement is (a) exactly two queries no matter how many
// members there are, and (b) numerically identical to the per-user reader it
// replaces — including the storage ÷3600 scaling, which is the one formula that
// silently 3600x's a number if a new reader forgets it.
//
// Run: `bun test src/userSpendLimits.bulk.int.test.ts`
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { getUserLimitsBulk, listUserLimits, getUserLimit } from './userSpendLimits';
import { getUserSpendMicros } from './billing';
import { monthStartMs } from './spendLimits';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const U = { capped: 'usr_bulk_capped', spender: 'usr_bulk_spender', both: 'usr_bulk_both', quiet: 'usr_bulk_quiet' };

const event = async (userId: string | null, sizeClass: string, quantity: number, price: number) => {
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'be_bulk_' + Math.random().toString(36).slice(2)}, ${ORG}, 'sbx_bulk', ${userId},
                    'sandbox.uptime', ${sizeClass}, ${quantity}, ${price}, now())`;
};
const cap = async (userId: string, micros: number) => {
  await pg!`INSERT INTO user_spend_limits (org_id, user_id, usage_limit_micros, period_start, alerted_mask, updated_at)
            VALUES (${ORG}, ${userId}, ${micros}, ${new Date(monthStartMs())}, 0, now())
            ON CONFLICT (org_id, user_id) DO UPDATE SET usage_limit_micros = ${micros}, updated_at = now()`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await cap(U.capped, 5_000_000);
  await cap(U.both, 9_000_000);
  // spender: cpu only          → 1000 × 10          = 10,000 µ$
  await event(U.spender, 'cpu', 1000, 10);
  // both: cpu + storage        → 2000×10 + (3600×90)/3600 = 20,000 + 90 = 20,090 µ$
  await event(U.both, 'cpu', 2000, 10);
  await event(U.both, 'storage', 3600, 90);
  // an unattributed row (user_id NULL) must not land on anybody's tab
  await event(null, 'cpu', 5000, 10);
});

afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('one call returns every cap and every spend, keyed by user', async () => {
  const { byUser, periodStart } = await getUserLimitsBulk(ORG);
  expect(periodStart).toBe(new Date(monthStartMs()).toISOString());

  // capped, no spend
  expect(byUser.get(U.capped)).toEqual({ usageLimitMicros: 5_000_000, periodSpendMicros: 0 });
  // spend, no cap — present, with a null cap (so the caller can render "no cap")
  expect(byUser.get(U.spender)).toEqual({ usageLimitMicros: null, periodSpendMicros: 10_000 });
  // both, and storage scaled by /3600
  expect(byUser.get(U.both)).toEqual({ usageLimitMicros: 9_000_000, periodSpendMicros: 20_090 });
  // neither → absent from the map entirely
  expect(byUser.has(U.quiet)).toBe(false);
  // the NULL-user row is attributed to nobody
  expect([...byUser.keys()].sort()).toEqual([U.both, U.capped, U.spender].sort());
});

dbTest('storage is divided by 3600 — a forgotten divisor would read 324,000 not 90', async () => {
  const { byUser } = await getUserLimitsBulk(ORG);
  const both = byUser.get(U.both)!;
  expect(both.periodSpendMicros).toBe(20_090);
  // What the bug looks like: 3600 GiB-seconds × 90 µ$/GiB-hour un-divided.
  expect(3600 * 90).toBe(324_000);
  expect(both.periodSpendMicros).not.toBe(20_000 + 324_000);
});

dbTest('bulk numbers are identical to the per-user reader it replaces', async () => {
  const { byUser } = await getUserLimitsBulk(ORG);
  const since = monthStartMs();
  for (const userId of Object.values(U)) {
    const single = await getUserSpendMicros(ORG, userId, since);
    expect(byUser.get(userId)?.periodSpendMicros ?? 0, `spend for ${userId}`).toBe(single);
    const one = await getUserLimit(ORG, userId);
    expect(byUser.get(userId)?.usageLimitMicros ?? null, `cap for ${userId}`).toBe(one.usageLimitMicros);
  }
});

dbTest('it is exactly TWO queries, independent of how many users are involved', async () => {
  // Count db.execute calls by wrapping the method for the duration of the call.
  // No mock.module (that leaks across files in this suite) — a local wrap that is
  // always restored.
  const orig = (db as any).execute.bind(db);
  let calls = 0;
  (db as any).execute = (...args: any[]) => { calls++; return orig(...args); };
  try {
    await getUserLimitsBulk(ORG);
    expect(calls).toBe(2);

    // Add 20 more capped users; still two.
    for (let i = 0; i < 20; i++) await cap(`usr_bulk_fan_${i}`, 1_000_000);
    calls = 0;
    const { byUser } = await getUserLimitsBulk(ORG);
    expect(calls).toBe(2);
    expect(byUser.size).toBe(23);

    // listUserLimits is backed by the same reader — it used to issue one
    // month-long aggregate per capped user, concurrently.
    calls = 0;
    const listed = await listUserLimits(ORG);
    expect(calls).toBe(2);
    expect(listed.length).toBe(22);                       // capped users only
  } finally {
    (db as any).execute = orig;
    await pg!`DELETE FROM user_spend_limits WHERE org_id = ${ORG} AND user_id LIKE 'usr_bulk_fan_%'`;
  }
});

dbTest('listUserLimits reports capped users only, with their spend', async () => {
  const rows = await listUserLimits(ORG);
  const byId = new Map(rows.map((r) => [r.userId, r]));
  expect(byId.get(U.capped)).toEqual({ userId: U.capped, usageLimitMicros: 5_000_000, periodSpendMicros: 0 });
  expect(byId.get(U.both)).toEqual({ userId: U.both, usageLimitMicros: 9_000_000, periodSpendMicros: 20_090 });
  expect(byId.has(U.spender)).toBe(false);                // spend without a cap is not a "capped user"
});

dbTest('an org with no caps and no usage returns an empty map, not a throw', async () => {
  const other = await makeOrg(pg!);
  try {
    const { byUser } = await getUserLimitsBulk(other);
    expect(byUser.size).toBe(0);
    expect(await listUserLimits(other)).toEqual([]);
  } finally {
    await cleanupOrg(pg!, other);
  }
});

// Static fence, no DB needed: the bulk aggregate must keep using the SAME cost
// formula as billing.ts. If someone changes the storage scaling in one place, this
// catches the drift (the same guard style as billing.storage.test.ts).
test('the bulk aggregate mirrors billing.ts storage scaling verbatim', () => {
  const bulk = readFileSync(join(import.meta.dir, 'userSpendLimits.ts'), 'utf8');
  const billing = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');
  // Both price rows through the one shared usageMicros expression (its /3600
  // for storage is fenced in billing.storage.test.ts).
  const formula = /SUM\(\$\{usageMicros\(\)\}\)/;
  expect(formula.test(bulk), 'userSpendLimits bulk aggregate must price through usageMicros').toBe(true);
  expect(formula.test(billing), 'billing.ts must price through usageMicros too').toBe(true);
  expect(bulk.includes('GROUP BY user_id'), 'the spend read must be ONE grouped aggregate').toBe(true);
});
