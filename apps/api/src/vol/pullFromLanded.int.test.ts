// The head read a pull makes after its commit was a noop (host-agent
// volPullHeadAfterNoop) says whether the mount's base is on the head
// (fromLanded). When the settled head is the very head the pull's request
// carried, that answer alone decides where the next generation opens: a base
// on the head is behind it (prod 2026-11-16: a git-mode mount behind a
// files-API commit was reopened at its old base and stayed stale), and a base
// that is not may be a save of the mount's on no head (its merge given up),
// which the guest must keep showing (the #3075 data loss). Ordered by the
// head sequence, never by commit ids.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
const GIB = 1_073_741_824;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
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

/**
 * A git-mode volume at b0 with a mount opened there, then a files-API write
 * b1 on top (fast: the head the pull's request carries), then the mount's own
 * save on b0, queued behind b1 as side commit `side` with merge job `job`.
 * The side commit and its job are written as submitCommit writes them, but
 * here: a queued submitCommit starts a merge dispatch nothing awaits, which
 * took the job to running under the state a test then set.
 */
async function mountBehindAFilesApiWrite() {
  const { submitCommit } = await import('./commits');
  const id = newVolumeId();
  const b0 = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b0}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('1')}, ${sha('e')}, ${GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b0} WHERE id = ${id}`;
  const mount = newMountId();
  const sandboxId = 'sbx_' + mount.slice(3);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${sandboxId}, ${hostId}, '/data', 1, ${b0}, ${b0}, 'mounted')`;
  const b1 = newCommitId();
  const api = await submitCommit({ volumeId: id, commitId: b1, baseCommitId: b0, imageSha: sha('a'), indexSha: sha('a'),
    sizeBytes: GIB, logicalBytes: 0, fileCount: 1, authorKind: 'api_key', headKind: 'api' });
  expect(api.outcome).toBe('fast');
  const side = newCommitId();
  const job = newMergeJobId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, parent_id, base_id, author_kind, sandbox_id, mount_id,
             sub_path, image_sha, index_sha, size_bytes, generation, s3_written)
           VALUES (${side}, ${id}, ${orgId}, null, false, 'side', null, ${b0}, 'sandbox', ${sandboxId}, ${mount},
             '', ${sha('m')}, ${sha('n')}, ${GIB}, 1, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path) VALUES (${job}, ${id}, ${side}, '')`;
  return { id, mount, b0, b1, side, job };
}

/** The settled head read of a pull whose commit was a noop on `from`. */
async function pullRead(mount: string, from: string, asked = true) {
  const { hostMountHead } = await import('./hostApi');
  const r = await hostMountHead(hostId, mount, { settled: '1', waitMs: '0', from, ...(asked ? { fromLanded: '1' } : {}) });
  expect(r.status).toBe(200);
  return r.body as { head: { commitId: string }; fromLanded?: boolean; unsettled?: boolean };
}

dbTest('a base behind a files-API commit is on the head the pull carried', async () => {
  const v = await mountBehindAFilesApiWrite();
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${v.job}`; // nothing of the mount's in flight
  const r = await pullRead(v.mount, v.b0);
  expect(r.head.commitId).toBe(v.b1);
  expect(r.fromLanded).toBe(true);
  // The head itself is on the head.
  expect((await pullRead(v.mount, v.b1)).fromLanded).toBe(true);
});

dbTest('a save of the mount\'s whose merge was given up is not on the head, though the read is settled', async () => {
  const v = await mountBehindAFilesApiWrite();
  // vold drops a given-up job and its pull's commit answers noop on that
  // side commit; a settled read counts only queued and running merges.
  await pg`UPDATE volume_merge_jobs SET state = 'failed', finished_at = now(), error = 'given up' WHERE id = ${v.job}`;
  const r = await pullRead(v.mount, v.side);
  expect(r.unsettled).toBeUndefined();
  expect(r.head.commitId).toBe(v.b1); // the same head the pull's request carried
  expect(r.fromLanded).toBe(false);
});

dbTest('a save of the mount\'s still queued is neither settled nor on the head', async () => {
  const v = await mountBehindAFilesApiWrite();
  const r = await pullRead(v.mount, v.side);
  expect(r.unsettled).toBe(true);
  expect(r.fromLanded).toBe(false);
});

dbTest('a save of the mount\'s is on the head once its merge landed there', async () => {
  const v = await mountBehindAFilesApiWrite();
  const merged = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, parent_id, base_id, merged_from, author_kind,
             sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${merged}, ${v.id}, ${orgId}, 3, true, 'merge', ${v.b1}, ${v.b1}, ${pg.json([v.side])}, 'system',
             '', ${sha('9')}, ${sha('8')}, ${GIB}, true)`;
  await pg`UPDATE volume_merge_jobs SET state = 'done', result_commit_id = ${merged}, finished_at = now() WHERE id = ${v.job}`;
  await pg`UPDATE volumes SET head_commit_id = ${merged}, commit_seq = 3 WHERE id = ${v.id}`;
  const r = await pullRead(v.mount, v.side);
  expect(r.unsettled).toBeUndefined();
  expect(r.head.commitId).toBe(merged);
  expect(r.fromLanded).toBe(true);
});

dbTest('a commit of no row of this volume is not on its head', async () => {
  const v = await mountBehindAFilesApiWrite();
  const other = await mountBehindAFilesApiWrite();
  expect((await pullRead(v.mount, newCommitId())).fromLanded).toBe(false);
  expect((await pullRead(v.mount, other.b0)).fromLanded).toBe(false); // another volume's head
});

dbTest('only a read that asks gets fromLanded: a drive sync\'s head read pays no lookup', async () => {
  const v = await mountBehindAFilesApiWrite();
  const r = await pullRead(v.mount, v.b0, false);
  expect(r.head.commitId).toBe(v.b1);
  expect('fromLanded' in r).toBe(false);
});
