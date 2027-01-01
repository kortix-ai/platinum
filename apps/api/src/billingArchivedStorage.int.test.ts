// ARCHIVED SANDBOXES PAY FOR THEIR DISK.
//
// An archived rootfs has left host NVMe for object storage, and the sampler used
// to stop at the archive: the box was billed $0 for as long as it stayed
// archived, and its stopped storage segment was left open for ever. Archived
// boxes are now billed on their logical disk_gb at the archived storage price,
// settled every ARCHIVED_SETTLE_SECS, from the instant they became archived.
import { expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { sandboxesRoute } from './api/sandboxes';
import { ARCHIVED_SETTLE_SECS } from './billingMeter';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbControl } from './db/client';

const ACTOR = 'billingArchivedStorage.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.BILL_STORAGE,
                  K.BILLING_ENFORCED] as const;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  // dual: rows AND segments, so one run proves both; enforcement off so no money moves.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.STORAGE_PRICE, 72);
  __setPolicyForTest(K.ARCHIVED_STORAGE_PRICE, 36);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 86_400);
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});

// The real sandbox routes, as the org itself.
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'usr_archived_storage', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

/** A 10 GB sandbox in `state` whose watermarks sit `behindSecs` in the past. */
async function seed(state: string, behindSecs: number, hostId: string | null = null): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = 2, ram_mb = 2048, disk_gb = 10,
                                 started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

const rows = (id: string) => pg!`
  SELECT size_class, storage_tier, quantity::float8 AS q, unit_price_micros::int AS p
    FROM billing_events WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' ORDER BY ts`;

const segments = (id: string) => pg!`
  SELECT bill_state, storage_price_micros::int AS p, ended_at, close_reason
    FROM billing_usage_segments WHERE sandbox_id = ${id} ORDER BY started_at`;

dbTest('an archived box is billed for its disk at the archived price, from when it was archived', async () => {
  // Archived 2 minutes ago, after a watermark that froze an hour ago.
  const id = await seed('archived', 3600);
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '120 seconds' WHERE id = ${id}`;

  await sampleUptime(undefined, { sandboxId: id });

  const r = await rows(id);
  expect(r.map((x: any) => x.size_class), 'storage only: an archived box runs no compute').toEqual(['storage']);
  expect(r[0].storage_tier).toBe('archive');
  expect(r[0].p).toBe(36);
  const secs = Number(r[0].q) / 10;
  expect(secs, 'billed from the archive instant, not the frozen watermark').toBeGreaterThanOrEqual(115);
  expect(secs).toBeLessThanOrEqual(125);

  const s = await segments(id);
  expect(s.length).toBe(1);
  expect(s[0].bill_state).toBe('storage');
  expect(s[0].p).toBe(36);
  expect(s[0].ended_at).toBeNull();

  // Settled: it is not picked up again until its cadence comes round.
  await sampleUptime(undefined, { sandboxId: id });
  expect((await rows(id)).length, `not re-settled inside ${ARCHIVED_SETTLE_SECS}s`).toBe(1);
});

dbTest('hourly cadence: 30 minutes after its last settlement an archived box is left alone; past the hour every second is settled at once', async () => {
  // Archived 3 hours ago, last settled 30 minutes ago.
  const id = await seed('archived', 1800);
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '3 hours' WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  // It was settled every 600 s; that would bill these 30 minutes now.
  expect((await rows(id)).length, 'not a candidate inside the hour').toBe(0);

  // 61 minutes since the last settlement: one settlement bills all of it, at the
  // archived price, none of it forgiven and none of it left for later.
  await pg!`UPDATE sandbox_billing_watermark
               SET storage_billed_through = now() - interval '3660 seconds', billed_through = now() - interval '3660 seconds'
             WHERE sandbox_id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  const r = await rows(id);
  expect(r.length).toBe(1);
  expect(r[0].storage_tier).toBe('archive');
  expect(r[0].p).toBe(36);
  const secs = Number(r[0].q) / 10;
  expect(secs).toBeGreaterThanOrEqual(3655);
  expect(secs).toBeLessThanOrEqual(3670);
  const [wm] = await pg!`SELECT EXTRACT(EPOCH FROM (now() - storage_billed_through))::int AS behind
                           FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(Number(wm.behind), 'the watermark is current after the one settlement').toBeLessThanOrEqual(10);
});

dbTest('archiving closes the stopped storage segment and opens one at the archived price', async () => {
  const id = await seed('stopped', 120);
  await sampleUptime(undefined, { sandboxId: id });
  const before = await segments(id);
  expect(before.length).toBe(1);
  expect(before[0].p).toBe(72);

  // The real path: stopped -> archiving -> archived (the trigger stamps
  // billable_since on the last hop). Then age it past the cadence.
  await pg!`UPDATE sandboxes SET state = 'archiving' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'archived' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '60 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET storage_billed_through = now() - (${ARCHIVED_SETTLE_SECS + 60} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;

  await sampleUptime(undefined, { sandboxId: id });

  const after = await segments(id);
  expect(after.length).toBe(2);
  expect(after[0].p).toBe(72);
  expect(after[0].ended_at, 'the stopped segment no longer dangles').not.toBeNull();
  expect(after[1].p).toBe(36);
  expect(after[1].ended_at).toBeNull();
  const last = (await rows(id)).at(-1) as any;
  expect(last.storage_tier).toBe('archive');
  expect(Number(last.q) / 10).toBeLessThanOrEqual(65);
});

