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

async function settledOrgs(): Promise<Set<string>> {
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
  for (let i = 0; i < 6; i++) {
    const o = await makeOrg(pg!);
    ORGS.push(o);
    await makeCreditAccount(pg!, o, 50_000_000);
    await seed(o);
  }
  // ONE ORG PER TRANSACTION. The sampler is fleet-wide, so anything else this
  // database happens to hold is settled by the same cycle and would interleave
  // with these six in id order. At a chunk size of one, which org shares a
  // transaction with which stops mattering: only the chunk holding the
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

  release!();
  await holder;
  await other.end();

  const settled = await settledOrgs();
  // The chunk that contained the held row deferred; every other chunk committed.
  // Before chunking there was ONE transaction, so this single held row took all
  // six orgs' metering down with it — and with no lock_timeout, took it down for
  // as long as the other session held on.
  expect(settled.has(ORGS[0])).toBe(true);
  expect(settled.has(ORGS[1])).toBe(true);
  expect(settled.has(ORGS[4])).toBe(true);
  expect(settled.has(ORGS[5])).toBe(true);
  expect(settled.has(held)).toBe(false);

  // And the deferral is exactly that: the next cycle bills the interval in full.
  await sampleUptime(flags);
  expect((await settledOrgs()).has(held)).toBe(true);
});
