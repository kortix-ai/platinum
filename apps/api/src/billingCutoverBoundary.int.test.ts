// The coverage boundary, against a real Postgres.
//
// Every reader counts raw uptime rows BELOW the boundary and segments ABOVE it,
// so a single segment holding settlements from both sides has its lower half
// counted twice — once as rows, once inside the segment. Totals in the wallet
// stay right; what goes wrong is every number a customer or a spend limit sees.
//
// THE CASE THAT MAKES THIS EASY TO GET WRONG. It is not an in-flight settlement
// racing the cutover — the cutover fences those on open_ver. It is a DELAYED
// FLUSH: a stop captures its endAt before the cutover and settles after it. The
// flush's own segment sits entirely below the boundary, which looks fine. But a
// stop closes compute and leaves STORAGE open, and the next sampler's storage
// base equals that segment's settled_through exactly — continuity is intact,
// shape and price are unchanged — so without an explicit rule the span extends
// straight across the boundary and nothing anywhere looks unusual.
//
// A creation-time check cannot catch it either: that segment is created AFTER
// the cutover. Only its SPAN gives it away, which is why verifyCutover tests
// started_at rather than created_at.

import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setConfig, resetConfig, loadConfig, K, billingSinks } from './config';
import { sampleUptime } from './billing';
import { finalizeInterval, type Spec } from './billingFinalize';
import {
  verifyCutover, cutoverBlockers, uncoveredMeteredRows, performCutover, cutoverActor,
} from './billingCutover';
import { compactReadFrom } from './usageSource';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TEMPLATE = '';
const USER = 'usr_cutb_test';
const IDS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const sbxId = (tag: string) => `sbx_cutb_${RUN}_${tag}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);
  await setConfig(K.BILL_STORAGE, true, 'cutb-int-test');
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'cutb-int-test');
  await setConfig(K.BILLING_ENFORCED, false, 'cutb-int-test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  // The boundary is global config; never leave it set for another suite.
  // Every config row THIS suite wrote, not just the boundary. Billing config is
  // global: leaving bill_storage on reconfigures whatever runs next, and it was
  // red-lining billingSettlement.int's exact-micro-dollar equalities with
  // fractional storage micros. A suite that flips a flag owns putting it back.
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM} OR updated_by = 'cutb-int-test'`;
  await loadConfig();
  if (IDS.length > 0) {
    await pg`DELETE FROM billing_usage_segments   WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandboxes                 WHERE id = ANY(${IDS})`;
  }
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`;
  await pg.end();
});

const iso = (d: Date) => d.toISOString();

async function insertSandbox(id: string, billedThrough: Date): Promise<void> {
  const farPast = new Date(Date.now() - 3600_000);
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_by, created_at, started_at, runtime)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, 'running', 2, 2048, 8, ${USER},
            ${iso(farPast)}::timestamptz, ${iso(farPast)}::timestamptz, 'microvm')`;
  await pg!`INSERT INTO sandbox_billing_watermark
      (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${id}, ${iso(billedThrough)}::timestamptz, ${iso(billedThrough)}::timestamptz, now())`;
  IDS.push(id);
}