dbTest('auto-deleting an archived box settles its archived tail once, at the archived price', async () => {
  // Archived two minutes ago; the first archived settlement opens the segment.
  const id = await seed('archived', 3600);
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '120 seconds',
                                 stopped_at = now() - interval '2 days', auto_delete_days = 1 WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  // Five minutes since that settlement, inside the cadence: shift the whole
  // timeline back, exactly as a real cycle would leave it.
  await pg!`UPDATE sandboxes SET billable_since = billable_since - interval '300 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET storage_billed_through = storage_billed_through - interval '300 seconds' WHERE sandbox_id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - interval '300 seconds',
                   settled_through = settled_through - interval '300 seconds'
             WHERE sandbox_id = ${id} AND ended_at IS NULL`;

  const { enforceAutoDelete, closeDeletedWatermarks } = await import('./reconciler');
  await enforceAutoDelete();
  // The close-out and the sampler come round after it and must find nothing owed.
  await closeDeletedWatermarks();
  await sampleUptime(undefined, { sandboxId: id });

  const [wm] = await pg!`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(wm.finalized_at).not.toBeNull();
  const r = await rows(id);
  expect(r.length, 'the archived settlement, then exactly one tail').toBe(2);
  expect(r[1].storage_tier).toBe('archive');
  expect(r[1].p).toBe(36);
  const secs = Number(r[1].q) / 10;
  expect(secs, 'billed to the delete instant').toBeGreaterThanOrEqual(295);
  expect(secs).toBeLessThanOrEqual(310);

  const s = await segments(id);
  expect(s.length).toBe(1);
  expect(s[0].p).toBe(36);
  expect(s[0].ended_at, 'the archived segment is closed by the delete').not.toBeNull();
  expect(s[0].close_reason).toBe('delete');
}, 15000);

/**
 * An archived box, archived 7 minutes ago and last settled 5 minutes ago: the
 * tail since that settlement is ~300 s of archived storage nobody has billed.
 */
async function archivedWithTail(hostId: string | null = null): Promise<string> {
  const id = await seed('archived', 3600, hostId);
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '120 seconds',
                                 stopped_at = now() - interval '2 days' WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  await pg!`UPDATE sandboxes SET billable_since = billable_since - interval '300 seconds' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET storage_billed_through = storage_billed_through - interval '300 seconds' WHERE sandbox_id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - interval '300 seconds',
                   settled_through = settled_through - interval '300 seconds'
             WHERE sandbox_id = ${id} AND ended_at IS NULL`;
  return id;
}

/** The second row is the ~300 s tail, at the archived price. */
async function expectArchivedTail(id: string): Promise<void> {
  const r = await rows(id);
  expect(r.length, 'the archived settlement, then exactly one tail').toBe(2);
  expect(r[1].storage_tier).toBe('archive');
  expect(r[1].p).toBe(36);
  const secs = Number(r[1].q) / 10;
  expect(secs, 'billed to the instant it left the archive').toBeGreaterThanOrEqual(295);
  expect(secs).toBeLessThanOrEqual(310);
}

dbTest('a tombstone written outside the delete paths still settles the archived tail', async () => {
  const id = await archivedWithTail();
  // The operator purge's own statement (admin purge-org-storage), which no
  // settlement follows: the close-out is the only thing that sees it.
  await pg!`UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id = ${id} AND deleted_at IS NULL`;

  const { closeDeletedWatermarks } = await import('./reconciler');
  await closeDeletedWatermarks();
  await closeDeletedWatermarks();

  const [wm] = await pg!`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(wm.finalized_at).not.toBeNull();
  await expectArchivedTail(id);
  const s = await segments(id);
  expect(s.length).toBe(1);
  expect(s[0].ended_at).not.toBeNull();
  expect(s[0].close_reason).toBe('delete');
}, 15000);

