// The database fence, against a real Postgres.
//
// THE HOLE IT CLOSES. A control plane built between 2026-08-11 and 2026-09-08
// understands `billing.write_mode='accumulators'` and has no segment writer, so
// it never stamps `seg_writer_at`. In that mode it advances `billed_through` and
// DEBITS THE WALLET while recording the interval nowhere any reader can see: no
// raw row (the mode says not to write one) and no segment (it cannot). Every
// detector that existed is blind to it by construction — `uncoveredMeteredRows`
// looks for raw rows with no covering segment, and in this mode there are none.
//
// It is not bounded by one flush either. leader.ts's lease claim carries no
// version predicate, so such a build can win the sampler lease after the current
// leader dies and become the writer for the WHOLE FLEET, with 100% of usage
// unrecorded and undetected for as long as that process lives.
//
// AND NOTHING IN THE APPLICATION CAN STOP IT. A heartbeat registry cannot: an
// old build never registers, and the absence of a heartbeat is not evidence of
// absence. The advisory generation lock cannot: an old build never takes it.
// Only the database is on the other side of every writer's connection, which is
// why the fence is a trigger and why these cases are integration cases — there
// is nothing to unit-test, the mechanism IS the database.
//
// WHAT THE FENCE DOES ON A HIT, and it is the whole design: it records the
// attempt and RETURNS NULL, silently skipping the row. The offender's
// compare-and-swap then matches zero rows, which is a path it already has —
// finalizeInterval returns NONE, the sampler's winner set is empty — so it
// writes no usage and no debit, the watermark stays open, and the next
// compatible settlement bills the whole interval. The money is RETAINED, not
// lost. Case 3 is the one that proves that, with an exact quantity equality.
//
// SCOPING. Every fleet-wide call here (sampleUptime, cutoverBlockers,
// writerFenceHits) is scoped to this suite's own org or ids wherever the API
// allows it. The two that cannot be scoped — cutoverBlockers and the
// accumulators refusal — are fleet-wide questions by design, so the assertions
// on them are "the blocker is raised" / "the transition is refused", which are
// true regardless of what else is in the database, and the attribution is made
// through writerFenceHits scoped to this suite's ids. The same convention
// billingSentinel.int.test.ts states at its head, for the same reason.

import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, K, WRITER_FENCE_WINDOW_MS } from './config';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { cutoverBlockers, writerFenceHits, boundarySentinelScan } from './billingCutover';
import { fenceArmed, accumulatorsReadiness } from './accumulatorsReadiness';
import { db } from './db/client';
import { url } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
/** A SECOND connection standing in for the incompatible control plane, opened
 *  with an application_name of its own. The evidence row has to name the process
 *  an operator must drain, and that is the field it names it with — so the
 *  fixture supplies a real one rather than asserting on whatever the test
 *  harness happens to send. */
let oldCp: ReturnType<typeof postgres> | null = null;
const OLD_CP_NAME = 'platinum-cp-pre-segment-writer';

let ORG = '';
let TEMPLATE = '';
const USER = 'usr_wfence_test';
const IDS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const sbxId = (tag: string) => `sbx_wfence_${RUN}_${tag}`;
const ACTOR = 'wfence-int-test';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  oldCp = postgres(url, { max: 1, connect_timeout: 5, connection: { application_name: OLD_CP_NAME } });
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);
  // Storage OFF for the whole suite. The fence is a rule about the COMPUTE
  // watermark, and leaving storage on would add a second resource to every
  // quantity assertion for nothing. (It is also why case 3 can compare two
  // sandboxes' cpu quantities as an exact equality.)
  await setConfig(K.BILL_STORAGE, false, ACTOR);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  // Every config row THIS suite wrote, and the boundary, which is global state
  // no suite may leave set for the next one. Billing config is process-global
  // and database-global: a suite that flips a flag owns putting it back.
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM} OR updated_by = ${ACTOR}`;
  await loadConfig();
  if (IDS.length > 0) {
    await pg`DELETE FROM billing_writer_fence_hits  WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM billing_events             WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM billing_usage_segments     WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandbox_billing_watermark  WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandboxes                  WHERE id = ANY(${IDS})`;
  }
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`;
  await oldCp?.end();
  await pg.end();
});

const iso = (d: Date) => d.toISOString();