async function ageBack(id: string, secs: number): Promise<void> {
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = billed_through - (${secs} || ' seconds')::interval,
                   storage_billed_through = storage_billed_through - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - (${secs} || ' seconds')::interval,
                   settled_through = settled_through - (${secs} || ' seconds')::interval,
                   ended_at = CASE WHEN ended_at IS NOT NULL
                                   THEN ended_at - (${secs} || ' seconds')::interval ELSE NULL END
             WHERE sandbox_id = ${id}`;
}

/**
 * Set the boundary directly.
 *
 * performCutover places it deliberately in the FUTURE so config can propagate,
 * which is right in production and useless in a test that cannot wait. These
 * cases are about the WRITER's rule, so the boundary is planted at a known
 * instant and the settlements are driven around it.
 */
async function clearBoundary(): Promise<void> {
  await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await loadConfig();
}

async function setBoundary(at: Date): Promise<void> {
  // to_jsonb(text), NOT ${JSON.stringify(x)}::jsonb. postgres.js infers jsonb
  // from the cast and JSON-encodes the string a second time, storing a
  // double-encoded value that performCutover (which binds through drizzle) never
  // produces -- so the fixture would be testing an encoding the product cannot
  // create, and the writer would correctly refuse it.
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(at)}::text), 'cutover:int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Plant the boundary in the DATABASE ONLY, leaving this process's cache stale.
 *
 * Not a contrived state: the config cache is refreshed on a timer, so between
 * another node's cutover committing and this node's next tick, every cached
 * answer here is wrong — and the write that races a cutover is by definition the
 * one that arrives inside that window.
 */
async function plantBoundaryUnseen(at: Date): Promise<void> {
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(at)}::text), 'cutover:int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/**
 * Hold something on a SECOND connection until told to let go.
 *
 * Every race below needs a lock that is really held by another session while the
 * code under test runs; a single connection cannot express one.
 */
function holdOnAnotherConnection(what: (t: any) => Promise<unknown>): {
  held: Promise<void>; taken: Promise<void>; release: () => void; end: () => Promise<void>;
} {
  const other = intPg(1);
  let release!: () => void;
  let took!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const taken = new Promise<void>((r) => { took = r; });
  const held = other.begin(async (t: any) => {
    await what(t);
    took();
    await released;
  }).then(() => undefined);
  // A failure to take the lock must not hang the test on `taken`.
  held.catch(() => took());
  return { held, taken, release, end: async () => { await other.end(); } };
}

const segsFor = (id: string) => pg!`
  SELECT id, bill_state, started_at, ended_at, settled_through, close_reason,
         storage_gib_secs, cpu_secs, billed_secs, settle_count
    FROM billing_usage_segments WHERE sandbox_id = ${id} ORDER BY segment_version` as any;

dbTest('a settlement above the boundary never extends a segment from below it', async () => {
  const id = sbxId('span');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                        // opens compute + storage below C

  // A further minute of wall-clock, aged in BEFORE the boundary is placed. The
  // sampler settles whole seconds from its base and carries the sub-second
  // remainder, so the next settlement ends exactly one minute past the aged
  // settled_through; the boundary sits 1 ms above that, inside the minute.
  await ageBack(id, 60);
  const open = (await segsFor(id)).filter((s: any) => s.ended_at === null);
  expect(open.length).toBe(2);
  const boundary = new Date(Math.max(...open.map((s: any) => new Date(s.settled_through).getTime())) + 1);
  await setBoundary(boundary);

  await sampleUptime();                         // this settlement lands ABOVE C

  const after = await segsFor(id);
  // THE INVARIANT. Not one row may hold settlements from both sides. A single
  // settlement that straddles the boundary is legitimate and is isolated by the
  // writer (settle_count 1, closed immediately); more than one is the defect.
  const spanning = after.filter((s: any) =>
    new Date(s.settled_through).getTime() >= boundary.getTime()
    && new Date(s.started_at).getTime() < boundary.getTime()
    && Number(s.settle_count) > 1);
  expect(spanning).toEqual([]);
  // and the crossing is recorded rather than silently absorbed
  expect(after.some((s: any) => s.close_reason === 'cutover')).toBe(true);
  expect((await verifyCutover()).straddling).toBe(0);
});

dbTest('THE DELAYED STOP: a flush whose endAt predates the boundary cannot pull its storage segment across', async () => {
  // Start from NO boundary: this case is about one arriving mid-life, and a
  // boundary left over from the previous test would sit inside this sandbox's
  // first interval and close its segments before the flush ever runs.
  await clearBoundary();

  const id = sbxId('delayed');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                         // compute + storage open, no boundary yet
  expect((await segsFor(id)).filter((s: any) => s.ended_at === null).length).toBe(2);

  // Give the flush a real interval to settle, then capture the stop's timestamp
  // BEFORE the cutover — as a real stopped_at is: the host confirms later, or
  // the reconciler closes the box out minutes afterwards.
  await ageBack(id, 60);
  const stoppedAt = new Date();
  await new Promise((r) => setTimeout(r, 25));
  const boundary = new Date(Date.now());        // ... and the cutover happens next
  await setBoundary(boundary);
  expect(stoppedAt.getTime()).toBeLessThan(boundary.getTime());

  // The flush finally runs, AFTER the boundary, settling an interval below it.
  const spec: Spec = { sandboxId: id, orgId: ORG, userId: USER, cpu: 2, ramMb: 2048, diskGb: 8 };
  const res = await finalizeInterval({ spec, endAt: stoppedAt, computeUntil: true, terminal: false });
  expect(res.billed).toBe(true);                // it really did settle an interval
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;

  // The compute segment is closed by the stop; STORAGE stays open, below the
  // boundary. That is the row the next sampler would otherwise drag across.
  const mid = await segsFor(id);
  const openStorage = mid.filter((s: any) => s.ended_at === null && s.bill_state === 'storage');
  expect(openStorage.length).toBe(1);
  expect(new Date(openStorage[0].settled_through).getTime()).toBeLessThan(boundary.getTime());

  // Age the open storage segment back to exactly one minute below C. The
  // sampler bills whole seconds from that base and carries the remainder, so
  // the next settlement ends at C (or a whole second past it): ABOVE it.
  await ageBack(id, 60 - (boundary.getTime() - stoppedAt.getTime()) / 1000);
  await sampleUptime();                         // storage settles ABOVE the boundary

  const after = await segsFor(id);
  const spanning = after.filter((s: any) =>
    new Date(s.settled_through).getTime() >= boundary.getTime()
    && new Date(s.started_at).getTime() < boundary.getTime()
    && Number(s.settle_count) > 1);
  expect(spanning).toEqual([]);
  expect((await verifyCutover()).straddling).toBe(0);
  // the crossing is recorded, not silently absorbed
  expect(after.some((s: any) => s.close_reason === 'cutover')).toBe(true);

  // No storage second is recorded on both sides: what the segments above the
  // boundary claim must equal what the raw rows above it claim, exactly.
  const [totals] = await pg!`
    SELECT
      COALESCE((SELECT sum(storage_gib_secs) FROM billing_usage_segments
                 WHERE sandbox_id = ${id} AND settled_through >= ${iso(boundary)}::timestamptz), 0)::numeric AS seg,
      COALESCE((SELECT sum(quantity) FROM billing_events
                 WHERE sandbox_id = ${id} AND size_class = 'storage'
                   AND ts >= ${iso(boundary)}::timestamptz), 0)::numeric AS raw` as any;
  expect(Number(totals.seg)).toBe(Number(totals.raw));
});

// ── fleet readiness: the evidence must outlive the thing that erases it ──────

/**
 * A settlement made by a control plane that predates the segment writer: raw
 * uptime rows land, the watermark advances, and NO segment covers the instant
 * those rows carry. Exactly what an older process in `dual` produces.
 */
async function oldWriterSettlement(id: string, at: Date, opts: { terminal?: boolean } = {}): Promise<void> {
  await pg!`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${`bill_oldcp_${id}_${at.getTime()}`}, ${ORG}, ${id}, ${USER}, 'sandbox.uptime', 'cpu',
            NULL, 120, 10, ${iso(at)}::timestamptz)`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = ${iso(at)}::timestamptz,
                   storage_billed_through = ${iso(at)}::timestamptz,
                   updated_at = now()
                   ${opts.terminal ? pg!`, finalized_at = now()` : pg!``}
             WHERE sandbox_id = ${id}`;
}

