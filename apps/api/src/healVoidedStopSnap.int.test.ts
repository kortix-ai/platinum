// Migration 0048 heals the sandboxes this PR's bug already voided — and must not
// touch the ones the freshness fence is correctly protecting.
//
// The fix in api/hosts.ts is forward-only on its own: it stops the NEXT box being
// voided and leaves the six already voided permanently unstartable (/start answers
// 503 relocation_snapshot_unavailable for ever, because mustRelocate && !refsFresh
// and nothing moves snap_refs_uploaded_at forward again for a stopped box). 0048
// is the backward half.
//
// The hazard this file exists to pin is the OPPOSITE mistake. stopped_at >
// snap_refs_uploaded_at has two causes that are indistinguishable from the pair of
// timestamps alone:
//
//   (a) a failed start restamped a fence over an INTACT snapshot   -> repair
//   (b) the box really stopped again and the upload never landed   -> DO NOT TOUCH
//
// Marking (b) fresh restores pre-stop RAM against a newer disk — the corruption
// the fence exists to prevent, and strictly worse than a box that stays stuck. So
// the assertions below are symmetric: one row that must move, and three that must
// not, each carrying exactly one disqualifying fact.
//
// It runs the migration FILE, not a copy of its SQL. A transcribed predicate would
// let the test and the shipped statement drift, and drift in a repair migration is
// the failure this whole file is about.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

const MIGRATION = join(import.meta.dir, '../drizzle/migrations/0048_heal_failed_start_voided_stop_snaps.sql');

// The literal the host writes and isGuestIpConflict() matches (buildRetry.ts:169).
const REFUSAL = 'resume sbx_x: guest IP 10.42.1.5 is already reserved on this host '
  + '(live hypervisor or in-flight allocation) — refusing to double-allocate';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
let hostId = '';
const sbxIds: string[] = [];
const cmdIds: string[] = [];
const evtIds: string[] = [];

/** A timestamp `agoMs` in the past. Relative, so the fixtures never age out. */
const T = (agoMs: number) => new Date(Date.now() - agoMs);

/**
 * A stopped sandbox holding a complete off-host stop-snap.
 *
 * `uploadedAt` is when the snap-refs POST landed; `stoppedAt` is what the row
 * currently claims. The incident makes stoppedAt LATER than uploadedAt (the
 * failed start's NOW()), which is what voids the snapshot.
 */