async function insertSandbox(id: string, billedThrough: Date, state = 'running'): Promise<void> {
  // started_at far enough back that the sampler's compute clamp never truncates
  // the interval — otherwise the quantity assertions would be measuring the
  // clamp instead of the fence.
  const farPast = new Date(Date.now() - 3600_000);
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_by, created_at, started_at, runtime)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, ${state}, 2, 2048, 8, ${USER},
            ${iso(farPast)}::timestamptz, ${iso(farPast)}::timestamptz, 'microvm')`;
  await pg!`INSERT INTO sandbox_billing_watermark
      (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${id}, ${iso(billedThrough)}::timestamptz, ${iso(billedThrough)}::timestamptz, now())`;
  IDS.push(id);
}

/**
 * Plant the boundary directly.
 *
 * performCutover puts it deliberately in the FUTURE so config can propagate,
 * which is right in production and useless in a test that cannot wait. The fence
 * only asks whether it is SET, so it is planted at a known instant.
 *
 * `writtenAgoMs` back-dates `updated_at`, which is a real column the product
 * reads: `refuseUnreadableWriteMode` gates the accumulators transition on how
 * long ago the boundary was WRITTEN. Case 6 needs that gate already satisfied,
 * or it would be asserting the 24h timer rather than the fence.
 *
 * to_jsonb(text), NOT ${JSON.stringify(x)}::jsonb: postgres.js infers jsonb from
 * the cast and JSON-encodes the string a second time, storing a double-encoded
 * value performCutover (which binds through drizzle) never produces.
 */
async function setBoundary(at: Date, writtenAgoMs = 0): Promise<void> {
  const written = new Date(Date.now() - writtenAgoMs);
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(at)}::text), 'cutover:int-test', ${iso(written)}::timestamptz)
            ON CONFLICT (key) DO UPDATE
              SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
  await loadConfig();
}

async function clearBoundary(): Promise<void> {
  await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await loadConfig();
}

/**
 * ONE SETTLEMENT FROM THE INCOMPATIBLE BUILD, replayed as the raw SQL it issues.
 *
 * This is deliberately not a call into any function in this repo: the whole
 * point is a process whose CODE we do not have and cannot change. It is the
 * accumulator compare-and-swap as that build writes it — the watermark advances,
 * the lifetime accumulators increment, open_ver is bumped, updated_at moves —
 * with the ONE difference that defines the generation: `seg_writer_at` is not in
 * the SET list, because that build has no segment writer to stamp it with.
 *
 * Issued on the `oldCp` connection so the evidence carries an application_name
 * that is not this test harness's.
 *
 * Returns the number of rows the UPDATE actually affected. Zero is the fence.
 */
async function oldBuildSettlement(id: string, at: Date, observed: string): Promise<number> {
  const r = await oldCp!`
    UPDATE sandbox_billing_watermark
       SET billed_through         = ${iso(at)}::timestamptz,
           storage_billed_through = GREATEST(COALESCE(storage_billed_through, billed_through), ${iso(at)}::timestamptz),
           life_cpu_secs          = life_cpu_secs + 120,
           life_ram_gib_secs      = life_ram_gib_secs + 120,
           life_sample_count      = life_sample_count + 1,
           open_ver               = open_ver + 1,
           updated_at             = now()
     WHERE sandbox_id = ${id}
       AND billed_through = ${observed}::timestamptz
       AND finalized_at IS NULL`;
  return r.count;
}

const watermark = async (id: string) => (await pg!`
  SELECT billed_through::text AS billed_txt, seg_writer_at, finalized_at, open_ver
    FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any)[0];

const fenceRows = async (id: string) => await pg!`
  SELECT * FROM billing_writer_fence_hits WHERE sandbox_id = ${id} ORDER BY id` as any;

/** cpu quantity this sandbox has been billed, over all raw rows. */
const cpuBilled = async (id: string): Promise<number> => {
  const [r] = await pg!`
    SELECT COALESCE(sum(quantity), 0)::bigint AS q FROM billing_events
     WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'` as any;
  return Number(r.q);
};

// ── 1. the settlement the fence exists for ──────────────────────────────────

dbTest('with the boundary set, an old-build settlement is refused: 0 rows, watermark unmoved, one evidence row', async () => {
  const id = sbxId('fenced');
  await insertSandbox(id, new Date(Date.now() - 120_000));
  await setBoundary(new Date(Date.now() - 60_000));

  const before = await watermark(id);
  expect(before.seg_writer_at, 'the fixture starts having never been settled by a segment writer').toBeNull();

  const target = new Date();
  const affected = await oldBuildSettlement(id, target, before.billed_txt);

  // THE REFUSAL. Not an error the offender can swallow or retry into — the row
  // is simply not there to claim, which is the outcome its own lost-CAS path
  // already handles.
  expect(affected, 'the fenced UPDATE must affect no rows').toBe(0);

  const after = await watermark(id);
  expect(after.billed_txt, 'the watermark must be exactly where it was').toBe(before.billed_txt);
  expect(Number(after.open_ver), 'nothing on the row may have moved, not even the fence counter')
    .toBe(Number(before.open_ver));
  expect(after.seg_writer_at).toBeNull();

  // ... AND IT IS ON THE RECORD. A refusal nobody can see is a fleet quietly
  // failing to bill; this row is what the cutover gate, the sentinel gauge and
  // the alert cron all read.
  const hits = await fenceRows(id);
  expect(hits.length, 'exactly one evidence row per refused settlement').toBe(1);
  const h = hits[0];
  expect(new Date(h.old_billed_through).getTime()).toBe(new Date(before.billed_txt).getTime());
  expect(new Date(h.new_billed_through).getTime()).toBe(target.getTime());
  expect(h.seg_writer_at, 'the stamp that did not move, captured as it stood').toBeNull();
  expect(h.terminal, 'a sampler/stop claim, not a terminal flush').toBe(false);
  expect(h.write_mode).toBe('dual');
  expect(h.boundary).not.toBeNull();
  // WHO. This is what an operator acts on: without a name for the process there
  // is nothing to drain, and the alert would be a fact with no next step.
  expect(h.application, 'the evidence must name the offending process').toBe(OLD_CP_NAME);
  expect(Number(h.backend_pid)).toBeGreaterThan(0);
  expect(h.db_user).toBeTruthy();
  expect(String(h.query), 'the statement text, for a writer that sets no application_name')
    .toContain('sandbox_billing_watermark');

  // Scoped attribution, so this is THIS fixture's evidence and not ambient.
  expect((await writerFenceHits(undefined, { sandboxIds: [id] })).count).toBe(1);
  expect((await writerFenceHits(undefined, { sandboxIds: [id] })).who).toContain(OLD_CP_NAME);
});

