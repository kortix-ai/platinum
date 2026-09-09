// Real-Postgres proof for the two ways a flush can lose or invent money after
// the sandbox it is about has stopped existing.
//
//   1. A GHOST DEBIT. sandbox_billing_watermark has no foreign key to
//      `sandboxes` — deliberately, because usage is a financial record and must
//      outlive the row it describes (db/schema.ts). So the two hard-delete paths
//      (purgeSoftDeletedSandboxes at 30 days, the failed-start TTL purge) remove
//      the sandbox and leave the watermark behind, open and still claimable. A
//      live rig had four of them. finalizeInterval read ONLY that watermark and
//      took the shape and attribution from its CALLER's spec, so any stale id —
//      a retry, a queued job, a replayed host command, a sweep over this very
//      table — settled an interval and DEBITED an org for a sandbox that was
//      gone. Nothing anywhere refused it.
//
//   2. A DEFERRAL NOBODY SAW. finalizeInterval returns `deferred` when the
//      ledger dedup guard is not enforcing: it writes nothing, moves no
//      watermark, and the interval is still owed. Only settleTransition looked.
//      Every other call site — the stop flush, the delete flush, the resize
//      flush, the migrate claim flush, the reconciler close-out — logged solely
//      on `billed`, so "not settled because the money path has no replay
//      protection" and "there was nothing to bill" were indistinguishable from
//      the outside. They now all go through noteDeferredSettlement, which counts
//      into the same /metrics series settleTransition always did.
//
// Conventions follow billingSettlement.int.test.ts: own id prefix, own org,
// enforcement dependency-injected through GateFlags so the REAL gate runs
// without touching the process-global config, and every assertion and cleanup
// scoped to rows this file made. The guard state is INJECTED
// (setLedgerGuardProbeSource), never produced by dropping the real index: that
// index is what every other suite depends on for replay protection.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { finalizeInterval } from './billingFinalize';
import { setLedgerGuardProbeSource, ledgerDedupReady } from './billingGuard';
import { closeDeletedWatermarks, closeOrphanWatermarks, transitionSettlementLosses } from './reconciler';
import type { GateFlags } from './billingGate';
import { loadConfig, K, billingSinks } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];

const START_BALANCE = 50_000_000;   // $50 in µ$

// Enforcement ON, scoped by allowlist to this file's org — a debit is genuinely
// possible in every test below, which is what makes "nothing moved" mean
// something, and nothing else in this database can be charged by it.
const ON = (org: string): GateFlags => ({ enforced: true, allowlist: [org] });

/**
 * A catalogue reporting NO indexes: the money path with no replay protection,
 * i.e. a `db:migrate`-only database. The REAL probe runs against it, so this
 * exercises probeLedgerGuards rather than a hand-written verdict.
 */
const NO_INDEXES = { execute: async () => [] as any[] };

/** Run `fn` with console.error captured, so a refusal can be asserted on. */
async function withErrorLog<T>(fn: () => Promise<T>): Promise<{ out: T; log: string }> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.map((x) => String(x)).join(' ')); };
  try {
    const out = await fn();
    return { out, log: lines.join('\n') };
  } finally { console.error = orig; }
}

/** A running sandbox whose billing anchor is `secsAgo` in the past. */
async function seed(secsAgo: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${secsAgo} || ' seconds')::interval,
                   storage_billed_through = now() - (${secsAgo} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  // started_at old enough that no compute clamp truncates the interval.
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  return id;
}

/** Exactly what purgeSoftDeletedSandboxes does at 30 days: the row, and only the row. */
const hardPurge = async (id: string) => { await pg!`DELETE FROM sandboxes WHERE id = ${id}`; };

const spec = (id: string) => ({ sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 512, diskGb: 2 });

const balance = async (): Promise<number> => {
  const r = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${ORG}`;
  return r.length ? Number(r[0].balance_micros) : 0;
};

const usageRows = async (): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  return Number(r[0].n);
};

const eventCount = async (id: string): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE sandbox_id = ${id}`;
  return Number(r[0].n);
};