dbTest('unarchiving settles the archived tail before the box leaves the archive', async () => {
  const id = await archivedWithTail(HOST);
  await pg!`UPDATE sandboxes SET archive_s3_key = 'test/archives/tail.tar.zst' WHERE id = ${id}`;

  // /start enqueues sandbox.unarchive and waits on it; fail it as soon as it
  // appears so the request returns. The settlement is owed by the claim, not
  // by the outcome of the restore.
  const res = app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
  for (let i = 0; i < 200; i++) {
    const [cmd] = await pg!`UPDATE host_commands SET status = 'failed', finished_at = now()
                             WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive' RETURNING id`;
    if (cmd) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  expect((await res).status).toBe(500);

  await expectArchivedTail(id);
  const [wm] = await pg!`SELECT finalized_at, storage_billed_through >= now() - interval '10 seconds' AS current
                           FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(wm.finalized_at, 'still a live sandbox').toBeNull();
  expect(wm.current, 'storage settled through the claim').toBe(true);

  // The unarchive lands: from here the box is stopped storage, floored where
  // it left the restore, so nothing of the tail is billed again.
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  const after = await rows(id);
  expect(after.slice(2).reduce((n: number, x: any) => n + Number(x.q) / 10, 0)).toBeLessThanOrEqual(15);
}, 30000);

dbTest('an unarchive whose tail settlement meets a busy billing-config lock still bills the tail', async () => {
  const id = await archivedWithTail();
  const [claim] = await pg!`
    WITH prev AS (SELECT billable_since FROM sandboxes WHERE id = ${id})
    UPDATE sandboxes SET state = 'unarchiving', lifecycle_claimed_at = now() WHERE id = ${id}
    RETURNING state, lifecycle_claimed_at, (SELECT billable_since FROM prev) AS prev_billable_since`;
  // A config write holds the exclusive generation lock across the first attempt.
  let locked!: () => void, unlock!: () => void;
  const ready = new Promise<void>((r) => { locked = r; });
  const hold = new Promise<void>((r) => { unlock = r; });
  const writer = pg!.begin(async (t) => {
    await t`SELECT pg_advisory_xact_lock(hashtext('billing-config'))`;
    locked();
    await hold;
  });
  await ready;
  setTimeout(() => unlock(), 400);
  const { settleArchivedTail } = await import('./api/sandboxes');
  await settleArchivedTail({ id, orgId: ORG, createdBy: null, cpu: 2, ramMb: 2048, diskGb: 10, metadata: {} } as any, claim);
  await writer;

  // The restore lands and the sampler takes over from the re-stamped floor.
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  await expectArchivedTail(id);
}, 30000);

dbTest('deleting a stopped box bills its storage up to the delete, not up to the stop', async () => {
  // Stopped an hour ago, last sampled 40 s ago.
  const id = await seed('stopped', 40);
  await pg!`UPDATE sandboxes SET stopped_at = now() - interval '1 hour' WHERE id = ${id}`;

  const res = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(res.status).toBe(200);
  const { closeDeletedWatermarks } = await import('./reconciler');
  await closeDeletedWatermarks();

  const r = await rows(id);
  expect(r.map((x: any) => x.size_class), 'storage only: the guest was not running').toEqual(['storage']);
  expect(r[0].storage_tier).toBe('local-nvme');
  expect(r[0].p).toBe(72);
  const secs = Number(r[0].q) / 10;
  expect(secs).toBeGreaterThanOrEqual(38);
  expect(secs).toBeLessThanOrEqual(50);
}, 15000);

dbTest('a storage segment parked in failed-start or archiving is closed, never billed', async () => {
  const ids: string[] = [];
  for (const state of ['failed-start', 'archiving']) {
    const id = await seed('stopped', 120);
    await sampleUptime(undefined, { sandboxId: id });
    // Parked two hours ago, in a state the sampler does not bill.
    await pg!`UPDATE sandboxes SET state = ${state} WHERE id = ${id}`;
    await pg!`UPDATE billing_usage_segments
                 SET started_at = started_at - interval '2 hours',
                     settled_through = settled_through - interval '2 hours'
               WHERE sandbox_id = ${id} AND ended_at IS NULL`;
    ids.push(id);
  }

  const { closeParkedSegments } = await import('./reconciler');
  expect(await closeParkedSegments(ids)).toBe(2);
  await sampleUptime(undefined, { sandboxId: ids[0] });
  await sampleUptime(undefined, { sandboxId: ids[1] });

  for (const id of ids) {
    const s = await segments(id);
    expect(s.length).toBe(1);
    expect(s[0].ended_at, 'the parked segment no longer dangles').not.toBeNull();
    expect(s[0].close_reason).toBe('park');
    expect((await rows(id)).length, 'closed, not billed').toBe(1);
    const [wm] = await pg!`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    expect(wm.finalized_at, 'still a live sandbox').toBeNull();
  }
});