async function stoppedBox(o: {
  uploadedAt: Date; stoppedAt: Date; error?: string | null;
}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes
               SET stopped_at            = ${o.stoppedAt},
                   snap_refs_uploaded_at = ${o.uploadedAt},
                   snap_refs_bucket      = 'platinum-production',
                   snap_refs_rootfs_key  = ${`prod/vms/${id}/rootfs.manifest`},
                   snap_refs_rootfs_size = 21474836480,
                   snap_refs_mem_key     = ${`prod/vms/${id}/memory.manifest`},
                   snap_refs_mem_size    = 4294967296,
                   snap_refs_sidecar_key = ${`prod/vms/${id}/sidecar.tar`},
                   internal_ip           = '10.42.1.5',
                   error_message         = ${o.error === undefined ? REFUSAL : o.error}
             WHERE id = ${id}`;
  return id;
}

async function cmd(sandboxId: string, op: string, status: string, finishedAt: Date, errorMessage?: string) {
  const id = `cmd_t_${process.pid}_${cmdIds.length}_${Date.now().toString(36)}`;
  cmdIds.push(id);
  await pg!`INSERT INTO host_commands
              (id, host_id, sandbox_id, op, payload, status, created_at, finished_at, error_message, max_attempts)
            VALUES (${id}, ${hostId}, ${sandboxId}, ${op}, '{}'::jsonb, ${status},
                    ${finishedAt}, ${finishedAt}, ${errorMessage ?? null}, 1)`;
}

async function event(sandboxId: string, kind: string, ts: Date) {
  const id = `evt_t_${process.pid}_${evtIds.length}_${Date.now().toString(36)}`;
  evtIds.push(id);
  await pg!`INSERT INTO host_events (id, ts, host_id, sandbox_id, kind, severity, message)
            VALUES (${id}, ${ts}, ${hostId}, ${sandboxId}, ${kind}, 'warn',
                    'sandbox stopped WITHOUT a snapshot — cannot resume')`;
}

const row = async (id: string) =>
  (await pg!`SELECT stopped_at, snap_refs_uploaded_at FROM sandboxes WHERE id = ${id}`)[0] as
    { stopped_at: Date; snap_refs_uploaded_at: Date };

/**
 * Runs 0048 exactly as the migrator does, and returns WHICH OF THESE FIXTURES it
 * moved.
 *
 * Deliberately not the statement's own row count. This is a shared dev DB and the
 * repair is fleet-wide by design, so an ambient row left by a crashed suite (or a
 * real voided sandbox, if someone points DATABASE_URL somewhere with one) would
 * make a global count flaky — and flaky in the direction of "the guard tests stop
 * meaning anything". Comparing the fixtures' own stopped_at before and after keeps
 * the narrowness claim exact and makes it independent of what else is in the table.
 */
async function runMigrationOver(ids: string[]): Promise<string[]> {
  const before = new Map<string, number>();
  for (const id of ids) before.set(id, (await row(id)).stopped_at.getTime());
  await pg!.unsafe(readFileSync(MIGRATION, 'utf8'));
  const moved: string[] = [];
  for (const id of ids) if ((await row(id)).stopped_at.getTime() !== before.get(id)) moved.push(id);
  return moved;
}

/** The predicate /start and /resume actually apply (refsFresh, api/sandboxes.ts). */
const refsFresh = (r: { stopped_at: Date; snap_refs_uploaded_at: Date }) =>
  r.snap_refs_uploaded_at.getTime() >= r.stopped_at.getTime();

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of evtIds) await pg`DELETE FROM host_events WHERE id = ${id}`;
  for (const id of cmdIds) await pg`DELETE FROM host_commands WHERE id = ${id}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM hosts     WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('migration 0048 — heal the stop-snaps a failed start voided', () => {
  dbTest('heals a voided row, and leaves three protected ones alone — in ONE run', async () => {
    // ── (1) THE VICTIM. Prod shape, sbx_01KZB7DTTQEW18DR841EM6P719: stopped and
    // snapshotted at T, then 2 h 26 m later a start the host refused for a
    // duplicate guest IP restamped stopped_at to its own NOW(). The refusal is
    // issued before the resume begins, so nothing ran and nothing moved.
    const uploaded = T(3 * 3600_000);
    const voidedAt = T(1 * 3600_000);
    const victim = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(victim, 'sandbox.stop', 'done', new Date(uploaded.getTime() - 47_000));
    // Measured lag between the refusal finishing and the stamp it left: 28-34 ms
    // on all six prod rows. 30 ms here is that, not a round number.
    await cmd(victim, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);

    // ── (2) CASE (b): A GENUINELY LATE UPLOAD. Same timestamp shape, but the box
    // really did stop again after this snapshot was taken and that stop's upload
    // never landed. Its refs describe PRE-stop memory. This is the row the fence
    // exists for, and the repair must not go near it.
    const lateUpload = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(lateUpload, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);
    await cmd(lateUpload, 'sandbox.stop', 'done', new Date(uploaded.getTime() + 60_000));

    // ── (3) THE GUEST RAN AFTER THE SNAPSHOT. A successful start between the
    // upload and the refusal means the snapshot is no longer the box's latest
    // state, whatever the timestamps say.
    const ranSince = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(ranSince, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);
    await cmd(ranSince, 'sandbox.start', 'done', new Date(uploaded.getTime() + 90_000));

    // ── (4) THE HOST SAID THE SNAPSHOT IS NOT THERE. Prod shape,
    // sbx_01KZEBV7A6XC0DKK6B7HR6ZFB3: snap-refs recorded, then 5.3 s later the
    // host reported stop_without_snapshot ("the VM could not be paused"). Its
    // error_message was later overwritten by the refusal, so the columns alone
    // read exactly like the victim.
    const contradicted = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(contradicted, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);
    await event(contradicted, 'stop_without_snapshot', new Date(uploaded.getTime() + 5_299));

    // BEFORE: all four read stale, so all four answer 503 on /start.
    for (const id of [victim, lateUpload, ranSince, contradicted]) {
      expect(refsFresh(await row(id))).toBe(false);
    }

    // Exactly one of the four moves. Run the blanket repair instead of this
    // predicate and all four move — which is the whole point of the three below.
    expect(await runMigrationOver([victim, lateUpload, ranSince, contradicted]))
      .toEqual([victim]);

    // AFTER: the victim's fence is back on its own snapshot — /start relocates.
    const healed = await row(victim);
    expect(healed.stopped_at.getTime()).toBe(healed.snap_refs_uploaded_at.getTime());
    expect(refsFresh(healed)).toBe(true);

    // AFTER: the three protected rows are byte-identical, still refusing to start.
    for (const id of [lateUpload, ranSince, contradicted]) {
      const r = await row(id);
      expect(r.stopped_at.getTime()).toBe(voidedAt.getTime());
      expect(refsFresh(r)).toBe(false);
    }
  });

  dbTest('heals a victim whose stopped_at has DRIFTED HOURS past the refusal', async () => {
    // The regression that made the first version of this predicate miss the one
    // sandbox it was written for. A 5 s window between the refusal and the stamp
    // is only true while nothing else restamps the row — and something does. The
    // owner retries, /start flips the row to 'starting' and 503s out of the
    // relocation branch without enqueueing anything, and reconcileStuckTransitions
    // reads that stale FAILED start as the driving command and converges the row
    // with a raw `stopped_at = NOW()`. Every retry walks the fence further from
    // the refusal that caused it.
    //
    // Prod, sbx_01KZB7DTTQEW18DR841EM6P719 at 2026-08-15 01:5x UTC: refusal at
    // 11:57:43.633, stopped_at 00:41:23.112446 — a 12 h 43 m gap, 9000x the old
    // window. The row is no less repairable for having been restamped: the
    // refusal still ran before any resume, so the guest still never ran.
    const uploaded = T(26 * 3600_000);
    const refusedAt = T(14 * 3600_000);   // the start the host refused
    const driftedAt = T(1 * 3600_000);    // where the retries have since walked it
    const drifted = await stoppedBox({ uploadedAt: uploaded, stoppedAt: driftedAt });
    await cmd(drifted, 'sandbox.stop', 'done', new Date(uploaded.getTime() - 47_000));
    await cmd(drifted, 'sandbox.start', 'failed', refusedAt, REFUSAL);

    expect(refsFresh(await row(drifted))).toBe(false);
    expect(await runMigrationOver([drifted])).toEqual([drifted]);

    const healed = await row(drifted);
    expect(healed.stopped_at.getTime()).toBe(healed.snap_refs_uploaded_at.getTime());
    expect(refsFresh(healed)).toBe(true);
  });

  dbTest('declines a refusal that PREDATES the snapshot — the stamp cannot be its doing', async () => {
    // The bound that replaced the 5 s window is not open-ended: the refusal must
    // finish AFTER snap_refs_uploaded_at. A refusal older than the snapshot is
    // evidence about a previous life of this box — the box was snapshotted since,
    // so whatever moved stopped_at afterwards is unexplained, and unexplained is
    // exactly case (b). Without this half the clause would degenerate into "this
    // box was refused at some point in the last 7 days", which every one of these
    // rows satisfies forever.
    const uploaded = T(4 * 3600_000);
    const voidedAt = T(1 * 3600_000);
    const stalePriorRefusal = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(stalePriorRefusal, 'sandbox.start', 'failed',
      new Date(uploaded.getTime() - 60_000), REFUSAL);

    expect(await runMigrationOver([stalePriorRefusal])).toEqual([]);
    expect((await row(stalePriorRefusal)).stopped_at.getTime()).toBe(voidedAt.getTime());
  });

  dbTest('is idempotent: a second run matches nothing and moves nothing', async () => {
    // Deploys re-run migrations, and this one is a data repair rather than DDL —
    // a second pass that walked a fence forward again would re-create the bug.
    const uploaded = T(5 * 3600_000);
    const voidedAt = T(4 * 3600_000);
    const id = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(id, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);

    expect(await runMigrationOver([id])).toEqual([id]);
    expect((await row(id)).stopped_at.getTime()).toBe(uploaded.getTime());

    expect(await runMigrationOver([id])).toEqual([]);
    expect((await row(id)).stopped_at.getTime()).toBe(uploaded.getTime());
  });

  dbTest('never touches a row whose fence is already correct', async () => {
    // The 740 of 746 prod rows that are fine. `stopped_at > snap_refs_uploaded_at`
    // is the entry condition, so an equal or earlier stamp must be inert — including
    // the exact equality this migration itself writes.
    const uploaded = T(2 * 3600_000);
    const fresh = await stoppedBox({ uploadedAt: uploaded, stoppedAt: new Date(uploaded.getTime() - 30_000) });
    const exact = await stoppedBox({ uploadedAt: uploaded, stoppedAt: uploaded });
    for (const id of [fresh, exact]) {
      await cmd(id, 'sandbox.start', 'failed', new Date(uploaded.getTime() - 30), REFUSAL);
    }
    expect(await runMigrationOver([fresh, exact])).toEqual([]);
  });

  dbTest('an incomplete snap-ref set is never revived', async () => {
    // hosts.ts §snap-refs `cleared: true` NULLs every pointer when a stop degrades
    // to disk-only, precisely so stale RAM cannot be restored. A repair that put a
    // fence back over a half-set of pointers would undo that.
    const uploaded = T(6 * 3600_000);
    const voidedAt = T(5 * 3600_000);
    const id = await stoppedBox({ uploadedAt: uploaded, stoppedAt: voidedAt });
    await cmd(id, 'sandbox.start', 'failed', new Date(voidedAt.getTime() - 30), REFUSAL);
    await pg!`UPDATE sandboxes SET snap_refs_mem_key = NULL, snap_refs_mem_size = NULL WHERE id = ${id}`;

    expect(await runMigrationOver([id])).toEqual([]);
    expect((await row(id)).stopped_at.getTime()).toBe(voidedAt.getTime());
  });
});
