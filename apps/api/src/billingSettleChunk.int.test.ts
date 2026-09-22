// THE SETTLEMENT TRANSACTION MUST NOT PIN ONE ORG'S WALLET FOR THE WHOLE BATCH.
//
// The sampler debits every org in a batch sequentially inside one transaction,
// so the FIRST org's credit_accounts row is locked until COMMIT: measured 679 ms
// at 500 orgs and 942 ms at 1,000. Live request settlement runs with
// lock_timeout = '500ms' (requestMeter.ts:85), so past that it dies 55P03 and
// rolls its claim back — and its backlog lives in process memory, so a process
// evicted for a whole cycle and then terminated loses exactly that backlog. At
// production's 13.75 ms round trip the crossover falls to ~18 orgs, because each
// debit is three statements and every one pays the RTT.
//
// Two things are checked here, and the second is the one a test can assert
// deterministically without measuring wall-clock:
//
//   1. The chunker is bounded by ORGS and never splits one, which is what keeps
//      "a sandbox's rows and the debit that pays for them commit together" true.
//   2. A contended row now costs its own chunk, not the batch. Before, one org
//      whose wallet row was held by anyone else took every other org's metering
//      down with it — and with no lock_timeout at all, took it down for as long
//      as the other writer held on.
import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { url } from './db/client';
import { sampleUptime } from './billing';
import { shipSettlement } from './billingSettlementShip';

/** One claim tuple, as the settlement builds them. */
type SettlementClaim = {
  id: string; observed: string; storageObserved: string; next: string; nextStorage: string;
  orgId: string; openVer: number; needsResumeFence: boolean;
};
// Resolved dynamically, falling back to the behaviour it replaces (one chunk for
// the whole batch), so this file still LOADS against a build that predates it: a
// regression test must fail on the old BEHAVIOUR, not on a missing export.
const billingMod: any = await import('./billing');
const settlementChunks: (c: readonly SettlementClaim[], n: number) => SettlementClaim[][] =
  billingMod.settlementChunks ?? ((c: readonly SettlementClaim[]) => (c.length ? [c as SettlementClaim[]] : []));
import { K, loadConfig, setConfig } from './config';
import type { GateFlags } from './billingGate';

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const ORGS: string[] = [];
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

const ORGS_PER_TX = 'billing.settle_orgs_per_tx';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.BILL_STORAGE, ORGS_PER_TX,
                  'billing.settle_lock_timeout_ms'] as const;

const claim = (id: string, orgId: string): SettlementClaim => ({
  id, orgId, observed: '', storageObserved: '', next: '', nextStorage: '',
  openVer: 0, needsResumeFence: false,
});

async function setNum(key: string, v: number): Promise<void> {
  try { await setConfig(key as any, v, 'billingSettleChunk.int'); }
  catch { /* key absent on the baseline build */ }
  await loadConfig();
}