// ── 2. the fence is under every real settlement, and none of them notices ────

dbTest('the real sampler and flush paths still settle normally with the fence armed', async () => {
  const id = sbxId('healthy');
  await insertSandbox(id, new Date(Date.now() - 90_000));
  await setBoundary(new Date(Date.now() - 60_000));

  const before = await watermark(id);

  // THE SAMPLER. Scoped to this sandbox so the suite never settles another
  // tenant's rows on a shared database.
  await sampleUptime(undefined, { sandboxId: id });

  const sampled = await watermark(id);
  expect(new Date(sampled.billed_txt).getTime(),
    'the sampler must still claim its interval').toBeGreaterThan(new Date(before.billed_txt).getTime());
  expect(sampled.seg_writer_at, 'and stamp itself as a segment writer on the same UPDATE').not.toBeNull();
  expect(await cpuBilled(id), 'and actually bill something').toBeGreaterThan(0);
  const [seg] = await pg!`SELECT id FROM billing_usage_segments
                           WHERE sandbox_id = ${id} AND bill_state = 'compute'` as any;
  expect(seg, 'and write the segment that makes it readable above the boundary').toBeTruthy();

  // THE FLUSH, which is the path that matters most here: the sampler runs under
  // one leader lease, but a stop or delete flush runs on whichever process
  // served the request, so it is the flush an old build is likeliest to run.
  const billedAfterSample = await cpuBilled(id);
  await new Promise((r) => setTimeout(r, 1100));
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: USER, cpu: 2, ramMb: 2048, diskGb: 8 },
    endAt: new Date(), computeUntil: true, terminal: false,
  });
  expect(res.billed, 'the stop flush must still claim and bill').toBe(true);
  expect(res.computeSecs).toBeGreaterThan(0);
  expect(await cpuBilled(id)).toBeGreaterThan(billedAfterSample);

  const flushed = await watermark(id);
  expect(new Date(flushed.billed_txt).getTime()).toBeGreaterThan(new Date(sampled.billed_txt).getTime());
  expect(new Date(flushed.seg_writer_at).getTime())
    .toBeGreaterThanOrEqual(new Date(sampled.seg_writer_at).getTime());

  // Nothing a current build does may ever reach the evidence table.
  expect((await fenceRows(id)).length, 'a compatible writer must pass untouched').toBe(0);
});

// ── 3. the money is RETAINED, and this is the exact-quantity proof ──────────

dbTest('a fenced interval is billed in full by the next compatible settlement', async () => {
  // TWO sandboxes, identical shape, identical watermark to the microsecond, and
  // ONE sampler cycle over both — so `sampled_at` is the same instant for each
  // and the expected quantities are EQUAL BY CONSTRUCTION rather than equal
  // within a tolerance. A is attacked, B is the control.
  //
  // Without the fence this is a clean discriminator: A's watermark would have
  // been advanced to ~now by the refused settlement, so A's next sample would
  // meter about nothing while B metered the full 120s.
  const anchor = new Date(Date.now() - 120_000);
  const a = sbxId('retain_a');
  const b = sbxId('retain_b');
  await insertSandbox(a, anchor);
  await insertSandbox(b, anchor);
  await setBoundary(new Date(Date.now() - 121_000));

  const a0 = await watermark(a);
  const b0 = await watermark(b);
  expect(a0.billed_txt, 'the two fixtures must start from the same anchor').toBe(b0.billed_txt);

  // A is settled by the incompatible build, aimed at now() — i.e. it tries to
  // swallow the whole 120s interval and record it nowhere.
  expect(await oldBuildSettlement(a, new Date(), a0.billed_txt)).toBe(0);

  // ONE cycle over both. Scoped to this suite's org: sampleUptime is otherwise
  // fleet-wide, and a suite must not settle rows it does not own.
  await sampleUptime(undefined, { orgId: ORG });

  const qa = await cpuBilled(a);
  const qb = await cpuBilled(b);
  expect(qb, 'the control must have billed the full interval').toBeGreaterThan(0);
  expect(qa, 'the fenced sandbox must be billed EXACTLY what the untouched one was').toBe(qb);

  // And the segment starts where the watermark stood BEFORE the refused
  // settlement — nothing of the interval was consumed by the attempt.
  const [segA] = await pg!`SELECT started_at::text AS started_txt, billed_secs
                             FROM billing_usage_segments
                            WHERE sandbox_id = ${a} AND bill_state = 'compute'` as any;
  expect(segA, 'the compatible settlement wrote a segment').toBeTruthy();
  expect(new Date(segA.started_txt).getTime()).toBe(new Date(a0.billed_txt).getTime());
  expect(Number(segA.billed_secs)).toBeGreaterThanOrEqual(115);

  // The refusal is still on the record after the interval was recovered: the
  // money being safe is not a reason to stop looking for the process.
  expect((await fenceRows(a)).length).toBe(1);
});

