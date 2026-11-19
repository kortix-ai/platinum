// reconcileStuckArchive must TERMINALIZE a sandbox whose archive fails because its
// on-disk source is GONE ("tar: Cannot stat: No such file") — instead of returning
// it to 'stopped', where auto-archive/disk-pressure immediately re-archive the same
// idle box and it fails forever. A real kortix box looped this way for 10 days
// (2026-07-24). A TRANSIENT archive failure (S3 flake) must still go back to 'stopped'
// (data intact, retry later). Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { reconcileStuckArchive } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const row = async () => (await pg!`SELECT state, deleted_at, error_message FROM sandboxes WHERE id = ${SBX}`)[0] as any;

// Put SBX in 'archiving' with a single latest sandbox.archive command of the given
// status/error. archive_s3_key controls the success path's "did the key land" guard.
const setup = async (o: { status: string; err?: string | null; s3key?: string | null; snapRefs?: boolean }) => {
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg!`UPDATE sandboxes SET state = 'archiving', deleted_at = NULL, error_message = NULL,
            archive_s3_key = ${o.s3key ?? null} WHERE id = ${SBX}`;
  // A complete stop-snapshot in the CAS (the cheap restorable shape; see
  // snapRefsRestorable in destruction.ts). A re-placed resume and unarchive both
  // rebuild the jail from these refs, so the local files are not the only copy.
  if (o.snapRefs) {
    await pg!`UPDATE sandboxes SET snap_refs_descriptor_key = 'snap/x/resume-v2.json', snap_refs_generation = 'g1',
              snap_refs_bucket = 'cas', snap_refs_rootfs_key = 'snap/x/rootfs', snap_refs_mem_key = 'snap/x/mem',
              snap_refs_sidecar_key = 'snap/x/sidecar', snap_refs_sidecar_size = 1 WHERE id = ${SBX}`;
  } else {
    await pg!`UPDATE sandboxes SET snap_refs_descriptor_key = NULL, snap_refs_generation = NULL, snap_refs_bucket = NULL,
              snap_refs_rootfs_key = NULL, snap_refs_mem_key = NULL, snap_refs_sidecar_key = NULL, snap_refs_sidecar_size = NULL
              WHERE id = ${SBX}`;
  }
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, error_message, created_at, finished_at, max_attempts)
            VALUES (${'cmd_arch_' + Math.random().toString(36).slice(2)}, ${HOST}, ${SBX}, 'sandbox.archive',
                    '{}'::jsonb, ${o.status}, ${o.err ?? null}, now(), now(), 3)`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('source-gone archive (Cannot stat) → TERMINALIZED (deleted_at set), NOT stopped', async () => {
  await setup({ status: 'failed', err: 'archive tar: exit status 2: tar: sbx: Cannot stat: No such file or directory' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.deleted_at).not.toBeNull();          // terminalized → drift handler will finalize to 'deleted'
  expect(r.state).toBe('failed-start');
  expect(String(r.error_message)).toContain('no longer exist');
});

dbTest('transient archive failure (S3 flake, no "cannot stat") → back to stopped, retryable', async () => {
  await setup({ status: 'failed', err: 'archive upload: s3 PutObject: connection reset by peer' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.state).toBe('stopped');
  expect(r.deleted_at).toBeNull();              // data intact — must NOT terminalize
});

dbTest('successful archive (done + s3 key) → archived (normal path unaffected)', async () => {
  await setup({ status: 'done', err: null, s3key: 's3://bucket/archive.tar' });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.state).toBe('archived');
  expect(r.deleted_at).toBeNull();
});

dbTest('source-gone archive WITH a complete CAS stop-snapshot → archived (restorable), NOT terminalized', async () => {
  // Prod 2026-10-11..14: all 21 rows this branch terminalized held a complete
  // stop-snapshot. The local jaildir was gone (a re-placed resume had moved on),
  // the CAS copy was not — deleting them destroyed restorable sandboxes.
  await setup({ status: 'failed', err: 'archive tar: exit status 2: tar: sbx: Cannot stat: No such file or directory', snapRefs: true });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.deleted_at).toBeNull();
  expect(r.state).toBe('archived');
});

dbTest('source-gone archive WITH only an earlier archive tarball → kept (no deleted_at): /start unarchives it', async () => {
  // storageLeakReap.ts deletes the backup of an archived box that holds a
  // tarball, so a legacy-ref box can come back through here with the tarball as
  // its only copy. Tombstoning it would hand that tarball to the 30-day purge.
  await setup({ status: 'failed', err: 'archive tar: exit status 2: tar: sbx: Cannot stat: No such file or directory',
    s3key: `prod/archives/${SBX}.tar.zst` });
  await reconcileStuckArchive();
  const r = await row();
  expect(r.deleted_at).toBeNull();
  expect(r.state).toBe('failed-start');
  expect(String(r.error_message)).toContain('earlier archive tarball');
});

dbTest('source-gone archive WITH only a completed S3 backup → kept (no deleted_at), not looped', async () => {
  await setup({ status: 'failed', err: 'archive tar: exit status 2: tar: sbx: Cannot stat: No such file or directory' });
  await pg!`UPDATE sandboxes SET backup_s3_key = 's3://bucket/backup.tar', backup_state = 'completed' WHERE id = ${SBX}`;
  await reconcileStuckArchive();
  const r = await row();
  expect(r.deleted_at).toBeNull();
  expect(r.state).toBe('failed-start');
  expect(String(r.error_message)).toContain('completed S3 backup');
  await pg!`UPDATE sandboxes SET backup_s3_key = NULL, backup_state = NULL WHERE id = ${SBX}`;
});