const blockerCodes = async () => (await cutoverBlockers()).map((b) => b.code);
/** This suite's OWN evidence — a fleet-wide count would be satisfied by anything. */
const myUncovered = async (id: string) => (await uncoveredMeteredRows(undefined, { sandboxIds: [id] })).count;

dbTest('an old control plane settling is still detectable after a newer settlement overwrites the stamp', async () => {
  await clearBoundary();
  const id = sbxId('overwrite');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                          // healthy: segments exist, stamp set

  expect(await myUncovered(id)).toBe(0);         // clean to start with

  // An older process settles this sandbox.
  await oldWriterSettlement(id, new Date());
  expect(await myUncovered(id)).toBeGreaterThan(0);
  expect(await blockerCodes()).toContain('writer_not_upgraded');

  // Now a HEALTHY settlement lands on the same watermark and rewrites the stamp.
  // seg_writer_at is one mutable column; after this the row looks perfectly
  // upgraded, which is why the stamp alone cannot be the gate.
  //
  // NOT ageBack() here, deliberately. Aging would push the watermark BACKWARD
  // past the orphaned row, which a real watermark never does, and the next
  // segment would then legitimately span that row and hide the defect. In
  // production the next settlement starts exactly WHERE the old writer left the
  // watermark, so its segment begins at the orphan's own instant -- which is why
  // the coverage test is strict on started_at. A real second of wall-clock keeps
  // the fixture honest.
  await new Promise((r) => setTimeout(r, 1100));
  await sampleUptime();
  const [wm] = await pg!`SELECT updated_at, seg_writer_at FROM sandbox_billing_watermark
                          WHERE sandbox_id = ${id}` as any;
  expect(wm.seg_writer_at).not.toBeNull();
  expect(new Date(wm.updated_at).getTime())
    .toBeLessThanOrEqual(new Date(wm.seg_writer_at).getTime() + 5000);

  // The append-only evidence is still there, so the cutover still refuses --
  // asserted against THIS sandbox's own rows, because a fleet-wide blocker
  // would be satisfied by any unrelated activity and the test would pass
  // whether or not the check actually survives the overwrite.
  expect(await myUncovered(id)).toBeGreaterThan(0);
  expect(await blockerCodes()).toContain('writer_not_upgraded');
});

