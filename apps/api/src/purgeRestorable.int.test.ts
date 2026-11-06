// The 30-day purge must not outrun recovery.
//
// THE INCIDENT (2026-08-12 09:31:34 UTC). The reconciler's stuck-starting
// reaper tombstoned sbx_01KZP370WDB8DGYNAQM1B875VR — a live customer sandbox
// with 14 clean start/stop cycles, 9 completed backups over two days, parked by
// its owner 88 minutes earlier — with cause 'reconcile: stuck starting, guest
// dead'. It was still holding a COMPLETED 4.87 GB backup, and the object was
// verified present in S3 the next day. That row is recoverable: one call to
// POST /v1/sandboxes/:id/restore-from-backup puts it back.
//
// It is recoverable UNTIL the reconciler's 30-day purge reaps the object. The
// purge's predicate was `deleted_at < NOW() - INTERVAL '30 days'` and nothing
// else — it never looked at backup_s3_key. Measured read-only on prod
// 2026-08-13: six sandboxes had been destroyed this way in the twelve days the
// deletion ledger has existed, the soonest 20 days from permanent loss and none
// yet past 30. At the deadline a recoverable incident silently becomes an
// unrecoverable one.
//
// So a tombstone the PLATFORM wrote keeps its objects for 90 days instead of 30
// — and only that. Everything below pins the shape of the exemption, because an
// exemption that is too WIDE is an unbounded storage leak and one that is too
// NARROW loses the data it was written for.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { sql as sqlExpr } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { purgeSoftDeletedSandboxes } from './reconciler';
import { RESTORABLE } from './destruction';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '';
const made: string[] = [];

/** A sandbox holding a completed backup, tombstoned `ageDays` ago by either the
 *  platform (`cause`) or its owner (cause = null).
 *
 *  The tombstone is written as a real UPDATE of deleted_at, never as an INSERT:
 *  sandbox_deletions is populated by a TRIGGER on the NULL → NOT NULL edge
 *  (migration 0038), so a fixture that inserts the row pre-deleted would leave
 *  no ledger row and would test a predicate against data production never
 *  produces. */
async function tombstoned(
  o: { ageDays: number; cause: string | null; backup?: 'completed' | 'pending' | null; archive?: boolean; prevState?: string },
): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.prevState ?? 'stopped' });
  made.push(id);
  const bk = o.backup === undefined ? 'completed' : o.backup;
  await pg!`UPDATE sandboxes
               SET backup_state   = ${bk},
                   backup_s3_key  = ${bk ? `prod/backups/${id}.tar.zst` : null},
                   backup_size_bytes = ${bk ? 4_870_000_000 : null},
                   archive_s3_key = ${o.archive ? `prod/archives/${id}.tar.zst` : null},
                   error_message  = ${o.cause}
             WHERE id = ${id}`;
  // The state the row was in when it died is what the ledger freezes as
  // prev_state, and the archived-retention exclusion keys off it.
  await pg!`UPDATE sandboxes SET state = ${o.prevState ?? 'failed-start'} WHERE id = ${id}`;
  await pg!`UPDATE sandboxes
               SET deleted_at = now() - make_interval(days => ${o.ageDays}), state = 'deleted'
             WHERE id = ${id}`;
  return id;
}

