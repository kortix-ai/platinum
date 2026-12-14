// A host following a failed merge job is told what became of it when the
// job is superseded: the resubmission carrying its changes (which the host
// follows, even when it never heard the resubmission's answer), or a real
// give-up (which it drops). superseded_at alone says neither.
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

/** A volume whose head moved past the mount's base, so a mount commit queues a merge job. */
async function volume() {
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
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/home/dev', 1, ${b}, ${b}, 'mounted')`;
  const r = await submitCommit({ volumeId: id, commitId: newCommitId(), baseCommitId: b, imageSha: sha('a'), indexSha: sha('a'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'api_key', headKind: 'api' });
  expect(r.outcome).toBe('fast');
  return { id, b, mount };
}

async function mountCommit(v: { id: string; b: string; mount: string }, imageSha: string) {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  const r = await submitCommit({ volumeId: v.id, commitId: id, baseCommitId: v.b, mountId: v.mount, hostId, sandboxId: 'sbx_' + v.mount.slice(3),
    imageSha, indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'sandbox', generation: 1 });
  expect(r.outcome).toBe('queued');
  const [job] = await pg`SELECT id FROM volume_merge_jobs WHERE side_commit_id = ${id}`;
  return { id, job: job!.id as string };
}

/**
 * Fail a job as the server's own paths do: under the volume's row lock, which
 * dispatchMerge takes too. A bare UPDATE raced the dispatch submitCommit starts
 * without awaiting it: dispatch read the job pending, the UPDATE failed it, and
 * dispatch then wrote running over it (CI 2026-11-16: jobState 'pending').
 */
async function failJob(volumeId: string, jobId: string, superseded = false) {
  await pg.begin(async (tx) => {
    await tx`SELECT 1 FROM volumes WHERE id = ${volumeId} FOR UPDATE`;
    await tx`UPDATE volume_merge_jobs SET state = 'failed', error = 'merge failed', finished_at = now(),
               superseded_at = ${superseded ? new Date() : null} WHERE id = ${jobId}`;
  });
}

async function head(mount: string, job: string) {
  const { hostMountHead } = await import('./hostApi');
  const r = await hostMountHead(hostId, mount, { afterJob: job, waitMs: '0' });
  expect(r.status).toBe(200);
  return r.body as Record<string, any>;
}

dbTest('a job a resubmission superseded names that resubmission, so a host that lost its answer follows it', async () => {
  const v = await volume();
  const s1 = await mountCommit(v, sha('m'));
  await failJob(v.id, s1.job);
  // The host resubmits; the answer never reaches it.
  const s2 = await mountCommit(v, sha('m'));
  const [j1] = await pg`SELECT superseded_at FROM volume_merge_jobs WHERE id = ${s1.job}`;
  expect(j1!.superseded_at).not.toBeNull();
  const got = await head(v.mount, s1.job);
  expect(got.jobState).toBe('failed');
  expect(got.jobGivenUp).toBeUndefined();
  expect(got.jobSupersededBy).toEqual({ jobId: s2.job, commitId: s2.id, imageSha: sha('m') });
});

dbTest('an abandoned job is given up; a superseded one with neither a resubmission nor a reason is a plain failure', async () => {
  const { abandonFailedMergeJob } = await import('./commits');
  const v = await volume();
  const s1 = await mountCommit(v, sha('m'));
  await failJob(v.id, s1.job);
  expect(await abandonFailedMergeJob(s1.job, 'operator')).not.toBe('not_found');
  const given = await head(v.mount, s1.job);
  expect(given.jobGivenUp).toBe(true);
  expect(given.jobSupersededBy).toBeUndefined();

  const w = await volume();
  const s3 = await mountCommit(w, sha('p'));
  await failJob(w.id, s3.job, true);
  const plain = await head(w.mount, s3.job);
  expect(plain.jobState).toBe('failed');
  expect(plain.jobGivenUp).toBeUndefined();
  expect(plain.jobSupersededBy).toBeUndefined();
});
