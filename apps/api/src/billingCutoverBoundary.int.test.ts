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
import { setConfig, loadConfig, K } from './config';
import { sampleUptime } from './billing';
import { finalizeInterval, type Spec } from './billingFinalize';
import { verifyCutover, cutoverBlockers, uncoveredMeteredRows } from './billingCutover';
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
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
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

const segsFor = (id: string) => pg!`
  SELECT id, bill_state, started_at, ended_at, settled_through, close_reason,
         storage_gib_secs, cpu_secs, billed_secs, settle_count
    FROM billing_usage_segments WHERE sandbox_id = ${id} ORDER BY segment_version` as any;

dbTest('a settlement above the boundary never extends a segment from below it', async () => {
  const id = sbxId('span');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                        // opens compute + storage below C

  const open = (await segsFor(id)).filter((s: any) => s.ended_at === null);
  expect(open.length).toBe(2);
  const boundary = new Date(Math.max(...open.map((s: any) => new Date(s.settled_through).getTime())) + 1);
  await setBoundary(boundary);

  await ageBack(id, 60);                        // a further minute of wall-clock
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

  await ageBack(id, 60);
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

dbTest('a writer whose config cache is stale still refuses to span the boundary', async () => {
  await clearBoundary();
  const id = sbxId('stalecfg');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();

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

  await ageBack(id, 60);
  await sampleUptime();                          // settles ABOVE a boundary it was never told about

  const after = await segsFor(id);
  const spanning = after.filter((s: any) =>
    new Date(s.settled_through).getTime() >= boundary.getTime()
    && new Date(s.started_at).getTime() < boundary.getTime()
    && Number(s.settle_count) > 1);
  expect(spanning).toEqual([]);
  expect(after.some((s: any) => s.close_reason === 'cutover')).toBe(true);
});