// ── 4. before a cutover the fence must not exist at all ─────────────────────

dbTest('with no boundary set the fence is inert: an unstamped settlement is legitimate', async () => {
  // BELOW the boundary — which is everywhere, before a cutover — the raw rows
  // are authoritative, so a writer with no segment writer is CORRECT: its rows
  // are read, its money is right. Arming here would break every pre-cutover
  // fleet and every dev database, which is why the trigger reads config at all.
  const id = sbxId('inert');
  await insertSandbox(id, new Date(Date.now() - 120_000));
  await clearBoundary();

  const before = await watermark(id);
  const target = new Date();
  expect(await oldBuildSettlement(id, target, before.billed_txt),
    'with no boundary the same statement must succeed').toBe(1);

  const after = await watermark(id);
  expect(new Date(after.billed_txt).getTime()).toBe(target.getTime());
  expect(Number(after.open_ver)).toBe(Number(before.open_ver) + 1);
  expect((await fenceRows(id)).length, 'and leave no evidence, because there is no defect').toBe(0);
});

// ── 5. every exemption, against the statement its real call site issues ─────

dbTest('undelete, finalize-only and the cutover open_ver bump all pass while the fence is armed', async () => {
  const id = sbxId('exempt');
  await insertSandbox(id, new Date(Date.now() - 120_000));
  await setBoundary(new Date(Date.now() - 60_000));

  // (a) THE CUTOVER'S FENCE BUMP — billingCutover.ts step 1, which bumps
  //     open_ver on EVERY open watermark without touching billed_through. If the
  //     trigger caught this, the cutover would silently fence the whole fleet's
  //     watermarks out of its own transaction and no settlement would ever be
  //     invalidated. Scoped to this id; the statement shape is the product's.
  const bumped = await pg!`
    UPDATE sandbox_billing_watermark SET open_ver = open_ver + 1, updated_at = now()
     WHERE finalized_at IS NULL AND sandbox_id = ${id}`;
  expect(bumped.count, 'an open_ver-only bump advances no watermark and must pass').toBe(1);

  // (b) A FINALIZE-ONLY CLOSE — reconciler.ts's stale and orphan close-outs,
  //     which stamp finalized_at and nothing else. Refusing these would leave
  //     watermarks open forever for sandboxes that no longer exist.
  const closed = await pg!`
    UPDATE sandbox_billing_watermark SET finalized_at = now(), updated_at = now()
     WHERE sandbox_id = ${id} AND finalized_at IS NULL`;
  expect(closed.count, 'a finalize-only close bills nothing and must pass').toBe(1);

  // (c) THE UNDELETE — api/sandboxes.ts's restore-from-backup path, which
  //     re-opens a closed watermark with `finalized_at = NULL, billed_through =
  //     now()` and no stamp. It ADVANCES the watermark and it is unstamped, so
  //     only `OLD.finalized_at IS NULL` keeps the fence off it. It is not a
  //     settlement: it re-anchors at now() and bills nothing. Refuse it and a
  //     live, resurrected sandbox keeps a finalized watermark, which the sampler
  //     excludes — so it runs free, forever.
  const undeleted = await pg!`
    UPDATE sandbox_billing_watermark
       SET finalized_at = NULL, billed_through = now(),
           storage_billed_through = now(), updated_at = now(), open_ver = open_ver + 1
     WHERE sandbox_id = ${id} AND finalized_at IS NOT NULL`;
  expect(undeleted.count, 'an undelete re-opens a closed row and must pass').toBe(1);

  const after = await watermark(id);
  expect(after.finalized_at).toBeNull();
  expect((await fenceRows(id)).length, 'no exemption may produce evidence').toBe(0);
});

// ── 6. the evidence is what stops the transition, and it ages out ───────────