const alive = async (id: string) =>
  ((await pg!`SELECT 1 FROM sandboxes WHERE id = ${id}`) as any[]).length === 1;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of made) {
    await pg`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (orgId) await cleanupOrg(pg, orgId);
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

describe('the 30-day purge and the system-destroyed exemption', () => {
  dbTest('THE INCIDENT: a system-destroyed sandbox with a completed backup survives day 30', async () => {
    // Verbatim shape of sbx_01KZP370WDB8DGYNAQM1B875VR: failed-start, a
    // completed backup, tombstoned by the reconciler with a recorded cause.
    // 31 days old — one day past the old deadline, which is the day the loss
    // used to become permanent.
    const id = await tombstoned({ ageDays: 31, cause: 'reconcile: stuck starting, guest dead' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'the platform destroyed it — we do not also destroy the way back').toBe(true);
  });

  dbTest('an ordinary USER delete is NOT protected — it purges on schedule at 30 days', async () => {
    // The mutation-killer for "just keep everything with a backup". 823 of
    // prod's ~2 700 soft-deleted rows hold recoverable data and the overwhelming
    // majority are people deleting their own sandboxes. Exempting those is an
    // unbounded storage leak, and it is not what the incident asks for: the user
    // asked us to delete it.
    const id = await tombstoned({ ageDays: 31, cause: null });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'a user delete has no exemption').toBe(false);
  });

  dbTest('the extension is BOUNDED — at 91 days the exempted row purges too', async () => {
    // "Exempt it" and "keep it for ever" are different things, and only one of
    // them is a fix. The window is 3x the ordinary retention and then it ends.
    const id = await tombstoned({ ageDays: 91, cause: 'reconcile: stuck starting, guest dead' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'the bound is a bound').toBe(false);
  });

  dbTest('a system-destroyed row with NOTHING to restore gets no extension', async () => {
    // 76 of the 78 system-destroyed rows on prod hold no completed backup and no
    // archive — creates that never booted. Retaining those buys nothing and is
    // precisely how a bounded exemption turns into a leak.
    const id = await tombstoned({ ageDays: 31, cause: 'reconcile: creating cmd terminal', backup: null });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'no backup, no archive, nothing to keep').toBe(false);
  });

  dbTest('an ARCHIVE is recoverable data too — the archived rootfs lives only in S3', async () => {
    // An archived sandbox's disk exists nowhere but S3, so reaping that object
    // is the same permanent loss the backup case is. Cheap to cover and it
    // closes the variant of this incident where the sandbox had been archived
    // rather than backed up.
    const id = await tombstoned({ ageDays: 31, cause: 'host-agent: CH process exited', backup: null, archive: true });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id)).toBe(true);
  });

  dbTest('the auto_delete_days RETENTION sweep is NOT an exemption — a policy delete purges at 30', async () => {
    // The trap this predicate exists to avoid. An archived sandbox carries
    // whatever error_message it last failed with, stale and unrelated, and the
    // retention sweep tombstones it when the customer's own auto_delete_days
    // expires. On prod that is 12 of the 18 ledger rows a naive
    // "had_backup AND error_message <> ''" predicate matches, and 12 rows / 87 GB
    // of the retained set against the true predicate's 2 rows / 1 923 MB — 45×
    // the storage for a customer's retention working correctly.
    //
    // Measured: all 54 ledger rows with prev_state='archived' were written by
    // that one statement, and it has never written any other prev_state.
    const id = await tombstoned({
      ageDays: 31, cause: 'read stop-meta: open /var/platinum/data/vms/…: no such file', prevState: 'archived' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'a retention policy expiring is not a system destruction').toBe(false);
  });

  dbTest('a newer backup attempt that never finished does not void the completed one', async () => {
    // backup_s3_key is written only when a backup completes; backup_state is the
    // LATEST attempt's status. A tombstone whose last attempt was still pending
    // holds the earlier, complete object, exactly as /:id/restore-from-backup
    // sees it — so "the purge kept it" and "restore would work" agree.
    const id = await tombstoned({ ageDays: 31, cause: 'host-agent: CH process exited', backup: 'pending' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id)).toBe(true);
  });

  dbTest('the retained set is COUNTABLE — the exemption reports its own size', async () => {
    // An exemption whose size nobody can see is how a storage leak starts.
    const id = await tombstoned({ ageDays: 31, cause: 'reconcile: stuck starting, guest dead' });
    const { held } = await purgeSoftDeletedSandboxes();
    expect(held, 'the row we just protected must appear in the count').toBeGreaterThan(0);
    await pg!`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  });

  dbTest('an UNKNOWN exemption purges at 30 days, exactly as the old CASE did', async () => {
    // A snap-ref generation with every key but no sidecar size makes RESTORABLE
    // NULL, not false (`snap_refs_sidecar_size > 0` on NULL). The original CASE
    // sent NULL to its ELSE (30 days). The batched predicate spells the
    // exemption `IS NOT TRUE`; a plain NOT turns NULL into "keep", which would
    // hold every half-written generation for 90 days.
    const id = await tombstoned({ ageDays: 31, cause: 'host-agent: CH process exited', backup: null });
    await pg!`UPDATE sandboxes
                 SET snap_refs_descriptor_key = ${`null-exemption/${id}/resume-v2.json`},
                     snap_refs_generation = 'null-exemption-generation',
                     snap_refs_bucket = 'null-exemption-fixture',
                     snap_refs_rootfs_key = ${`null-exemption/${id}/rootfs`},
                     snap_refs_mem_key = ${`null-exemption/${id}/memory`},
                     snap_refs_sidecar_key = ${`null-exemption/${id}/sidecar`},
                     snap_refs_sidecar_size = NULL
               WHERE id = ${id}`;
    const [probe] = await db.execute(sqlExpr`
      SELECT (${RESTORABLE}) IS NULL AS unknown FROM sandboxes WHERE id = ${id}`) as any[];
    expect(probe.unknown, 'the fixture really is the NULL case').toBe(true);
    await purgeSoftDeletedSandboxes();
    expect(await alive(id), 'NULL is not a reason to keep').toBe(false);
  });

  dbTest('a backlog larger than one batch drains across statements in one pass', async () => {
    // 2026-10-31: one unbounded DELETE over every soft-deleted row hit the 30 s
    // statement cap on each pass and purged nothing for ten days. The purge now
    // takes PURGE_BATCH rows per statement and keeps going while rows remain.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await tombstoned({ ageDays: 31 + i, cause: null }));
    const r = await purgeSoftDeletedSandboxes({ batch: 2, budgetMs: 60_000 });
    for (const id of ids) expect(await alive(id), `${id} is past 30 days`).toBe(false);
    expect(r.purged).toBeGreaterThanOrEqual(5);
    expect(r.more, 'drained, nothing left for the next pass').toBe(false);
  });

  dbTest('the budget bounds a pass — it stops after a full batch and says the backlog continues', async () => {
    // A pass that cannot finish must stop on its own clock, not the database's:
    // the database's way of stopping it (statement_timeout) rolls back the work.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await tombstoned({ ageDays: 31 + i, cause: null }));
    const first = await purgeSoftDeletedSandboxes({ batch: 2, budgetMs: 0 });
    expect(first.purged, 'exactly one batch').toBe(2);
    expect(first.more, 'and it reports what it left behind').toBe(true);
    const left = (await Promise.all(ids.map(alive))).filter(Boolean).length;
    expect(left, 'at least the rest of ours is still waiting').toBeGreaterThanOrEqual(3);
    await purgeSoftDeletedSandboxes();
    for (const id of ids) expect(await alive(id), 'the next pass picks the backlog up').toBe(false);
  });

  dbTest('a row still inside the ordinary 30 days is untouched either way', async () => {
    // Guards the CASE from collapsing into "system rows purge at 90, everything
    // else immediately" — a mutant that passes every test above.
    const user = await tombstoned({ ageDays: 5, cause: null });
    const sys  = await tombstoned({ ageDays: 5, cause: 'reconcile: stuck starting, guest dead' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(user)).toBe(true);
    expect(await alive(sys)).toBe(true);
  });

  dbTest('purging a parent detaches live AND younger tombstoned children without changing their data', async () => {
    const parent = await tombstoned({ ageDays: 31, cause: null });
    const live = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'archived' });
    made.push(live);
    const deleted = await tombstoned({ ageDays: 5, cause: null });
    const children = [live, deleted];
    const linked = await pg!`
      UPDATE sandboxes SET parent_id = ${parent},
             metadata = jsonb_build_object('purgeChild', id),
             env_vars = '{"KEEP":"child data"}'::jsonb
       WHERE id IN ${pg!(children)} RETURNING id`;
    expect(linked.map((r) => r.id).sort()).toEqual([...children].sort());
    const before = await pg!`
      SELECT id, parent_id, to_jsonb(s) - 'parent_id' AS data
        FROM sandboxes s WHERE id IN ${pg!(children)} ORDER BY id`;
    expect(before.map((r) => r.parent_id)).toEqual([parent, parent]);

    await purgeSoftDeletedSandboxes();

    expect(await alive(parent)).toBe(false);
    const after = await pg!`
      SELECT id, parent_id, to_jsonb(s) - 'parent_id' AS data
        FROM sandboxes s WHERE id IN ${pg!(children)} ORDER BY id`;
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after.map((r) => r.parent_id)).toEqual([null, null]);
    expect(after.map((r) => r.data)).toEqual(before.map((r) => r.data));
    for (const child of children) {
      const hardDeletes = await pg!`
        SELECT id FROM sandbox_deletions WHERE sandbox_id = ${child} AND hard_deleted`;
      expect(hardDeletes.length, 'detaching a child is not deleting it').toBe(0);
    }
    const hardDeletes = await pg!`
      SELECT org_id, backup_s3_key, hard_deleted FROM sandbox_deletions
       WHERE sandbox_id = ${parent} AND hard_deleted`;
    expect(hardDeletes.length).toBe(1);
    expect(hardDeletes[0].org_id).toBe(orgId);
    expect(hardDeletes[0].backup_s3_key).toBe(`prod/backups/${parent}.tar.zst`);
  });

  dbTest('native 30/90-day cutoffs are strict and restored rows keep their billing floor and deletion history', async () => {
    const variants = [
      { name: 'ordinary', days: 30, state: 'stopped', system: false, generation: null },
      { name: 'system-backup', days: 90, state: 'failed-start', system: true, generation: null },
      { name: 'archived-error', days: 30, state: 'archived', system: true, generation: null },
      { name: 'incomplete-generation', days: 30, state: 'failed-start', system: true, generation: false },
      { name: 'complete-generation', days: 90, state: 'failed-start', system: true, generation: true },
    ] as const;
    const cases: Array<{ id: string; days: number; offsetUs: number; purges: boolean }> = [];
    for (const variant of variants) {
      for (const offsetUs of [-1, 0, 1]) {
        const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: variant.state });
        made.push(id);
        const generation = variant.generation !== null;
        await pg!`UPDATE sandboxes
                     SET backup_s3_key = ${generation ? null : `native-boundary/${id}/backup`},
                         backup_state = ${generation ? null : 'completed'},
                         error_message = ${variant.system ? `native-boundary:${variant.name}` : null},
                         snap_refs_descriptor_key = ${generation ? `native-boundary/${id}/resume-v2.json` : null},
                         snap_refs_generation = ${generation ? 'native-boundary-generation' : null},
                         snap_refs_bucket = ${generation ? 'native-boundary-fixture' : null},
                         snap_refs_rootfs_key = ${generation ? `native-boundary/${id}/rootfs` : null},
                         snap_refs_mem_key = ${generation ? `native-boundary/${id}/memory` : null},
                         snap_refs_sidecar_key = ${generation ? `native-boundary/${id}/sidecar` : null},
                         snap_refs_sidecar_size = ${generation ? (variant.generation ? 1 : 0) : null}
                   WHERE id = ${id}`;
        cases.push({ id, days: variant.days, offsetUs, purges: offsetUs < 0 });
      }
    }
    const restored = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
    made.push(restored);
    const owned = new Set([...cases.map(row => row.id), restored]);
    const rollback = new Error('roll back native-boundary fixture regardless of assertion outcome');
    try {
      await db.transaction(async tx => {
        // One real transaction keeps NOW() identical across fixture edges and
        // the production export. No copied eligibility SQL or client Date clock.
        for (const row of cases) {
          await tx.execute(sqlExpr`UPDATE sandboxes
             SET deleted_at = NOW() - make_interval(days => ${row.days})
                              + ${row.offsetUs} * INTERVAL '1 microsecond',
                 state = 'deleted'
           WHERE id = ${row.id}`);
        }
        await tx.execute(sqlExpr`UPDATE sandboxes
           SET deleted_at = NOW() - INTERVAL '91 days', state = 'deleted'
         WHERE id = ${restored}`);
        const [clock] = await tx.execute(sqlExpr`SELECT to_jsonb(NOW()) AS native_now`) as any[];
        await tx.execute(sqlExpr`UPDATE sandboxes
           SET deleted_at = NULL, state = 'stopped' WHERE id = ${restored}`);
        const before = (await tx.execute(sqlExpr`
          SELECT to_jsonb(s) AS data FROM sandboxes s WHERE org_id = ${orgId}`) as any[])
          .map(row => row.data).filter(row => owned.has(row.id));
        expect(before.find(row => row.id === restored).billable_since).toBe(clock.native_now);
        const softBefore = (await tx.execute(sqlExpr`
          SELECT to_jsonb(d) AS data FROM sandbox_deletions d
           WHERE org_id = ${orgId} AND NOT hard_deleted ORDER BY id`) as any[])
          .map(row => row.data).filter(row => owned.has(row.sandbox_id));

        const dbAny = db as any;
        const originalExecute = dbAny.execute;
        const returned = new Set<string>();
        try {
          // Route the unmodified export to this real transaction, not a mock
          // result. Restore the shared handle even when the purge/assertion fails.
          dbAny.execute = async (query: Parameters<typeof tx.execute>[0]) => {
            const result = await tx.execute(query);
            for (const row of result as any[]) {
              if (typeof row.id === 'string' && owned.has(row.id)) returned.add(row.id);
            }
            return result;
          };
          await purgeSoftDeletedSandboxes();
        } finally {
          dbAny.execute = originalExecute;
        }
        const expectedDeleted = new Set(cases.filter(row => row.purges).map(row => row.id));
        expect(returned).toEqual(expectedDeleted);
        const after = (await tx.execute(sqlExpr`
          SELECT to_jsonb(s) AS data FROM sandboxes s WHERE org_id = ${orgId}`) as any[])
          .map(row => row.data).filter(row => owned.has(row.id));
        expect(new Map(after.map(row => [row.id, row])))
          .toEqual(new Map(before.filter(row => !expectedDeleted.has(row.id)).map(row => [row.id, row])));
        const softAfter = (await tx.execute(sqlExpr`
          SELECT to_jsonb(d) AS data FROM sandbox_deletions d
           WHERE org_id = ${orgId} AND NOT hard_deleted ORDER BY id`) as any[])
          .map(row => row.data).filter(row => owned.has(row.sandbox_id));
        expect(softBefore).toHaveLength(cases.length + 1);
        expect(softAfter).toEqual(softBefore);
        const hard = (await tx.execute(sqlExpr`
          SELECT to_jsonb(d) AS data FROM sandbox_deletions d
           WHERE org_id = ${orgId} AND hard_deleted`) as any[])
          .map(row => row.data).filter(row => owned.has(row.sandbox_id));
        expect(new Set(hard.map(row => row.sandbox_id))).toEqual(expectedDeleted);
        expect(hard).toHaveLength(expectedDeleted.size);
        for (const event of hard) {
          const original = before.find(row => row.id === event.sandbox_id);
          for (const key of ['deleted_at', 'backup_s3_key', 'archive_s3_key', 'snap_refs_bucket', 'snap_refs_descriptor_key']) {
            expect(event[key], `${event.sandbox_id}:${key}`).toEqual(original[key]);
          }
        }
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });

});

