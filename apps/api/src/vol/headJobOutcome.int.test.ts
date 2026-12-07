// A merge-job wait on a sub_path mount is answered with the job's outcome even
// when the head's image of that folder cannot be derived. Prod 2026-11-07: the
// wait got 422 sub_path_too_large instead, so the host never learned its job was
// done and asked again, 0.7 reads a second for 60 hours, starting a derivation
// that failed the same way every hour.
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
const FOLDER = 'Company';
/** The cap of these volumes: 1 GiB, and a folder cannot hold more than its volume. */
const CAP = 1_073_741_824;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 11, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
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

/** A sub_path mount with one merge job in `state`, and the volume's head. */
async function mountWithJob(state: 'pending' | 'done' | 'failed') {
  const { submitCommit } = await import('./commits');
  const id = newVolumeId();
  const base = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1, 'git')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${base}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${base} WHERE id = ${id}`;
  const mount = newMountId();
  const sandboxId = 'sbx_' + mount.slice(3);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${sandboxId}, ${hostId}, '/drives/company', 1, ${base}, ${base}, 'mounted')`;
  const moved = await submitCommit({ volumeId: id, commitId: newCommitId(), baseCommitId: base, imageSha: sha('a'), indexSha: sha('a'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'api_key', headKind: 'api' });
  expect(moved.outcome).toBe('fast');
  const side = newCommitId();
  const queued = await submitCommit({ volumeId: id, commitId: side, baseCommitId: base, mountId: mount, hostId, sandboxId,
    imageSha: sha('m'), indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'sandbox', generation: 1 });
  expect(queued.outcome).toBe('queued');
  const [job] = await pg`SELECT id FROM volume_merge_jobs WHERE side_commit_id = ${side}`;
  await pg`UPDATE volume_merge_jobs
              SET state = ${state}, finished_at = ${state === 'pending' ? null : new Date()}, error = ${state === 'failed' ? 'merge failed' : null}
            WHERE id = ${job!.id}`;
  await pg`UPDATE volume_mounts SET sub_path = ${FOLDER}, state = 'parked' WHERE id = ${mount}`;
  const [{ head_commit_id: head }] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}` as any[];
  return { id, mount, job: job!.id as string, head: head as string };
}

/** The gateway refused to derive this head's folder: what ensureSubimage reads back. */
async function refuseFolder(volumeId: string, commitId: string) {
  const row = `cmd_${newCommitId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, op, status, payload, result, error_message)
           VALUES (${row}, ${hostId}, 'volume.gateway.subimage', 'failed',
                   ${pg.json({ volumeId, orgId, commit: { commitId }, subPath: FOLDER, maxBytes: CAP })},
                   ${pg.json({ code: 'sub_path_too_large', bytes: CAP + 697_464, max_bytes: CAP })},
                   'sub_path_too_large: the subdirectory is larger than a sub_path mount allows')`;
}

const read = async (mount: string, afterJob?: string) => {
  const { hostMountHead } = await import('./hostApi');
  return hostMountHead(hostId, mount, { ...(afterJob ? { afterJob } : {}), waitMs: '0' });
};

dbTest('a finished job is answered when the head of its folder is over the cap', async () => {
  const v = await mountWithJob('done');
  await refuseFolder(v.id, v.head);

  const r = await read(v.mount, v.job);

  expect(r.status).toBe(200);
  const body = r.body as Record<string, any>;
  expect(body.jobState).toBe('done');
  expect(body.head).toEqual({ commitId: v.head, imageSha: '', indexSha: '', sizeBytes: 0, subPath: FOLDER });
});

dbTest('a parked job is answered too: the host still has to resubmit it', async () => {
  const v = await mountWithJob('failed');
  await refuseFolder(v.id, v.head);

  const r = await read(v.mount, v.job);

  expect(r.status).toBe(200);
  expect((r.body as Record<string, any>).jobState).toBe('failed');
});

dbTest('a read of the files is told the image is being built: the folder derives again', async () => {
  const v = await mountWithJob('done');
  await refuseFolder(v.id, v.head);

  const r = await read(v.mount);

  expect(r.status).toBe(503);
  expect((r.body as Record<string, any>).code).toBe('unavailable');
});

dbTest('a job still pending is not answered as finished', async () => {
  const v = await mountWithJob('pending');
  await refuseFolder(v.id, v.head);

  const r = await read(v.mount, v.job);

  expect(r.status).toBe(503);
});
