// A commit that changed no file never queues a merge, and so never holds a
// create on its volume as a departing writer's last data.
//
// Rig 2026-11-01 (bugs 01 and 03): sandboxes that wrote nothing still
// committed on every rw mount, at boot (ext4's mount rewrites its superblock
// and journal: 16 dirty blocks) and at their delete (2 more), 0 paths changed.
// On a sub_path mount every one was a side or orphan commit with a merge job,
// and a new create on the volume waited on those jobs (waitForDepartingWriters)
// up to its bound, then answered 409 volume_flushing. A sub_path mount's
// commit of nothing but the drive sync's own copies queued a merge the same
// way: foreign-only was taken from whole-volume mounts only.
//
// The host now says so (vold IndexResult.Unchanged, ForeignOnly on a sub_path
// mount too). The commit is still recorded (its blocks are the device's, and
// it is the mount's next base), with its job already done.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume whose head is one init commit, and a sub_path mount of it that has ended (its sandbox was deleted). */
async function volumeWithEndedMount(subPath: string): Promise<{ id: string; name: string; head: string; mount: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', '', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state, unmounted_at)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/w1', ${subPath}, 1, ${head}, ${head}, 'unmounted', now())`;
  return { id, name: id.toLowerCase(), head, mount };
}

function commitArgs(v: { id: string; head: string; mount: string }, subPath: string, extra: Record<string, unknown>) {
  return {
    volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: v.mount, subPath, hostId,
    imageSha: sha('7'), indexSha: sha('8'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0,
    authorKind: 'sandbox' as const, sideKind: 'orphan' as const, generation: 1,
    stats: { changed_paths: 0, deleted_paths: 0, dirty_blocks: 2 }, ...extra,
  };
}

async function jobOf(commitId: string) {
  const [j] = await pg`SELECT state, result_commit_id FROM volume_merge_jobs WHERE side_commit_id = ${commitId}`;
  return j;
}

dbTest('a sub_path commit whose file index is its base\'s is recorded with its job done, and holds no create', async () => {
  const { submitCommit } = await import('./commits');
  const { waitForDepartingWriters } = await import('./mounts');
  const v = await volumeWithEndedMount('a');

  const args = commitArgs(v, 'a', { unchanged: true });
  const r = await submitCommit(args);
  expect(r.outcome).toBe('queued');
  const [c] = await pg`SELECT kind, on_head, mount_id FROM volume_commits WHERE id = ${args.commitId}`;
  expect([c!.kind, c!.on_head, c!.mount_id]).toEqual(['orphan', false, v.mount]);
  const j = await jobOf(args.commitId);
  expect([j!.state, j!.result_commit_id]).toEqual(['done', v.head]);
  // The departed sandbox left nothing to wait for: a mount of /a opens at once.
  expect(await waitForDepartingWriters({ id: v.id, name: v.name }, 0, 'a', { refuse: true })).toBe(false);
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.head);
});

dbTest('a sub_path commit of nothing but copies another mount made is foreign-only', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volumeWithEndedMount('b');
  const args = commitArgs(v, 'b', { foreignOnly: true, sideKind: 'side', stats: { changed_paths: 5, deleted_paths: 3, dirty_blocks: 16 } });
  expect((await submitCommit(args)).outcome).toBe('queued');
  expect((await jobOf(args.commitId))!.state).toBe('done');
});

dbTest('a commit with a change of its own still queues its merge, and a departing writer\'s merge is waited on', async () => {
  const { submitCommit } = await import('./commits');
  const { waitForDepartingWriters } = await import('./mounts');
  const v = await volumeWithEndedMount('a');

  const own = commitArgs(v, 'a', { stats: { changed_paths: 1, deleted_paths: 0, dirty_blocks: 3 } });
  expect((await submitCommit(own)).outcome).toBe('queued');
  expect((await jobOf(own.commitId))!.state).not.toBe('done');
  await expect(waitForDepartingWriters({ id: v.id, name: v.name }, 0, 'a', { refuse: true })).rejects.toMatchObject({ code: 'volume_flushing' });

  // Unchanged but carrying a copy the guest removed: that removal is its own change.
  const carrier = commitArgs(v, '', { unchanged: true, stats: { removed_copies: [{ path: 'x', vid: '01J00000000000000000000000' }] } });
  expect((await submitCommit(carrier)).outcome).toBe('queued');
  expect((await jobOf(carrier.commitId))!.state).not.toBe('done');
});

// A commit settled on the head as it stands is what a tag, fork or restore of
// it resolves to (service.ts restorableCommit). Behind an earlier job of the
// same mount still pending, that head lacks the earlier commit's writes, and
// they would be missing from the tag for good: such a commit queues instead,
// and its job runs after the earlier one.
dbTest('an unchanged commit behind its mount\'s own pending merge queues, and never resolves to the head before it', async () => {
  const { submitCommit } = await import('./commits');
  const { restorableCommit } = await import('./service');
  const { commitById } = await import('./commits');
  const v = await volumeWithEndedMount('a');

  const c1 = commitArgs(v, 'a', { sideKind: 'side', stats: { changed_paths: 2, deleted_paths: 0, dirty_blocks: 4 } });
  expect((await submitCommit(c1)).outcome).toBe('queued');
  expect((await jobOf(c1.commitId))!.state).toBe('pending');

  const c2 = commitArgs(v, 'a', { sideKind: 'side', baseCommitId: c1.commitId, unchanged: true });
  expect((await submitCommit(c2)).outcome).toBe('queued');
  const j2 = await jobOf(c2.commitId);
  expect(j2!.state).not.toBe('done');

  const [vol] = await pg`SELECT * FROM volumes WHERE id = ${v.id}`;
  const rec = (await commitById(c2.commitId))!;
  let resolved: string | null = null;
  try { resolved = (await restorableCommit({ ...vol, id: v.id } as any, rec)).id; } catch (e: any) { expect(e.code).toBe('conflict'); }
  expect(resolved).not.toBe(v.head);

  // A foreign-only commit behind the same pending job queues too.
  const c3 = commitArgs(v, 'a', { sideKind: 'side', baseCommitId: c2.commitId, foreignOnly: true });
  expect((await submitCommit(c3)).outcome).toBe('queued');
  expect((await jobOf(c3.commitId))!.state).not.toBe('done');
});