describe('the ledger the exemption is keyed on', () => {
  dbTest('every tombstone lands in sandbox_deletions — an exemption on a ledger with holes protects nothing', async () => {
    // Verified before relying on it, on prod, read-only: of the 953 sandboxes
    // soft-deleted since the trigger shipped (2026-08-01 22:05:28 UTC), 953 have
    // a ledger row and 0 do not. This pins the property locally so a future
    // delete path that bypasses the deleted_at edge fails here rather than in an
    // incident.
    const id = await tombstoned({ ageDays: 1, cause: 'reconcile: stuck starting, guest dead' });
    const rows = await pg!`SELECT prev_state, had_backup, error_message FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    expect(rows.length, 'the trigger must have recorded this tombstone').toBe(1);
    expect((rows[0] as any).had_backup, 'and frozen that a completed backup existed').toBe(true);
  });
});

describe('rows a RESTRICT reference holds', () => {
  dbTest('a sandbox only dead JuiceFS records reference is purged, with those records, children first', async () => {
    // Prod 2026-10-31, the first pass after #2384: 27 overdue sandboxes had
    // volume_attachments that a juicefs_volume_operations row references ON
    // DELETE RESTRICT. Those tables have had no writer since #1268, so the
    // rows can never move again; skipping their sandboxes kept them, and their
    // S3 objects, forever. The purge now deletes the legacy rows with the
    // sandbox, including the records that hang off them (usage evidence, a
    // recovery handoff, a git workspace's checkpoint and its operations), and
    // needs the 0177 trigger retirement to do it: the handoff's immutability
    // trigger refused DELETE.
    const held = await tombstoned({ ageDays: 400, cause: null });
    const viaGit = await tombstoned({ ageDays: 400, cause: null });
    const others = [await tombstoned({ ageDays: 399, cause: null }), await tombstoned({ ageDays: 398, cause: null })];
    const tag = `${process.pid}_${Date.now().toString(36)}`;
    const vol = `vol_purge_${tag}`, att = `va_purge_${tag}`, op = `jvo_purge_${tag}`, op2 = `jvo2_purge_${tag}`;
    const gop = `jvog_purge_${tag}`, proj = `jfgp_purge_${tag}`, ws = `jfgw_purge_${tag}`, cp = `jfgc_purge_${tag}`;
    const sample = `jues_purge_${tag}`, outbox = `jueo_purge_${tag}`, handoff = `jrh_purge_${tag}`;
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
                gateway_host_id, vol_format, commit_seq, mount_path)
              VALUES (${vol}, ${orgId}, ${vol}, 'shared', 'juicefs', 'volume', 'available', 1, 1073741824, ${'f'.repeat(64)},
                ${hostId}, NULL, 1, '/')`;
    await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, mount_path, driver)
              VALUES (${att}, ${vol}, ${held}, '/mnt/purge', 'juicefs')`;
    for (const id of [op, op2]) {
      await pg!`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, kind, idempotency_key, request_hash)
                VALUES (${id}, ${orgId}, ${vol}, ${att}, 'attach', ${id}, ${'a'.repeat(64)})`;
    }
    await pg!`INSERT INTO juicefs_usage_evidence_samples (id, org_id, volume_id, source_operation_id, volume_generation,
                reconciliation_generation, observed_at, live_logical_bytes, live_logical_inodes, snapshot_logical_bytes,
                snapshot_logical_inodes, declared_quota_bytes, declared_quota_inodes, usage_drift_bytes, usage_drift_inodes,
                quota_drift_bytes, quota_drift_inodes)
              VALUES (${sample}, ${orgId}, ${vol}, ${op}, 1, 1, now(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)`;
    await pg!`INSERT INTO juicefs_usage_evidence_outbox (id, sample_id, org_id, volume_id)
              VALUES (${outbox}, ${sample}, ${orgId}, ${vol})`;
    await pg!`INSERT INTO juicefs_recovery_handoffs (id, org_id, volume_id, previous_operation_id, successor_operation_id,
                next_lease_id, identity)
              VALUES (${handoff}, ${orgId}, ${vol}, ${op}, ${op2}, ${handoff}, '{}'::jsonb)`;
    // The git path: a workspace held directly by sandbox_id, its checkpoint, and
    // an operation that references the workspace rather than an attachment.
    await pg!`INSERT INTO juicefs_git_projects (id, org_id, project_key, quota_bytes, inode_quota, state)
              VALUES (${proj}, ${orgId}, ${proj}, 1073741824, 100000, 'ready')`;
    await pg!`INSERT INTO juicefs_git_workspaces (id, org_id, project_id, sandbox_id, volume_id, branch)
              VALUES (${ws}, ${orgId}, ${proj}, ${viaGit}, ${vol}, 'main')`;
    await pg!`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, git_workspace_id, kind, idempotency_key, request_hash)
              VALUES (${gop}, ${orgId}, ${vol}, ${ws}, 'attach', ${gop}, ${'b'.repeat(64)})`;
    await pg!`INSERT INTO juicefs_git_checkpoints (id, org_id, project_id, workspace_id, operation_id, branch, actor_type)
              VALUES (${cp}, ${orgId}, ${proj}, ${ws}, ${gop}, 'main', 'system')`;
    const count = async (table: string, ids: string[]) =>
      Number(((await pg!.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id = ANY($1)`, [ids])) as any[])[0].n);
    try {
      const warns: string[] = [];
      const warn = console.warn;
      console.warn = (...a: any[]) => { warns.push(a.join(' ')); };
      let r: Awaited<ReturnType<typeof purgeSoftDeletedSandboxes>>;
      try { r = await purgeSoftDeletedSandboxes({ batch: 2, budgetMs: 60_000 }); } finally { console.warn = warn; }
      // Cleared up front, not found by failing a batch: the fallback is for
      // holders nobody has named yet, and it costs a row-by-row retry.
      expect(warns.filter((w) => w.includes(held) || w.includes(viaGit)), 'a known holder never reaches the fallback').toEqual([]);
      expect(await alive(held), 'dead JuiceFS records no longer pin their sandbox').toBe(false);
      expect(await alive(viaGit), 'nor does a dead git workspace').toBe(false);
      for (const id of others) expect(await alive(id), `${id} is not held by anything`).toBe(false);
      expect(r.restricted, 'nothing is left held').toBe(0);
      expect(await count('juicefs_volume_operations', [op, op2, gop])).toBe(0);
      expect(await count('juicefs_usage_evidence_samples', [sample])).toBe(0);
      expect(await count('juicefs_usage_evidence_outbox', [outbox])).toBe(0);
      expect(await count('juicefs_recovery_handoffs', [handoff])).toBe(0);
      expect(await count('juicefs_git_workspaces', [ws])).toBe(0);
      expect(await count('juicefs_git_checkpoints', [cp])).toBe(0);
      expect(await count('volume_attachments', [att]), 'the attachment cascades with its sandbox').toBe(0);
      // Only what pinned the sandbox goes: the volume and the git project stay.
      expect(await count('volumes', [vol])).toBe(1);
      expect(await count('juicefs_git_projects', [proj])).toBe(1);
    } finally {
      await pg!`DELETE FROM juicefs_recovery_handoffs WHERE id = ${handoff}`;
      await pg!`DELETE FROM juicefs_usage_evidence_outbox WHERE id = ${outbox}`;
      await pg!`DELETE FROM juicefs_usage_evidence_samples WHERE id = ${sample}`;
      await pg!`DELETE FROM juicefs_git_checkpoints WHERE id = ${cp}`;
      await pg!`DELETE FROM juicefs_volume_operations WHERE id IN (${op}, ${op2}, ${gop})`;
      await pg!`DELETE FROM juicefs_git_workspaces WHERE id = ${ws}`;
      await pg!`DELETE FROM juicefs_git_projects WHERE id = ${proj}`;
      await pg!`DELETE FROM volume_attachments WHERE id = ${att}`;
      await pg!`DELETE FROM volumes WHERE id = ${vol}`;
    }
  });

  dbTest('a RESTRICT holder the purge does not know about costs only its own row', async () => {
    // The next RESTRICT reference someone adds must not stall the purge the way
    // the JuiceFS one did. A failed batch is retried row by row; the held row is
    // skipped for the rest of the pass and named in the log.
    const table = `purge_holder_${process.pid}_${Date.now().toString(36)}`;
    await pg!.unsafe(`CREATE TABLE ${table} (sandbox_id text REFERENCES sandboxes(id) ON DELETE RESTRICT)`);
    try {
      const held = await tombstoned({ ageDays: 401, cause: null });
      const others: string[] = [];
      for (let i = 0; i < 3; i++) others.push(await tombstoned({ ageDays: 400 - i, cause: null }));
      await pg!.unsafe(`INSERT INTO ${table} VALUES ($1)`, [held]);
      const r = await purgeSoftDeletedSandboxes({ batch: 2, budgetMs: 60_000 });
      expect(await alive(held)).toBe(true);
      for (const id of others) expect(await alive(id), `${id} was in a batch with the held row, or after it`).toBe(false);
      expect(r.restricted).toBeGreaterThanOrEqual(1);
      await pg!.unsafe(`DELETE FROM ${table}`);
    } finally {
      await pg!.unsafe(`DROP TABLE IF EXISTS ${table}`);
    }
  });
});