/** A box with one open storage segment, settled `hoursBack` hours ago, now in `state`. */
async function parkedAt(state: string, hoursBack: number): Promise<string> {
  const id = await seed('stopped', 120);
  await sampleUptime(undefined, { sandboxId: id });
  await pg!`UPDATE sandboxes SET state = ${state} WHERE id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - (${hoursBack} || ' hours')::interval,
                   settled_through = settled_through - (${hoursBack} || ' hours')::interval
             WHERE sandbox_id = ${id} AND ended_at IS NULL`;
  return id;
}

dbTest('only a box parked past the close age loses its open segment: billed states and a fresh park keep theirs', async () => {
  const parked = await parkedAt('failed-start', 2);
  const fresh = await parkedAt('failed-start', 0);
  const stopped = await parkedAt('stopped', 2);
  const archived = await parkedAt('archived', 2);

  const { closeParkedSegments } = await import('./reconciler');
  expect(await closeParkedSegments([parked, fresh, stopped, archived])).toBe(1);

  expect((await segments(parked))[0].close_reason).toBe('park');
  for (const id of [fresh, stopped, archived]) {
    expect((await segments(id))[0].ended_at, `${id} is not parked past the close age`).toBeNull();
  }
});

dbTest('with no parked box in scope, the parked-segment pass reads no segment and opens no transaction', async () => {
  // The prod shape: every live box in a billed state, each with an open segment.
  // The one-statement version walked all of them (73,182 on prod, 3.7 s) to find
  // nothing; with this change reverted the pass opens its transaction and sends
  // the segment probe, and this test fails.
  const ids = [await parkedAt('stopped', 2), await parkedAt('archived', 2)];
  const dialect = new PgDialect(), texts: string[] = [];
  const realExecute = dbControl.execute.bind(dbControl);
  const realTx = dbControl.transaction.bind(dbControl);
  let transactions = 0;
  const ex = spyOn(dbControl, 'execute').mockImplementation(((q: any) => {
    texts.push(dialect.sqlToQuery(q).sql); return realExecute(q);
  }) as any);
  const tx = spyOn(dbControl, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => {
    transactions++; return realTx(fn, ...rest);
  }) as any);
  try {
    const { closeParkedSegments } = await import('./reconciler');
    expect(await closeParkedSegments(ids)).toBe(0);
  } finally { ex.mockRestore(); tx.mockRestore(); }

  expect(transactions, 'no parked box: nothing to lock or close').toBe(0);
  expect(texts.some((t) => t.includes('billing_usage_segments')), texts.join('\n')).toBe(false);
  for (const id of ids) expect((await segments(id))[0].ended_at).toBeNull();
});
