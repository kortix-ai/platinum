// The volume meter settles in short transactions, and a volume delete never
// waits on it.
//
// Prod 2026-10-30: DELETE /v1/volumes/<id> returned 503 (SQLSTATE 57014) three
// times. The delete ends the volume's billing interval (volume_billing_record),
// and the meter held ~200 intervals FOR UPDATE for its whole 33-50 s
// settlement transaction. Now each batch of intervals is claimed SKIP LOCKED
// and committed on its own, and a close the meter holds the interval for is
// recorded beside it (migration 0163) and applied by the meter.
//
// Run:
//   DATABASE_URL=... bun test src/volumeMeterSplit.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __resetPolicyForTest } from './config';

const ACTOR = 'volumeMeterSplit.int';
let pg: ReturnType<typeof postgres> | null = null;
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_VOLUMES, K.VOLUME_PRICE, K.ENFORCE_ORG_ALLOWLIST] as const;
const GIB = 1024n ** 3n;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RATE = 1_000_000n; // $1 per GiB-hour
const DIVISOR = 3865470566400000n; // GiB x hour in byte-ms
const ORGS: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await setConfig(K.VOLUME_PRICE, Number(RATE), ACTOR);
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) await cleanup(org);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

async function cleanup(org: string): Promise<void> {
  await pg!`DELETE FROM volume_billing_interval_closes WHERE interval_id IN (SELECT id FROM volume_billing_intervals WHERE org_id = ${org})`;
  await pg!`DELETE FROM volume_billing_usage WHERE org_id = ${org}`;
  await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg!`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg!`DELETE FROM billing_usage_period_user WHERE org_id = ${org}`.catch(() => {});
  await pg!`DELETE FROM billing_usage_period_org WHERE org_id = ${org}`.catch(() => {});
  await cleanupOrg(pg!, org);
}

async function newOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  await makeCreditAccount(pg!, org, 1_000_000_000_000);
  ORGS.push(org);
  return org;
}

/** A v1 volume of `bytes`, its interval opened at `at` (the trigger's billing clock). */
async function volume(org: string, name: string, bytes: bigint, at: number | null, createdBy: string | null = null): Promise<string> {
  const id = `vol_ms_${RUN}_${name}`.slice(0, 40);
  await pg!.begin(async (t) => {
    if (at !== null) await t`SELECT set_config('platinum.billing_at', ${new Date(at).toISOString()}, true)`;
    await t`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, created_by)
            VALUES (${id}, ${org}, ${`ms-${name}-${RUN}`.slice(0, 60)}, 10, 'available', 'vol', 'vold', ${bytes.toString()}, ${createdBy})`;
  });
  return id;
}

async function atClock(at: number, fn: (t: any) => Promise<unknown>): Promise<void> {
  await pg!.begin(async (t) => {
    await t`SELECT set_config('platinum.billing_at', ${new Date(at).toISOString()}, true)`;
    await fn(t);
  });
}

/** Run passes at `now` until every interval of `org` is settled through it. */
async function settle(org: string, now: number): Promise<void> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  for (let i = 0; i < 80; i++) {
    const [r] = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals
                           WHERE org_id = ${org} AND settled_through < LEAST(COALESCE(ended_at, ${new Date(now).toISOString()}::timestamptz), ${new Date(now).toISOString()}::timestamptz)` as any[];
    if (r.n === 0) return;
    await sampleVolumeBilling({ now: new Date(now) });
  }
  throw new Error('intervals never settled');
}

/** byte-ms x rate per UTC day for billed spans: exactly what the receipts must hold. */
function oracle(spans: Array<{ res: string; bytes: bigint; from: number; to: number }>): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const s of spans) {
    for (let from = s.from; from < s.to;) {
      const stop = Math.min(s.to, (Math.floor(from / DAY) + 1) * DAY);
      const key = `${s.res}|${new Date(from).toISOString().slice(0, 10)}`;
      out.set(key, (out.get(key) ?? 0n) + s.bytes * BigInt(stop - from) * RATE);
      from = stop;
    }
  }
  return out;
}

async function receipts(org: string): Promise<Map<string, { num: bigint; amount: bigint; debited: bigint }>> {
  const rows = await pg!`SELECT resource_id, usage_day::text AS day, cost_numerator::text AS num, amount_micros::text AS amount, debited_micros::text AS debited
                           FROM volume_billing_usage WHERE org_id = ${org}` as any[];
  return new Map(rows.map((r) => [`${r.resource_id}|${r.day}`, { num: BigInt(r.num.split('.')[0]), amount: BigInt(r.amount), debited: BigInt(r.debited) }]));
}