dbTest('an old control plane DELETING a sandbox is not excluded from the readiness check', async () => {
  await clearBoundary();
  const id = sbxId('finalized');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();

  // A terminal flush from an older process: rows land, finalized_at is stamped.
  // Any check scoped to `finalized_at IS NULL` drops this row entirely -- and
  // the delete path is the one MOST likely to run somewhere other than the
  // sampler leader, so that exclusion hides the likeliest offender.
  await oldWriterSettlement(id, new Date(), { terminal: true });
  const [wm] = await pg!`SELECT finalized_at FROM sandbox_billing_watermark
                          WHERE sandbox_id = ${id}` as any;
  expect(wm.finalized_at).not.toBeNull();        // the row a live-only check drops
  expect(await myUncovered(id)).toBeGreaterThan(0);
  expect(await blockerCodes()).toContain('writer_not_upgraded');
});

// ── the boundary vs the locks around it ─────────────────────────────────────

dbTest('THE CUTOVER MID-FLUSH: a boundary committing while the flush waits for the watermark row still cuts', async () => {
  // The flush reads the boundary from the database, which removes staleness but
  // not ORDERING: read before the watermark's FOR UPDATE, it is a read from
  // before the lock. A cutover committing in that gap hands this settlement
  // boundaryMs = null, and it then WINS its claim -- so it extends a segment
  // straight across C and the minute below C is counted as raw rows AND inside
  // the segment. Only the boundary's lead time made the window narrow.
  await clearBoundary();
  const id = sbxId('lockread');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                          // compute + storage open, no boundary
  expect((await segsFor(id)).filter((s: any) => s.ended_at === null).length).toBe(2);

  await ageBack(id, 60);                         // a minute of unsettled wall-clock
  const open = (await segsFor(id)).filter((s: any) => s.ended_at === null);
  const lastSettled = Math.max(...open.map((s: any) => new Date(s.settled_through).getTime()));
  // C lands between what the open segments last settled and where this flush
  // ends, so the settlement genuinely crosses it.
  const boundary = new Date(lastSettled + 1000);
  expect(boundary.getTime()).toBeLessThan(Date.now());

  const holder = holdOnAnotherConnection((t) =>
    t`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id = ${id} FOR UPDATE`);
  let flush: Promise<any>;
  let straddlingBefore = 0;
  try {
    await holder.taken;
    const spec: Spec = { sandboxId: id, orgId: ORG, userId: USER, cpu: 2, ramMb: 2048, diskGb: 8 };
    flush = finalizeInterval({ spec, endAt: new Date(), computeUntil: true, terminal: false });
    flush.catch(() => {});                       // never an unhandled rejection while racing
    // It is parked on the row lock, which is the only reason this is a race at all.
    expect(await Promise.race([flush.then(() => 'finished'), sleep(400).then(() => 'blocked')]))
      .toBe('blocked');
    // ... and THIS is the cutover committing in the gap.
    await plantBoundaryUnseen(boundary);
    // verifyCutover counts the whole shared database; what matters is only what
    // this flush adds to it.
    straddlingBefore = (await pg!`SELECT count(*)::int AS n FROM billing_usage_segments
      WHERE settled_through >= ${boundary} AND started_at < ${boundary} AND settle_count > 1`)[0]!.n;
    expect(compactReadFrom()).toBeNull();        // never via the cache: the row is the source
  } finally {
    holder.release();
    await holder.held;
    await holder.end();
  }

  const res = await flush!;
  expect(res.billed).toBe(true);                 // it really did settle an interval

  const after = await segsFor(id);
  const spanning = after.filter((s: any) =>
    new Date(s.settled_through).getTime() >= boundary.getTime()
    && new Date(s.started_at).getTime() < boundary.getTime()
    && Number(s.settle_count) > 1);
  expect(spanning).toEqual([]);
  expect(after.some((s: any) => s.close_reason === 'cutover')).toBe(true);
  await loadConfig();
  expect((await verifyCutover()).straddling).toBe(straddlingBefore);
});