dbTest('a fence hit blocks the cutover and refuses the accumulators transition, and clears when it ages out', async () => {
  const id = sbxId('gate');
  await insertSandbox(id, new Date(Date.now() - 120_000));
  // Written two days ago, which used to be what satisfied the 24h deploy-window
  // timer. The timer is gone -- the readiness gate replaced it -- and the age is
  // kept only so this case still reads as "an otherwise-ready fleet", making the
  // fence evidence the one thing refusing the transition below.
  await setBoundary(new Date(Date.now() - 60_000), 48 * 3600_000);

  const before = await watermark(id);
  expect(await oldBuildSettlement(id, new Date(), before.billed_txt)).toBe(0);
  expect((await writerFenceHits(undefined, { sandboxIds: [id] })).count).toBe(1);

  // THE PRE-FLIGHT. Fleet-wide by design, so the assertion is `toContain` — see
  // the scoping note at the head of this file.
  const blockers = await cutoverBlockers();
  const fenced = blockers.find((x) => x.code === 'writer_fenced');
  expect(fenced, `blockers were: ${blockers.map((x) => x.code).join(', ')}`).toBeTruthy();
  expect(fenced!.detail, 'the blocker must name the process to drain').toContain(OLD_CP_NAME);
  expect(fenced!.detail, 'and say the intervals are not lost, or it reads as a revenue incident')
    .toContain('bills them in full');

  // AND THE TRANSITION THE HOLE LIVES IN. 'accumulators' is the mode in which an
  // unstamped writer records the interval nowhere at all, so evidence that one
  // is live is exactly the thing that must stop the fleet entering it — and this
  // is DIRECT evidence, unlike every other check guarding this transition.
  await expect(setConfig(K.BILLING_WRITE_MODE, 'accumulators', ACTOR))
    .rejects.toThrow(/fenced/);
  const [stillDual] = await pg!`SELECT value #>> '{}' AS txt FROM app_config
                                 WHERE key = ${K.BILLING_WRITE_MODE}` as any;
  expect(String(stillDual.txt), 'a refused transition must not have written anything').toBe('dual');

  // AND IT CLEARS. A gate that never releases is one an operator learns to
  // force. Aging the evidence out of the window is exactly what a drained fleet
  // looks like — the rows stay (they are the record), they simply stop being
  // about NOW.
  //
  // Fleet-wide, and deliberately: the gate asks a fleet-wide question, so
  // proving it releases means the fleet-wide condition has to clear. Rows are
  // MOVED, never deleted, and nothing else asserts on their refused_at.
  const windowMin = String(Math.round(WRITER_FENCE_WINDOW_MS / 60_000));
  await pg!`UPDATE billing_writer_fence_hits
               SET refused_at = refused_at - (${windowMin} || ' minutes')::interval
             WHERE refused_at > now() - (${windowMin} || ' minutes')::interval`;
  expect((await writerFenceHits(undefined, { sandboxIds: [id] })).count).toBe(0);
  expect((await cutoverBlockers()).map((x) => x.code)).not.toContain('writer_fenced');

  try {
    await setConfig(K.BILLING_WRITE_MODE, 'accumulators', ACTOR);
    const [now] = await pg!`SELECT value #>> '{}' AS txt FROM app_config
                             WHERE key = ${K.BILLING_WRITE_MODE}` as any;
    expect(String(now.txt), 'with the evidence aged out the transition is allowed').toBe('accumulators');
  } finally {
    // Global state. Put it back whatever happened above.
    await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
    await loadConfig();
  }

  // The evidence itself is still there — aged, not erased. It is a financial
  // record of a control plane that tried to take money it could not account for.
  expect((await fenceRows(id)).length).toBe(1);
});

// ── 7. the fence may not have an off switch that restore tooling flips ──────

dbTest('the trigger is ENABLE ALWAYS, so session_replication_role=replica cannot skip it', async () => {
  // THE CATALOG PROPERTY IS THE ASSERTION THAT MATTERS, and it is unconditional.
  // CREATE TRIGGER yields tgenabled='O' (ORIGIN), and an ORIGIN trigger simply
  // does not fire while session_replication_role='replica' -- the state that
  // `pg_restore --disable-triggers` sets, that a logical replication apply
  // worker runs under, and that restore runbooks reach for to make a reload
  // finish. Those are precisely the paths that replay OLD writes, which is the
  // thing this fence exists to catch.
  const [t] = await pg!`
    SELECT tgenabled FROM pg_trigger
     WHERE tgname = 'trg_billing_refuse_unstamped_settlement' AND NOT tgisinternal` as any;
  expect(t, 'the fence trigger must exist at all').toBeTruthy();
  expect(String(t.tgenabled),
    "tgenabled must be 'A' (ALWAYS). 'O' means a session setting turns the fence off "
    + 'while the catalog check still reports it present -- the readiness gate would pass '
    + 'over an inert fence.').toBe('A');

  // AND THE BEHAVIOUR, when the role running the suite can actually set it.
  // session_replication_role is superuser-only, so this half is conditional --
  // but it is the half that proves the catalog flag means what it says.
  const id = sbxId('replica');
  await insertSandbox(id, new Date(Date.now() - 120_000));
  await setBoundary(new Date(Date.now() - 60_000));
  const before = await watermark(id);

  let couldSetRole = true;
  try {
    await oldCp!.begin(async (tx: any) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`
        UPDATE sandbox_billing_watermark
           SET billed_through = ${iso(new Date())}::timestamptz,
               open_ver       = open_ver + 1,
               updated_at     = now()
         WHERE sandbox_id = ${id} AND billed_through = ${before.billed_txt}::timestamptz`;
    });
  } catch (e: any) {
    if (!/permission denied to set parameter/i.test(String(e?.message))) throw e;
    couldSetRole = false;
  }

  if (couldSetRole) {
    const after = await watermark(id);
    expect(after.billed_txt,
      'in replica role an unstamped advance must STILL be refused -- an ORIGIN trigger '
      + 'let this through and wrote no evidence at all').toBe(before.billed_txt);
    expect((await fenceRows(id)).length, 'and it must still be recorded').toBe(1);
  } else {
    console.warn('[wfence] session_replication_role not settable by this role; '
      + 'asserted the catalog property only');
  }
});