async function epochAt(): Promise<number> {
  const [e] = await pg!`SELECT max(effective_at) AS at FROM volume_billing_config_epochs` as any[];
  return new Date(e.at).getTime();
}

// (b) The same fixture settles to the same receipts and the same money as the
// one-transaction meter did: several volumes, a month boundary, a delete and a
// resize. The receipts are checked against the exact byte-ms they bill.
dbTest('the split meter bills exactly the byte-time it always did, across a month boundary', async () => {
  const { shipPendingSettlements } = await import('./billingSettlementShip');
  const org = await newOrg();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const next = new Date(T0);
  const M = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
  const END = M + 2 * DAY + 5 * HOUR;
  const owner = `usr_ms_${RUN}`;
  const v0 = await volume(org, 'a', GIB, T0);
  const v1 = await volume(org, 'b', 3n * GIB, T0 + 2 * HOUR, owner);
  const v2 = await volume(org, 'c', 2n * GIB, T0);
  const v3 = await volume(org, 'd', GIB, T0);
  await atClock(M - 3 * HOUR, (t) => t`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${v2}`);
  await atClock(M + 7 * HOUR, (t) => t`UPDATE volumes SET unique_bytes = ${(5n * GIB).toString()} WHERE id = ${v3}`);

  await settle(org, M - HOUR);
  await settle(org, END);
  await shipPendingSettlements(500, { ignoreBackoff: true });

  const want = oracle([
    { res: v0, bytes: GIB, from: T0, to: END },
    { res: v1, bytes: 3n * GIB, from: T0 + 2 * HOUR, to: END },
    { res: v2, bytes: 2n * GIB, from: T0, to: M - 3 * HOUR },
    { res: v3, bytes: GIB, from: T0, to: M + 7 * HOUR },
    { res: v3, bytes: 5n * GIB, from: M + 7 * HOUR, to: END },
  ]);
  const got = await receipts(org);
  expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
  let total = 0n;
  const byMonth = new Map<string, bigint>();
  let ownerTotal = 0n;
  for (const [k, num] of want) {
    const r = got.get(k)!;
    expect(r.num).toBe(num);
    expect(r.amount).toBe(num / DIVISOR);
    expect(r.debited).toBe(r.amount);
    total += r.amount;
    const month = k.split('|')[1]!.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) ?? 0n) + r.amount);
    if (k.startsWith(v1)) ownerTotal += r.amount;
  }
  expect(byMonth.size).toBe(2);

  // The money: accruals per month and member, debits, and the ledger, all equal to the receipts.
  const outbox = await pg!`SELECT target, to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM') AS month, sum(micros)::text AS m,
                                  bool_and(shipped_at IS NOT NULL) AS shipped
                             FROM billing_settlement_outbox WHERE org_id = ${org} AND kind = 'volume'
                            GROUP BY 1, 2` as any[];
  for (const o of outbox) expect(o.shipped).toBe(true);
  for (const [month, m] of byMonth) {
    expect(BigInt(outbox.find((o) => o.target === 'org' && o.month === month).m)).toBe(m);
    expect(BigInt(outbox.find((o) => o.target === 'debit' && o.month === month).m)).toBe(m);
  }
  expect(outbox.filter((o) => o.target === 'user').reduce((a, o) => a + BigInt(o.m), 0n)).toBe(ownerTotal);
  const [ledger] = await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::text AS m FROM credit_ledger
                              WHERE org_id = ${org} AND metadata->>'meter' = 'volume_storage'` as any[];
  expect(BigInt(ledger.m)).toBe(total);
  // The deleted volume's interval is settled and gone; the rest are open and current.
  const left = await pg!`SELECT resource_id, ended_at, settled_through FROM volume_billing_intervals WHERE org_id = ${org}` as any[];
  expect(left.map((r) => r.resource_id).sort()).toEqual([v0, v1, v3].sort());
  for (const r of left) {
    expect(r.ended_at).toBeNull();
    expect(new Date(r.settled_through).getTime()).toBe(END);
  }
}, 120_000);

// A batch claims SKIP LOCKED: an interval another transaction holds is skipped
// rather than waited on, and the next pass settles it with no gap.
dbTest('an interval held during a pass is skipped, not waited on, and settles next pass', async () => {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const org = await newOrg();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const held = await volume(org, 'held', GIB, T0);
  const free = await volume(org, 'free', 2n * GIB, T0);
  const now = T0 + 3 * HOUR;
  const holder = await pg!.reserve();
  try {
    await holder`BEGIN`;
    await holder`SELECT 1 FROM volume_billing_intervals WHERE resource_id = ${held} FOR UPDATE`;
    const t0 = Date.now();
    await sampleVolumeBilling({ now: new Date(now) });
    expect(Date.now() - t0).toBeLessThan(10_000);
    const mid = await pg!`SELECT resource_id, settled_through FROM volume_billing_intervals WHERE org_id = ${org}` as any[];
    expect(new Date(mid.find((r) => r.resource_id === held).settled_through).getTime()).toBe(T0);
    expect(new Date(mid.find((r) => r.resource_id === free).settled_through).getTime()).toBe(now);
  } finally {
    await holder`ROLLBACK`; holder.release();
  }
  await settle(org, now);
  const got = await receipts(org);
  const want = oracle([{ res: held, bytes: GIB, from: T0, to: now }, { res: free, bytes: 2n * GIB, from: T0, to: now }]);
  for (const [k, num] of want) expect(got.get(k)!.num).toBe(num);
}, 60_000);

/** Stall a pass inside its batch, holding `vol`'s interval: an uncommitted
 *  receipt for the same day makes its receipt upsert wait, as a slow pass sits
 *  in prod. Returns the pass and the release. */
async function stalledPass(org: string, vol: string): Promise<{ pass: Promise<unknown>; release: () => Promise<void> }> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const [open] = await pg!`SELECT settled_through FROM volume_billing_intervals WHERE resource_id = ${vol} AND ended_at IS NULL` as any[];
  let blocker: any = await pg!.reserve();
  await blocker`BEGIN`;
  await blocker`INSERT INTO volume_billing_usage (org_id, resource_kind, resource_id, usage_day, started_at, settled_through)
                VALUES (${org}, 'volume', ${vol}, ${new Date(open.settled_through).toISOString().slice(0, 10)}, now(), now())`;
  const release = async () => {
    if (!blocker) return;
    const b = blocker; blocker = null;
    await b`ROLLBACK`; b.release();
  };
  const pass = sampleVolumeBilling();
  pass.catch(() => {});
  const deadline = Date.now() + 20_000;
  for (;;) {
    const [w] = await pg!`SELECT count(*)::int AS n FROM pg_stat_activity
                           WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO volume_billing_usage%'` as any[];
    if (w.n > 0) break;
    if (Date.now() > deadline) { await release(); throw new Error('the settlement pass never reached the receipt'); }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { pass, release };
}

