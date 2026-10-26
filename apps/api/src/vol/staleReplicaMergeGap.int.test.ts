// Remaining gap after the stale-mount fix (adversarial pass on
// fix/vol-stale-mount-merge): a node replica's commit is still taken at the
// base it names. givenBase and givenRemovedCopies judge only mounts with a
// volume_mounts row; a replica (vnr_, volume_node_replicas) has none, so a
// replica opened at B whose commit names a newer head H is a fast commit of
// a tree without H's files: the 2026-10-25 shape on node share. Node share
// is off in every production lane today; this fails until replicas are held
// to what they were given (their mounted/last commit and their head reads).
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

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
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a node replica\'s commit naming a head it was never given is not taken at its word', async () => {
  const { submitCommit } = await import('./commits');
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const replica = 'vnr_' + newCommitId().slice(3);
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id)
           VALUES (${replica}, ${id}, ${orgId}, ${hostId}, 1, 'open', ${b})`;
  // The files API moves head to H; the replica is never synced to it.
  const h = newCommitId();
  expect((await submitCommit({ volumeId: id, commitId: h, baseCommitId: b, imageSha: sha('a'), indexSha: sha('a'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 21513, authorKind: 'api_key', headKind: 'api' })).outcome).toBe('fast');
  const side = newCommitId();
  const r = await submitCommit({ volumeId: id, commitId: side, baseCommitId: h, mountId: replica, hostId, sandboxId: null,
    imageSha: sha('m'), indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 9376, authorKind: 'system', generation: 1 });
  const [head] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}`;
  expect(r.outcome).toBe('queued');
  expect(head!.head_commit_id).toBe(h);
});