dbTest("write_mode='events' is refused against a boundary this process has not seen yet", async () => {
  // The refusal used to be judged from the config cache, so an operator backing
  // the mode out on node B within a refresh tick of node A's cutover walked
  // straight through it -- into the state measured reporting 49.8% of true
  // month-to-date usage while wallets kept being debited.
  await clearBoundary();
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'cutb-int-test');
  await plantBoundaryUnseen(new Date());
  expect(compactReadFrom()).toBeNull();          // the cache really is stale
  try {
    await expect(setConfig(K.BILLING_WRITE_MODE, 'events', 'cutb-int-test'))
      .rejects.toThrow(/is refused while billing\.compact_read_from is set/);
    // and the reset path, which is the likelier half: 'events' is the DEFAULT,
    // so "put the billing config back" lands on it without anyone choosing it.
    await expect(resetConfig(K.BILLING_WRITE_MODE, 'cutb-int-test'))
      .rejects.toThrow(/is refused while billing\.compact_read_from is set/);
    // the mode is untouched by either refusal
    const [row] = await pg!`SELECT value #>> '{}' AS txt FROM app_config
                             WHERE key = ${K.BILLING_WRITE_MODE}` as any;
    expect(String(row?.txt ?? '').replace(/^"|"$/g, '')).toBe('dual');
  } finally {
    await clearBoundary();
    await setConfig(K.BILLING_WRITE_MODE, 'dual', 'cutb-int-test');
  }
});

dbTest('a writer whose config cache is stale still refuses to span the boundary', async () => {
  await clearBoundary();
  const id = sbxId('stalecfg');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();

  // Aged BEFORE the boundary is placed -- see the first case in this file.
  await ageBack(id, 60);
  const open = (await segsFor(id)).filter((s: any) => s.ended_at === null);
  expect(open.length).toBe(2);
  const boundary = new Date(Math.max(...open.map((s: any) => new Date(s.settled_through).getTime())) + 1);

  // The boundary lands in the DATABASE but NOT in this process's config cache --
  // no loadConfig(). That is not a contrived state: loadConfig swallows a failed
  // refresh and keeps the last-known map, so a process with a wedged refresh
  // holds a stale boundary indefinitely and no amount of lead time helps.
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(boundary)}::text), 'cutover:int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  expect(compactReadFrom()).toBeNull();          // the cache really is stale

  await sampleUptime();                          // settles ABOVE a boundary it was never told about

  const after = await segsFor(id);
  const spanning = after.filter((s: any) =>
    new Date(s.settled_through).getTime() >= boundary.getTime()
    && new Date(s.started_at).getTime() < boundary.getTime()
    && Number(s.settle_count) > 1);
  expect(spanning).toEqual([]);
  expect(after.some((s: any) => s.close_reason === 'cutover')).toBe(true);
});

// ── performCutover itself. LAST in the file, deliberately: these run the real
// three-step move, which fences every watermark and closes every open segment in
// the database, so anything after them would be measuring their aftermath.

dbTest('the stamped boundary lands on the millisecond grid, where the writers and the readers agree', async () => {
  // clock_timestamp() renders at MICROSECOND precision. Readers compare C at
  // that precision in SQL; every writer reads it through Date.parse and loses
  // the last three digits. A settlement inside C's own millisecond is then below
  // the boundary for the readers and above it for the planner, which extends a
  // segment across C instead of cutting it -- and its lower half is billed as
  // raw rows and inside the segment both, permanently. At a 60s cadence that is
  // ~1 in 60,000 per sandbox per cutover, which a 700-sandbox fleet reaches.
  //
  // Three moves, because an untruncated stamp lands on the grid by chance about
  // once in a thousand and one sample would flatter a broken stamp.
  for (let i = 0; i < 3; i++) {
    await clearBoundary();
    const res = await performCutover(cutoverActor('int-test'), { force: true });
    // Asserted against the STORED row, and with the timestamp never bound as a
    // parameter: postgres.js rounds a timestamp parameter to the millisecond on
    // its way out, which would make this compare a truncated value against a
    // truncated value and pass no matter what was stamped. `ms` is digits.
    const ms = String(Date.parse(res.boundary));
    const [r] = await pg!`
      SELECT (value #>> '{}')::timestamptz = date_trunc('milliseconds', (value #>> '{}')::timestamptz) AS on_grid,
             (value #>> '{}')::timestamptz = to_timestamp((${ms})::numeric / 1000) AS same_instant
        FROM app_config WHERE key = ${K.COMPACT_READ_FROM}` as any;
    expect(r.on_grid, `boundary ${res.boundary} carries a sub-millisecond part`).toBe(true);
    // The stamped instant and the number every writer compares against must name
    // the SAME instant. This is the property, stated end to end.
    expect(r.same_instant, `Date.parse(${res.boundary}) names a different instant`).toBe(true);
  }
  await clearBoundary();
});