async function startOf(vol: string): Promise<number> {
  const [r] = await pg!`SELECT started_at FROM volume_billing_intervals WHERE resource_id = ${vol} ORDER BY id LIMIT 1` as any[];
  return new Date(r.started_at).getTime();
}

async function billedNumerator(vol: string): Promise<bigint> {
  const rows = await pg!`SELECT cost_numerator::text AS n FROM volume_billing_usage WHERE resource_id = ${vol}` as any[];
  return rows.reduce((a, r) => a + BigInt(r.n.split('.')[0]), 0n);
}

/** Real-clock passes until the volume's interval is settled and gone. */
async function settleAway(vol: string): Promise<void> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  for (let i = 0; i < 10; i++) {
    const [r] = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
    if (r.n === 0) return;
    await sampleVolumeBilling();
  }
  throw new Error('the deleted volume\'s interval never settled');
}

// (a) The prod failure: a delete issued while a pass holds the interval.
dbTest('a delete while a pass holds the interval returns at once and bills exactly through the delete', async () => {
  const org = await newOrg();
  const vol = await volume(org, 'del', GIB, null);
  const S = await startOf(vol);
  const { pass, release } = await stalledPass(org, vol);
  let closedAt = 0;
  try {
    const t0 = Date.now();
    await pg!.begin(async (t) => {
      await t`SET LOCAL statement_timeout = '5s'`;
      await t`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${vol}`;
    });
    expect(Date.now() - t0).toBeLessThan(2_000);
    const [c] = await pg!`SELECT c.ended_at FROM volume_billing_interval_closes c
                            JOIN volume_billing_intervals i ON i.id = c.interval_id WHERE i.resource_id = ${vol}` as any[];
    closedAt = new Date(c.ended_at).getTime();
    expect(closedAt).toBeGreaterThan(S);
  } finally {
    await release();
    await pass.catch(() => {});
  }
  // The held pass settled short of the delete; the next ends the interval there.
  const [mid] = await pg!`SELECT settled_through, ended_at FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
  expect(new Date(mid.settled_through).getTime()).toBeLessThanOrEqual(closedAt);
  await settleAway(vol);
  expect(await billedNumerator(vol)).toBe(GIB * BigInt(closedAt - S) * RATE);
  const [m] = await pg!`SELECT count(*)::int AS n FROM volume_billing_interval_closes c
                         WHERE NOT EXISTS (SELECT 1 FROM volume_billing_intervals i WHERE i.id = c.interval_id)` as any[];
  expect(m.n).toBe(0);
}, 60_000);

// A close still in flight (its transaction not yet committed) is invisible to
// the meter; the meter must leave that interval alone rather than settle past
// the delete.
dbTest('a pass never settles past a delete whose close has not committed yet', async () => {
  const org = await newOrg();
  const vol = await volume(org, 'inflight', GIB, null);
  const S = await startOf(vol);
  const { pass, release } = await stalledPass(org, vol);
  const deleter = await pg!.reserve();
  let open = true;
  try {
    await deleter`BEGIN`;
    await deleter`SET LOCAL statement_timeout = '5s'`;
    await deleter`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${vol}`;
    await release();
    await pass;
    const [a] = await pg!`SELECT settled_through FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
    await new Promise((r) => setTimeout(r, 50));
    const { sampleVolumeBilling } = await import('./volumeMetering');
    await sampleVolumeBilling();
    const [b] = await pg!`SELECT settled_through FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
    expect(new Date(b.settled_through).getTime()).toBe(new Date(a.settled_through).getTime());
    await deleter`COMMIT`; open = false;
  } finally {
    if (open) await deleter`ROLLBACK`;
    deleter.release();
    await release();
  }
  const [c] = await pg!`SELECT c.ended_at FROM volume_billing_interval_closes c
                          JOIN volume_billing_intervals i ON i.id = c.interval_id WHERE i.resource_id = ${vol}` as any[];
  const closedAt = new Date(c.ended_at).getTime();
  await settleAway(vol);
  expect(await billedNumerator(vol)).toBe(GIB * BigInt(closedAt - S) * RATE);
}, 60_000);

// (c) A failure between batches: the committed batches stand, the failed one
// leaves nothing, and the rerun bills the rest once, with no gap.
dbTest('a pass that dies mid-way reruns idempotently: no double bill, no gap', async () => {
  const org = await newOrg();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const vols: string[] = [];
  for (let i = 0; i < 25; i++) vols.push(await volume(org, `c${String(i).padStart(2, '0')}`, GIB, T0));
  const poison = vols[15]!;
  const fn = `pt_ms_poison_${process.pid}`;
  const now = T0 + 3 * HOUR;
  const { sampleVolumeBilling } = await import('./volumeMetering');
  await pg!.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.resource_id = '${poison}' THEN RAISE EXCEPTION 'injected crash'; END IF; RETURN NEW; END $$`);
  await pg!.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON volume_billing_usage FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    await expect(sampleVolumeBilling({ now: new Date(now) })).rejects.toThrow(/injected crash/);
  } finally {
    await pg!.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON volume_billing_usage`);
    await pg!.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  // Every interval is either wholly settled with its receipt, or untouched.
  const ivs = await pg!`SELECT resource_id, settled_through FROM volume_billing_intervals WHERE org_id = ${org}` as any[];
  const got = await receipts(org);
  let settledCount = 0;
  for (const r of ivs) {
    const through = new Date(r.settled_through).getTime();
    const has = [...got.keys()].some((k) => k.startsWith(`${r.resource_id}|`));
    if (through === now) { settledCount++; expect(has).toBe(true); } else { expect(through).toBe(T0); expect(has).toBe(false); }
  }
  expect(settledCount).toBeGreaterThan(0);
  expect(settledCount).toBeLessThan(25);
  const committed = await pg!`SELECT key, micros::text AS m FROM billing_settlement_outbox WHERE org_id = ${org} AND kind = 'volume'` as any[];
  // The committed batches' debits shipped even though the pass failed.
  const [ledger1] = await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::text AS m FROM credit_ledger
                               WHERE org_id = ${org} AND metadata->>'meter' = 'volume_storage'` as any[];
  expect(BigInt(ledger1.m)).toBe(committed.filter((c) => !c.key.includes('#')).reduce((a, c) => a + BigInt(c.m), 0n));

  await settle(org, now);
  const rows1 = await pg!`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE org_id = ${org}` as any[];
  await sampleVolumeBilling({ now: new Date(now) }); // a replay of the same pass settles nothing more
  const rows2 = await pg!`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE org_id = ${org}` as any[];
  expect(rows2[0].n).toBe(rows1[0].n);

  const want = oracle(vols.map((v) => ({ res: v, bytes: GIB, from: T0, to: now })));
  const final = await receipts(org);
  let total = 0n;
  for (const [k, num] of want) { expect(final.get(k)!.num).toBe(num); total += final.get(k)!.amount; }
  expect(final.size).toBe(want.size);
  const { shipPendingSettlements } = await import('./billingSettlementShip');
  await shipPendingSettlements(500, { ignoreBackoff: true });
  const [ledger] = await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::text AS m FROM credit_ledger
                              WHERE org_id = ${org} AND metadata->>'meter' = 'volume_storage'` as any[];
  expect(BigInt(ledger.m)).toBe(total);
}, 120_000);

// (d) Shipping order: accrual before debit within a settlement, and once a row
// fails to ship, every later row of the pass waits in the outbox with it.
dbTest('the outbox ships in order and stops at the first failure, across batches', async () => {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const { shipPendingSettlements } = await import('./billingSettlementShip');
  const org = await newOrg();
  // Always cross a month: this assertion failed only near month-end in CI,
  // when one batch contained several period settlements with the same created_at.
  const epoch = new Date(await epochAt());
  const T0 = Date.UTC(epoch.getUTCFullYear(), epoch.getUTCMonth() + 1, 1) - HOUR;
  for (let i = 0; i < 12; i++) await volume(org, `o${String(i).padStart(2, '0')}`, GIB, T0);
  let unlock = () => {};
  let locked = () => {};
  const ready = new Promise<void>((r) => { locked = r; });
  const hold = new Promise<void>((r) => { unlock = r; });
  const holder = pg!.begin(async (t) => {
    await t`SELECT 1 FROM credit_accounts WHERE org_id = ${org} FOR UPDATE`;
    locked();
    await hold;
  });
  try {
    await ready;
    await sampleVolumeBilling({ now: new Date(T0 + 2 * HOUR) });
  } finally {
    unlock();
    await holder;
  }
  // A batch can span periods. All its rows share created_at; sort the periods
  // as the writer does, then accrual before debit WITHIN that settlement.
  const rows = await pg!`SELECT key, target, shipped_at, attempts, created_at FROM billing_settlement_outbox
                          WHERE org_id = ${org} AND kind = 'volume'
                          ORDER BY created_at, period_start, (target = 'debit'), key` as any[];
  const settlement = (key: string) => key.replace(/#org$/, '');
  const batches = [...new Set(rows.map((r) => r.key.split(':')[1]))];
  expect(batches.length).toBeGreaterThanOrEqual(2);
  const firstKey = settlement(rows[0].key);
  const first = rows.filter((r) => settlement(r.key) === firstKey);
  expect(first.find((r) => r.target === 'org').shipped_at).not.toBeNull();
  const debit = first.find((r) => r.target === 'debit');
  expect(debit.shipped_at).toBeNull();
  expect(debit.attempts).toBeGreaterThan(0);
  for (const r of rows.filter((r) => settlement(r.key) !== firstKey)) {
    expect(r.shipped_at).toBeNull();
    expect(r.attempts).toBe(0);
  }
  await shipPendingSettlements(500, { ignoreBackoff: true });
  const [left] = await pg!`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE org_id = ${org} AND shipped_at IS NULL` as any[];
  expect(left.n).toBe(0);
  const [debited] = await pg!`SELECT COALESCE(SUM(debited_micros), 0)::text AS m FROM volume_billing_usage WHERE org_id = ${org}` as any[];
  const [ledger] = await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::text AS m FROM credit_ledger
                              WHERE org_id = ${org} AND metadata->>'meter' = 'volume_storage'` as any[];
  expect(ledger.m).toBe(debited.m);
}, 60_000);