const watermark = async (id: string) => {
  const r = await pg!`SELECT billed_through::text AS billed, storage_billed_through::text AS storage,
                             finalized_at
                        FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return r[0] ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, START_BALANCE);
  TPL = await makeTemplate(pg);
});

afterEach(() => {
  // NEVER leak a broken guard into another suite: every money write in this
  // process would refuse for the rest of the run.
  setLedgerGuardProbeSource(null);
});

afterAll(async () => {
  if (!pg) return;
  setLedgerGuardProbeSource(null);
  for (const id of SBX) {
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    // Written by the hard-delete ledger trigger for the rows this file purged.
    await pg`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

// ── 1. a flush must never debit a sandbox that no longer exists ───────────

dbTest('a flush against a hard-purged sandbox settles nothing and charges nothing', async () => {
  // The control and the subject are IDENTICAL fixtures — same org, same shape,
  // same 120s of unbilled interval, same call. The only difference is that one
  // sandbox row still exists. Without the control this test could pass on a
  // fixture that had nothing to bill in the first place.
  const control = await seed(120);
  const ghost = await seed(120);
  const before = await balance();
  const wmBefore = await watermark(ghost);

  const live = await finalizeInterval({
    spec: spec(control), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  });
  expect(live.billed).toBe(true);
  expect(live.debitedMicros).toBeGreaterThan(0);          // a debit really is possible here
  const afterControl = await balance();
  expect(afterControl).toBe(before - live.debitedMicros);

  // 30 days later the reconciler hard-deletes the sandbox row. The watermark is
  // NOT deleted with it — usage outlives its sandbox by design — so it is still
  // open, still anchored 120s in the past, and still claimable.
  await hardPurge(ghost);

  const { out: res, log } = await withErrorLog(() => finalizeInterval({
    spec: spec(ghost), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  }));

  // Refused, in the NONE shape — not thrown. A caller must not start failing
  // because a sandbox legitimately disappeared.
  expect(res.billed).toBe(false);
  expect(res.deferred).toBe(false);
  expect(res.micros).toBe(0);
  expect(res.debitedMicros).toBe(0);
  expect(res.idempotencyKey).toBeNull();
  expect(log).toContain('refusing to settle');
  expect(log).toContain('the sandboxes row is GONE');

  // Nothing metered, nothing charged, nothing moved. Each of these is the
  // ghost debit in a different table.
  expect(await eventCount(ghost)).toBe(0);
  expect(await usageRows()).toBe(1);                     // the control's, and only it
  expect(await balance()).toBe(afterControl);
  const wmAfter = await watermark(ghost);
  expect(wmAfter.billed).toBe(wmBefore.billed);
  expect(wmAfter.storage).toBe(wmBefore.storage);
  expect(wmAfter.finalized_at).toBeNull();
});

// ── 2. the orphan watermarks that already exist get closed out ────────────

dbTest('the orphan close-out stamps a purged sandbox finalized and leaves a live one alone', async () => {
  const ghost = await seed(90);
  const live = await seed(90);
  // This is global configuration. Restore the exact prior override, including
  // its author and timestamp, rather than resetting to a default another suite
  // or a local control plane may not have chosen.
  const prior = await pg!`SELECT value, updated_by, updated_at FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}`;
  try {
    await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
              VALUES (${K.BILLING_WRITE_MODE}, '"dual"'::jsonb, 'billingGhostDebit.int', now())
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
    await loadConfig();
    expect(billingSinks().accumulators).toBe(true);
    // The close-out also owns open accumulator segments. Seed the retained
    // compact record directly: an orphan cannot create one after its row is gone.
    await pg!`INSERT INTO billing_usage_segments
    (id, sandbox_id, org_id, started_at, period_start, settled_through, bill_state,
     cpu, ram_mb, disk_gb, cpu_price_micros, ram_price_micros, storage_price_micros,
     cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs, settle_count, segment_version)
    VALUES (${'seg_' + ghost}, ${ghost}, ${ORG}, now() - interval '90 seconds',
            date_trunc('hour', now()), now(), 'compute', 1, 512, 2, 120, 60, 10,
            90, 45, 0, 13500, 90, 1, 1)`;
    const openSegment = await pg!`SELECT id FROM billing_usage_segments
                                  WHERE sandbox_id = ${ghost} AND ended_at IS NULL`;
    expect(openSegment.length).toBe(1);
    await hardPurge(ghost);
    const before = await balance();

  // Scoped to this file's ids: the sweep is fleet-wide in production (that is
  // the point of it) and must not stamp rows this suite does not own.
    const closed = await closeOrphanWatermarks([ghost, live]);
    expect(closed).toBe(1);

  // CLOSED, not deleted: the row still carries its lifetime totals and its org
  // attribution, which is the whole reason it has no foreign key. finalized_at
  // is the schema's own word for "no further interval is ever billed here".
    const g = await watermark(ghost);
    expect(g).not.toBeNull();
    expect(g.finalized_at).not.toBeNull();
    const closedSegment = await pg!`SELECT ended_at, settled_through, close_reason
                                    FROM billing_usage_segments WHERE id = ${openSegment[0].id}`;
    expect(new Date(closedSegment[0].ended_at).getTime()).toBe(new Date(closedSegment[0].settled_through).getTime());
    expect(closedSegment[0].close_reason).toBe('delete');
  // And closing it is not a settlement: it writes no legacy rows.
    expect(await eventCount(ghost)).toBe(0);
    expect(await balance()).toBe(before);

  // The live sandbox's watermark is untouched — a sweep that closed those would
  // silently stop billing the running fleet.
    expect((await watermark(live)).finalized_at).toBeNull();

  // And the closed orphan is no longer claimable even by a caller that tries.
    const late = await finalizeInterval({
      spec: spec(ghost), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
    });
    expect(late.billed).toBe(false);
    expect(await balance()).toBe(before);
  } finally {
    if (prior.length === 0) {
      await pg!`DELETE FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}`;
    } else {
      await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
                VALUES (${K.BILLING_WRITE_MODE}, ${prior[0].value}, ${prior[0].updated_by}, ${prior[0].updated_at})
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
    }
    await loadConfig();
  }
});

dbTest('a watermark lock plus unlocked existence read permits a concurrent purge to linearize after settlement', async () => {
  const id = await seed(90);
  const a = intPg(1);
  const b = intPg(1);
  let checked!: () => void;
  let continueSettlement!: () => void;
  let settleError: unknown = null;
  const checkedP = new Promise<void>((resolve) => { checked = resolve; });
  const continueP = new Promise<void>((resolve) => { continueSettlement = resolve; });
  let settle: Promise<void> | null = null;
  try {
    settle = a.begin(async (tx) => {
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ${id} FOR UPDATE`;
      const alive = await tx`SELECT 1 FROM sandboxes WHERE id = ${id}`;
      expect(alive.length).toBe(1);
      checked();
      await continueP;
      // The real path claims this watermark before it writes usage and a debit.
      // This update proves the concurrent DELETE did not invalidate that claim.
      const claimed = await tx`UPDATE sandbox_billing_watermark SET updated_at = now() WHERE sandbox_id = ${id}`;
      expect(claimed.count).toBe(1);
    });
    void settle.catch((error) => { settleError = error; checked(); });
    await checkedP;
    if (settleError) throw settleError;
    // If the existence SELECT protected the row, this would hit the bounded
    // lock timeout. It commits instead. This proves only the database lock
    // interleaving; finalizeInterval's amount and debit behavior are covered by
    // the separate hard-purge test above.
    await b`SET lock_timeout = '250ms'`;
    await b`DELETE FROM sandboxes WHERE id = ${id}`;
    continueSettlement();
    await settle;
  } finally {
    continueSettlement?.();
    await settle?.catch(() => {});
    await a.end();
    await b.end();
  }
});

// ── 3. a deferral is counted at a call site that is not settleTransition ───

dbTest('a deferred close-out flush is counted as a settlement loss, not passed over silently', async () => {
  // The reconciler's close-out (§3.53) is one of the five call sites that read
  // only `billed`. A soft-deleted sandbox with a residual is exactly what it
  // exists to bill.
  const id = await seed(120);
  await pg!`UPDATE sandboxes SET state = 'stopping', deleted_at = now() - interval '5 seconds'
             WHERE id = ${id}`;
  const before = await balance();

  // Preconditions, stated rather than assumed: this database really does have
  // the dedup index, so the deferral below is caused by the injected state and
  // by nothing else.
  expect(await ledgerDedupReady()).toBe(true);
  setLedgerGuardProbeSource(NO_INDEXES);
  expect(await ledgerDedupReady()).toBe(false);

  const lostBefore = transitionSettlementLosses().deferred;
  const { log } = await withErrorLog(() => closeDeletedWatermarks(ON(ORG)));

  // The counter behind platinum_billing_transition_settlement_losses{kind=
  // "deferred"} moved for a site that used to say nothing at all.
  expect(transitionSettlementLosses().deferred).toBe(lostBefore + 1);
  expect(log).toContain('close-out flush DEFERRED');
  expect(log).toContain(id);

  // …and it really was a deferral: nothing metered, nothing charged, the
  // watermark neither advanced nor stamped, so the interval is still owed.
  expect(await eventCount(id)).toBe(0);
  expect(await balance()).toBe(before);
  expect((await watermark(id)).finalized_at).toBeNull();
});