// ── 8. and it may not refuse a writer that IS compatible ────────────────────

dbTest('a compatible writer settling the same watermark twice in one transaction is not refused', async () => {
  // THE DISCRIMINATOR IS A STAMP THAT MOVED, so the stamp has to be capable of
  // moving twice in one transaction. now() is transaction_timestamp() and is
  // identical for every statement in a transaction: the second settlement would
  // write the value already sitting in the column, the WHEN clause's
  // `IS NOT DISTINCT FROM` would read it as unchanged, and the fence would
  // refuse a build that stamps perfectly well. Measured before the fix: the
  // second UPDATE affected 0 rows, the storage watermark stayed put, and a
  // false-positive evidence row landed -- which then blocks the cutover via
  // cutoverBlockers, i.e. a correct fleet gates itself out of the transition.
  //
  // No caller settles one sandbox twice in a transaction today, so this was
  // latent rather than live. The readiness probe makes it reachable on purpose,
  // which is why it is a fixed defect and not a documented quirk.
  const id = sbxId('twice');
  await insertSandbox(id, new Date(Date.now() - 300_000));
  await setBoundary(new Date(Date.now() - 240_000));
  const before = await watermark(id);
  const t1 = new Date(Date.now() - 120_000);
  const t2 = new Date(Date.now() - 60_000);

  await pg!.begin(async (tx: any) => {
    await tx`
      UPDATE sandbox_billing_watermark
         SET billed_through = ${iso(t1)}::timestamptz,
             seg_writer_at  = clock_timestamp(),
             open_ver       = open_ver + 1,
             updated_at     = now()
       WHERE sandbox_id = ${id} AND billed_through = ${before.billed_txt}::timestamptz`;
    await tx`
      UPDATE sandbox_billing_watermark
         SET storage_billed_through = ${iso(t2)}::timestamptz,
             seg_writer_at          = clock_timestamp(),
             open_ver               = open_ver + 1,
             updated_at             = now()
       WHERE sandbox_id = ${id} AND billed_through = ${iso(t1)}::timestamptz`;
  });

  const [after] = await pg!`
    SELECT billed_through::text AS c, storage_billed_through::text AS s
      FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any;
  expect(new Date(after.c).getTime(), 'the compute arm must have advanced').toBe(t1.getTime());
  expect(new Date(after.s).getTime(),
    'and the STORAGE arm too -- this is the one the transaction-constant stamp froze')
    .toBe(t2.getTime());
  expect((await fenceRows(id)).length,
    'a compatible writer must produce no evidence row; each one blocks the cutover').toBe(0);
});

// ── 9. the storage arm, from a value it never had ───────────────────────────

dbTest('an unstamped advance of the storage arm FROM NULL is refused, and a stamped one is not', async () => {
  // storage_billed_through is nullable, and `NEW > OLD` with OLD NULL is NULL --
  // not false. `(false OR NULL) AND ...` is NULL, so the trigger did not fire at
  // all and an unstamped build advanced the arm from NULL, debited the
  // GiB-hours, and left no evidence. Every INSERT site sets the column, so no
  // migrated row is exposed today; nothing enforces that, and the readiness gate
  // now leans on this fence as proof rather than as a helpful extra.
  const id = sbxId('nullstor');
  await insertSandbox(id, new Date(Date.now() - 600_000));
  await pg!`UPDATE sandbox_billing_watermark SET storage_billed_through = NULL,
                   seg_writer_at = NULL WHERE sandbox_id = ${id}`;
  await setBoundary(new Date(Date.now() - 300_000));

  await oldCp!`
    UPDATE sandbox_billing_watermark
       SET storage_billed_through = GREATEST(COALESCE(storage_billed_through, billed_through), now()),
           open_ver = open_ver + 1, updated_at = now()
     WHERE sandbox_id = ${id}`;
  const [refused] = await pg!`SELECT storage_billed_through FROM sandbox_billing_watermark
                               WHERE sandbox_id = ${id}` as any;
  expect(refused.storage_billed_through,
    'an unstamped advance from NULL must be refused, not waved through by three-valued logic')
    .toBeNull();
  const ev = await fenceRows(id);
  expect(ev.length, 'and recorded').toBe(1);
  expect(ev[0].old_storage_billed_through,
    'the evidence must carry the STORAGE arm -- logged against the compute arm a storage-only '
    + 'refusal shows two equal timestamps and reads as a no-op').toBeNull();
  expect(ev[0].new_storage_billed_through, 'including what it tried to move to').not.toBeNull();

  // THE NEGATIVE CONTROL. A fence that refuses every advance from NULL would
  // pass the assertion above and permanently freeze the storage arm of any row
  // that has one.
  await pg!`UPDATE sandbox_billing_watermark
               SET storage_billed_through = now(), seg_writer_at = clock_timestamp(),
                   open_ver = open_ver + 1, updated_at = now()
             WHERE sandbox_id = ${id}`;
  const [allowed] = await pg!`SELECT storage_billed_through FROM sandbox_billing_watermark
                               WHERE sandbox_id = ${id}` as any;
  expect(allowed.storage_billed_through, 'a STAMPED advance from NULL must still be allowed')
    .not.toBeNull();
  expect((await fenceRows(id)).length, 'and must add no evidence').toBe(1);
});

// ── 10. the boundary the cutover has not reached yet ────────────────────────

dbTest('accumulators is refused while the compact-read boundary is still in the future', async () => {
  // The cutover stamps C at clock_timestamp() + BOUNDARY_LEAD_MS so in-flight
  // settlements land unambiguously on the old side. Readers count raw rows below
  // C and segments above it, so activating before C arrives switches the raw
  // rows off while the readers are still on the raw side: everything settled in
  // [activation, C) is counted by nobody and the wallet is debited for all of
  // it. The 24h wait made this unreachable by accident, which is exactly why
  // removing the wait has to check it on purpose.
  // The fence-hit check is fleet-wide and runs FIRST -- deliberately, since a
  // writer settling unrecorded right now outranks an unproven one. Earlier cases
  // in this file left evidence, so age it out to isolate the check under test.
  // Rows are MOVED, never deleted; they are the financial record.
  const windowMin10 = String(Math.round(WRITER_FENCE_WINDOW_MS / 60_000));
  await pg!`UPDATE billing_writer_fence_hits
               SET refused_at = refused_at - (${windowMin10} || ' minutes')::interval
             WHERE refused_at > now() - (${windowMin10} || ' minutes')::interval`;

  await setBoundary(new Date(Date.now() + 120_000));
  try {
    await expect(setConfig(K.BILLING_WRITE_MODE, 'accumulators', ACTOR))
      .rejects.toThrow(/boundary_reached/);
    const [still] = await pg!`SELECT value #>> '{}' AS txt FROM app_config
                               WHERE key = ${K.BILLING_WRITE_MODE}` as any;
    expect(String(still.txt), 'and nothing may have been written').toBe('dual');
  } finally {
    await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
    await loadConfig();
  }
});

// ── 11. the negative control: remove the fence and everything must notice ───

dbTest('with the fence disabled the hole is real again, the sentinel says so, and activation is refused', async () => {
  // THE TEST THAT KEEPS THE OTHER TEN HONEST. Every case above asserts that an
  // unstamped settlement is refused. None of them proves the refusal comes from
  // the fence rather than from some unrelated property of the fixture -- and a
  // suite that would stay green after the safety mechanism was deleted is worse
  // than no suite, because it certifies the deletion.
  //
  // So: turn the fence off, show the damage is real, show every detector reports
  // it, and put it back.
  const id = sbxId('nofence');
  await insertSandbox(id, new Date(Date.now() - 600_000));
  await setBoundary(new Date(Date.now() - 300_000));
  const before = await watermark(id);

  try {
    await pg!`ALTER TABLE sandbox_billing_watermark
                DISABLE TRIGGER trg_billing_refuse_unstamped_settlement`;

    // 1. THE HOLE IS REAL. Without the fence the unstamped advance succeeds:
    //    the watermark moves, the wallet would be debited, and there is no
    //    evidence anywhere. This is the outcome the whole change exists to stop.
    expect(await oldBuildSettlement(id, new Date(), before.billed_txt),
      'with the fence off an unstamped settlement must SUCCEED -- if it does not, '
      + 'the other cases are proving something other than the fence').toBe(1);
    const moved = await watermark(id);
    expect(moved.billed_txt, 'and the watermark moves').not.toBe(before.billed_txt);
    expect((await fenceRows(id)).length, 'recording nothing at all').toBe(0);

    // 2. THE DETECTOR NOTICES ITS OWN ABSENCE. writer_fenced cannot: a fence
    //    that is off refuses nothing, so it reads zero exactly when it matters.
    const armed = await fenceArmed(db);
    expect(armed.ok, 'the catalog check must fail on a DISABLEd trigger').toBe(false);
    expect(armed.detail, 'and say what to run').toContain('ENABLE ALWAYS');

    const report = await boundarySentinelScan();
    const missing = report.findings.find((f: any) => f.code === 'fence_missing');
    expect(missing, `the sentinel must raise fence_missing; findings were: `
      + `${report.findings.map((f: any) => f.code).join(', ') || 'none'}`).toBeTruthy();

    // 3. AND THE TRANSITION IS REFUSED. Activating accumulators with no fence is
    //    the exact combination the readiness gate exists to prevent.
    await expect(setConfig(K.BILLING_WRITE_MODE, 'accumulators', ACTOR))
      .rejects.toThrow(/fence_armed/);
  } finally {
    await pg!`ALTER TABLE sandbox_billing_watermark
                ENABLE ALWAYS TRIGGER trg_billing_refuse_unstamped_settlement`;
    await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
    await loadConfig();
  }

  // AND IT IS BACK. Restoring must restore the behaviour, not merely the row in
  // pg_trigger -- ENABLE ALWAYS, not ENABLE, or a restore would silence it again.
  const [t] = await pg!`SELECT tgenabled FROM pg_trigger
                         WHERE tgname = 'trg_billing_refuse_unstamped_settlement'` as any;
  expect(String(t.tgenabled)).toBe('A');
  const now2 = await watermark(id);
  expect(await oldBuildSettlement(id, new Date(), now2.billed_txt),
    'and an unstamped settlement is refused once more').toBe(0);
});

// ── 12. the storage arm must be able to be NON-vacuous ──────────────────────

dbTest('with storage billed and candidates present, the storage arm reports evidence rather than vacuity', async () => {
  // A DEAD CHECK READS EXACTLY LIKE A PASSING ONE, which is how this shipped
  // broken the first time: the readiness module spelled the storage flag
  // 'billing.bill_storage' when the real key is 'flags.bill_storage', so the
  // candidate count was always zero and the arm reported "nothing to settle" on
  // a fleet with 15000 storage segments inside the window. Every gate run said
  // ok=true. The key is passed in from config.ts now, and this pins the outcome
  // rather than the plumbing: with storage billed and open watermarks present,
  // the arm must be satisfied by EVIDENCE.
  const id = sbxId('storarm');
  await insertSandbox(id, new Date(Date.now() - 600_000));
  await setBoundary(new Date(Date.now() - 300_000));
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  await loadConfig();
  try {
    // A storage settlement, so there is something for the arm to find.
    await sampleUptime(undefined, { orgId: ORG });

    const [{ t: boundaryTxt }] = await pg!`
      SELECT btrim(btrim(value #>> '{}', ''), '"') AS t FROM app_config
       WHERE key = ${K.COMPACT_READ_FROM}` as any;
    // In a transaction, as the only production caller does: the live probe opens
    // a SAVEPOINT, and a savepoint outside a transaction block is an error.
    let checks: any[] = [];
    await db.transaction(async (tx: any) => {
      checks = await accumulatorsReadiness(tx, WRITER_FENCE_WINDOW_MS, boundaryTxt, K.BILL_STORAGE);
    });
    const stamp = checks.find((c: any) => c.code === 'stamping')!;
    expect(stamp.ok, `stamping must pass: ${stamp.detail}`).toBe(true);
    expect(stamp.detail,
      'the storage arm must be satisfied by evidence, not by counting zero candidates -- '
      + 'a vacuous arm here means the check is dead').not.toContain('storage: vacuous');
    expect(stamp.detail, 'and it must name what it found').toMatch(/storage: \d+ segment/);
  } finally {
    await setConfig(K.BILL_STORAGE, false, ACTOR);
    await loadConfig();
  }
});

// ── 13. no settlement fits between the check and the switch ─────────────────

dbTest('a settlement cannot interleave with the mode transition: it defers while the gate holds the lock', async () => {
  // THE ATOMICITY CLAIM, tested rather than asserted. The readiness checks are
  // only worth anything if nothing can settle between "the fence is proven" and
  // "the mode is accumulators" -- a settlement in that window would have been
  // authorised by checks that no longer describe the state it commits into.
  //
  // The design relies on one lock doing both jobs: setConfig takes the
  // billing-config advisory lock EXCLUSIVELY and performs the readiness checks
  // AND the write in that one transaction, while every settlement takes the
  // SHARED counterpart with pg_try_advisory_xact_lock_shared and defers when it
  // cannot have it. This holds the exclusive side open and shows the settlement
  // path declining to proceed rather than racing.
  const id = sbxId('interleave');
  await insertSandbox(id, new Date(Date.now() - 600_000));
  await setBoundary(new Date(Date.now() - 300_000));
  const before = await watermark(id);

  const holder = postgres(url, { max: 1, connect_timeout: 5 });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  // Hold the exclusive lock in its own transaction, exactly as the gate does.
  const holding = holder.begin(async (tx: any) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('billing-config'))`;
    await held;
  });
  // Give the lock time to be granted before racing it.
  await new Promise((r) => setTimeout(r, 200));

  try {
    const res = await finalizeInterval({
      spec: { sandboxId: id, orgId: ORG, userId: USER, cpu: 2, ramMb: 2048, diskGb: 8 },
      endAt: new Date(),
      computeUntil: true,
      terminal: false,
    });
    expect(res.deferred,
      'while the transition holds the lock a settlement must DEFER -- if it proceeds it commits '
      + 'under checks that were made about a different state').toBe(true);
    expect((await watermark(id)).billed_txt,
      'and the watermark must not have moved').toBe(before.billed_txt);
  } finally {
    release();
    await holding;
    await holder.end();
  }

  // AND IT IS NOT LOST. The deferral is a retry, not a discard: with the lock
  // released the same settlement claims the same interval from the same anchor.
  const after = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: USER, cpu: 2, ramMb: 2048, diskGb: 8 },
    endAt: new Date(),
    computeUntil: true,
    terminal: false,
  });
  expect(after.deferred, 'with the lock free it must no longer defer').toBeFalsy();
  expect((await watermark(id)).billed_txt,
    'and the interval it could not take a moment ago is billed now').not.toBe(before.billed_txt);
});