async function seed(orgId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - interval '120 seconds',
                   storage_billed_through = now() - interval '120 seconds'
             WHERE sandbox_id = ${id}`;
  return id;
}

/**
 * Orgs whose MONEY moved.
 *
 * Not billing_events any more. The settlement outbox split metering from the
 * ledger: the regional transaction records usage whatever happens, and the
 * debit crosses into the global database when the shipper can take the wallet.
 * A billing_events row therefore no longer means "this org was charged", which
 * is precisely what this suite is about; a stamped debit row does.
 */
async function settledOrgs(): Promise<Set<string>> {
  const r = await pg!`SELECT DISTINCT org_id FROM billing_settlement_outbox
                       WHERE target = 'debit' AND shipped_at IS NOT NULL AND org_id = ANY(${ORGS})`;
  return new Set(r.map((x: any) => x.org_id as string));
}

/** Orgs whose usage was metered, settled or not — the regional half. */
async function meteredOrgs(): Promise<Set<string>> {
  const r = await pg!`SELECT DISTINCT org_id FROM billing_events
                       WHERE event_type = 'sandbox.uptime' AND org_id = ANY(${ORGS})`;
  return new Set(r.map((x: any) => x.org_id as string));
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  // The sampler's rotation cursor is regional state, not shared config.
  await pg`DELETE FROM region_state WHERE key = 'billing.sample_cursor'`;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingSettleChunk.int');
  await setConfig(K.CPU_PRICE, 9, 'billingSettleChunk.int');
  await setConfig(K.RAM_PRICE, 3, 'billingSettleChunk.int');
  await setConfig(K.BILL_STORAGE, false, 'billingSettleChunk.int');
  await pg`DELETE FROM app_config WHERE key = ${K.BILLING_RESUME_AT}`;
  await loadConfig();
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
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// ── 1. the chunker ────────────────────────────────────────────────────────

dbTest('chunks are bounded by ORGS and never split one', async () => {
  const claims = [
    claim('s1', 'a'), claim('s2', 'b'), claim('s3', 'a'),
    claim('s4', 'c'), claim('s5', 'd'), claim('s6', 'c'),
    claim('s7', 'e'),
  ];
  const chunks = settlementChunks(claims, 2);
  // Two orgs per chunk, and every claim for an org in the SAME chunk — that is
  // what keeps a sandbox's rows and the debit that pays for them atomic.
  expect(chunks.map((c) => new Set(c.map((x) => x.orgId)).size)).toEqual([2, 2, 1]);
  for (const c of chunks) {
    for (const org of new Set(c.map((x) => x.orgId))) {
      expect(claims.filter((x) => x.orgId === org).length).toBe(c.filter((x) => x.orgId === org).length);
    }
  }
  // Nothing lost, nothing duplicated, scan order preserved within a chunk.
  expect(chunks.flat().map((x) => x.id).sort()).toEqual(claims.map((x) => x.id).sort());

  // 0 means "do not chunk" — one transaction for the batch, byte-identical to
  // the behaviour before the knob existed.
  expect(settlementChunks(claims, 0)).toHaveLength(1);
  expect(settlementChunks([], 2)).toHaveLength(0);
});

// ── 2. a contended wallet costs its chunk, not the batch ──────────────────

dbTest('one org holding its own wallet row does not defer every other org', async () => {
  // THIS SCENARIO ONLY EXISTS WHERE MONEY MOVES. The suite's default write mode
  // is 'events' — metering rows and no ledger — and metering is regional, so
  // nothing there ever waits on a wallet. The contention this test is about
  // lives in the settlement, so the settlement has to be on.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'billingSettleChunk.int');
  try {
    for (let i = 0; i < 6; i++) {
      const o = await makeOrg(pg!);
      ORGS.push(o);
      await makeCreditAccount(pg!, o, 50_000_000);
      await seed(o);
    }
    // ONE ORG PER TRANSACTION. The sampler is fleet-wide, so anything else this
    // database happens to hold is settled by the same cycle and would interleave
    // with these six in id order. At a chunk size of one, which org shares a
    // transaction with which stops mattering: only the settlement holding the
    // contended row can defer. Multi-org chunking is covered exactly, as a pure
    // function, by the case above.
    await setNum(ORGS_PER_TX, 1);
    await setNum('billing.settle_lock_timeout_ms', 300);

    // Hold one org's wallet row from another session — exactly what a concurrent
    // refund, admin adjustment or request settlement does.
    const other = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    const held = ORGS[2];
    let release: (() => void) | null = null;
    const holding = new Promise<void>((resolve) => { release = resolve; });
    const holder = other.begin(async (tx) => {
      await tx`SELECT balance_micros FROM credit_accounts WHERE org_id = ${held} FOR UPDATE`;
      await holding;
    });
    // Give the holder time to take the lock before the sampler starts.
    await Bun.sleep(250);

    const flags: GateFlags = { enforced: true, allowlist: ORGS };
    await sampleUptime(flags);

    const settled = await settledOrgs();
    // The settlement that needed the held row deferred; every other one paid.
    // Before chunking there was ONE transaction, so this single held row took
    // all six orgs down with it. The bound now lives in the shipper
    // (billingSettlementShip.ts), which is where the wallet lock is taken —
    // without it the shipper waits forever and the whole cycle stops.
    expect(settled.has(ORGS[0])).toBe(true);
    expect(settled.has(ORGS[1])).toBe(true);
    expect(settled.has(ORGS[4])).toBe(true);
    expect(settled.has(ORGS[5])).toBe(true);
    expect(settled.has(held)).toBe(false);
    // And its metering is NOT deferred with it: the regional half commits for
    // every org, and only the debit waits.
    expect((await meteredOrgs()).has(held)).toBe(true);

    release!();
    await holder;
    await other.end();

    // The deferral is exactly that: once the row is free, the settlement the
    // outbox kept is applied in full. Shipped by key rather than by waiting for
    // the loop: a row that has failed once is held back five seconds by the
    // shipper's backoff, and this asserts the outcome, not the clock.
    const [pending] = await pg!`SELECT key FROM billing_settlement_outbox
                                 WHERE target = 'debit' AND org_id = ${held} AND shipped_at IS NULL
                                 ORDER BY created_at DESC LIMIT 1` as any;
    expect(pending?.key).toBeTruthy();
    const out = await shipSettlement(pending.key as string);
    expect(out.status).toBe('shipped');
    expect((await settledOrgs()).has(held)).toBe(true);
  } finally {
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingSettleChunk.int');
  }
});

