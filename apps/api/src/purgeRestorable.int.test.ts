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

import { expect, beforeAll, afterAll, describe, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { purgeSoftDeletedSandboxes, PURGE_DAYS, PURGE_DAYS_SYSTEM_DESTROYED } from './reconciler';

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
    expect(PURGE_DAYS).toBe(30);
    expect(PURGE_DAYS_SYSTEM_DESTROYED).toBe(90);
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

  dbTest('a HALF-WRITTEN backup is not a backup — restore-from-backup would fail on it', async () => {
    // backup_s3_key is written when a backup is ENQUEUED; only
    // backup_state='completed' means the object finished uploading. Both halves,
    // exactly as sweepFailed.ts and /:id/restore-from-backup define it — one
    // expression, so "the purge kept it" and "restore would work" cannot
    // disagree.
    const id = await tombstoned({ ageDays: 31, cause: 'host-agent: CH process exited', backup: 'pending' });
    await purgeSoftDeletedSandboxes();
    expect(await alive(id)).toBe(false);
  });

  dbTest('the retained set is COUNTABLE — the exemption reports its own size', async () => {
    // An exemption whose size nobody can see is how a storage leak starts.
    const id = await tombstoned({ ageDays: 31, cause: 'reconcile: stuck starting, guest dead' });
    const { held } = await purgeSoftDeletedSandboxes();
    expect(held, 'the row we just protected must appear in the count').toBeGreaterThan(0);
    await pg!`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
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

  dbTest('the immutable resume descriptor is dispatched for disposal with its own manifests, never CAS chunks', async () => {
    const id = await tombstoned({ ageDays: 31, cause: null, backup: null });
    const bucket = `purge-${crypto.randomUUID()}`;
    const prefix = `test/vms/${id}/generations/1792792872081-0123456789abcdef0123456789abcdef`;
    const keys = ['rootfs.manifest', 'memory.manifest', 'sidecar.tar', 'resume-v2.json']
      .map((name) => `${prefix}/${name}`);
    const assigned = await pg!`
      UPDATE sandboxes SET snap_refs_rootfs_key = ${keys[0]},
             snap_refs_mem_key = ${keys[1]}, snap_refs_sidecar_key = ${keys[2]},
             snap_refs_descriptor_key = ${keys[3]}, snap_refs_bucket = ${bucket}
       WHERE id = ${id} RETURNING id`;
    expect(assigned.map((r) => r.id)).toEqual([id]);
    const [published] = await pg!`
      SELECT snap_refs_descriptor_key FROM sandboxes WHERE id = ${id}`;
    expect(published.snap_refs_descriptor_key).toBe(keys[3]);

    const paths: string[] = [];
    let complete: (() => void) | undefined;
    const reaped = new Promise<void>((resolve) => { complete = resolve; });
    // A request-capture boundary, not an object-durability oracle. The real
    // PostgreSQL/MinIO smoke separately checks final object bytes and absence.
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        if (request.method !== 'DELETE') return new Response(null, { status: 405 });
        if (path.startsWith(`/${bucket}/${prefix}/`)) paths.push(path);
        return new Response(null, { status: 204 });
      },
    });
    const settings: Record<string, string> = {
      PT_S3_BUCKET: bucket, PT_S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
      PT_S3_ACCESS_KEY: 'test-access', PT_S3_SECRET_KEY: 'test-secret',
      PT_S3_REGION: 'us-east-1',
    };
    const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
    const log = console.log.bind(console);
    const reaperLog = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      log(...args);
      // This is emitted only after every native delete in this bucket settles.
      if (typeof args[0] === 'string' && args[0].startsWith(`[reconciler] s3-reap ${bucket}:`)) complete?.();
    });
    try {
      Object.assign(process.env, settings);
      await purgeSoftDeletedSandboxes();
      await reaped;
      expect(await alive(id)).toBe(false);
      expect(paths.sort()).toEqual(keys.map((key) => `/${bucket}/${key}`).sort());
    } finally {
      reaperLog.mockRestore();
      await server.stop();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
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