dbTest('a cutover cannot run while another writer holds the billing-config lock', async () => {
  // Without the lock the cutover's preconditions are judged from the config
  // cache and the move runs anyway: two operators (or one impatient one, twice)
  // both pass `already_set`, and the second closes the segments the first opened
  // above its boundary and stamps a boundary below their settled_through --
  // exactly the straddle verifyCutover exists to make impossible. The same lock
  // is held by every billing.write_mode write, so a mode change cannot land
  // between the blocker check and the stamp either.
  await clearBoundary();
  const holder = holdOnAnotherConnection((t) =>
    t`SELECT pg_advisory_xact_lock(hashtext('billing-config'))`);
  let run: Promise<any>;
  try {
    await holder.taken;
    run = performCutover(cutoverActor('int-test'), { force: true });
    run.catch(() => {});
    expect(await Promise.race([run.then(() => 'finished'), sleep(600).then(() => 'blocked')]),
      'the cutover must queue behind the billing-config lock, not run alongside it').toBe('blocked');
  } finally {
    holder.release();
    await holder.held;
    await holder.end();
  }
  // ... and it completes as soon as the lock is free, rather than erroring out.
  const res = await run!;
  expect(Date.parse(res.boundary)).toBeGreaterThan(Date.now());   // still placed ahead
  expect((await verifyCutover()).straddling).toBe(0);

  // A SECOND cutover is refused from the ROW, not from the cache. Holding the
  // lock is only half of serializing: the loser of a race passed its cached
  // `already_set` check before it ever queued, so the boundary it finds on
  // arrival is the only honest answer. Reproduced by leaving the cache
  // deliberately behind the row, exactly as a 20-second refresh window does.
  //
  // `force` deliberately does NOT get past this one: it accepts the blockers the
  // operator was shown, and this boundary appeared after they were shown. (The
  // suite must force here for an unrelated reason -- its own fixtures leave
  // readiness blockers standing -- which is exactly the case worth pinning.)
  await clearBoundary();
  await plantBoundaryUnseen(new Date());
  expect(compactReadFrom()).toBeNull();
  await expect(performCutover(cutoverActor('int-test'), { force: true })).rejects.toThrow(/already_set/);
  await clearBoundary();
});

dbTest('a mode change that COMMITS FIRST stops the cutover, even though the lock never interleaved', async () => {
  await clearBoundary();
  const id = sbxId('modeorder');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();

  // THE ORDERING THE LOCK DOES NOT PREVENT. Both writers take the same advisory
  // lock, so they cannot interleave -- but a switch to 'events' can simply take
  // it FIRST, commit, and release. The cutover then takes the lock, finds the
  // boundary exactly where its pre-flight saw it, and (before this fix) stamped
  // one onto a fleet that had stopped writing segments: readers honour the
  // boundary, nothing writes the segments above it, and usage there is counted
  // by neither side while wallets are still debited.
  //
  // Written straight to the row and NOT through loadConfig, because that is the
  // state a second process leaves behind: committed in the database, not yet in
  // this process's cache. The pre-flight reads the cache and still sees 'dual'.
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.BILLING_WRITE_MODE}, to_jsonb('events'::text), 'int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  expect(billingSinks().mode, 'the cache must still say dual, or this proves nothing').toBe('dual');

  // force:true so the PRE-FLIGHT blockers are out of the way and what is left is
  // the under-lock check alone. That is the isolation this test needs, and it
  // doubles as the statement that force does NOT reach past the lock: an
  // operator who accepts the blockers they were shown has not thereby accepted a
  // mode change that committed afterwards.
  await expect(performCutover(cutoverActor('int-test'), { force: true }))
    .rejects.toThrow(/write_mode is 'events'/);

  // Refused means refused: nothing stamped.
  const [row] = await pg!`SELECT 1 AS n FROM app_config WHERE key = ${K.COMPACT_READ_FROM}` as any;
  expect(row).toBeUndefined();

  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.BILLING_WRITE_MODE}, to_jsonb('dual'::text), 'int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
});
