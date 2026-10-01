// An upload plan's reservation against the stored-bytes budget, against a
// real schema: a cancel and a commit of the same plan cannot both succeed
// (a cancelled plan never lands a commit, a committed one is never reported
// cancelled), and once a plan has ended nothing more is staged under it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newIntentId, newVolumeId } from './paths';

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
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

/** An upload plan's open intent, reserving `pending` bytes. */
async function plan(volumeId: string, base: string, pending: number) {
  const id = newIntentId();
  const commitId = newCommitId();
  const uploadId = `vu_${id.slice(-20)}`;
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, base_commit_id, lease_expires_at, pending_bytes, upload_id)
           VALUES (${id}, ${volumeId}, ${orgId}, ${hostId}, ${commitId}, ${base}, now() + interval '10 minutes', ${pending}, ${uploadId})`;
  return { id, commitId, uploadId };
}

async function volRecord(id: string) {
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const [v] = await db.select().from(volumes).where(eq(volumes.id, id)).limit(1);
  return v!;
}

const submitArgs = (v: { id: string; head: string }, p: { id: string; commitId: string }, img: string) => ({
  volumeId: v.id, commitId: p.commitId, baseCommitId: v.head, intentId: p.id, requireActiveIntent: true,
  imageSha: sha(img), indexSha: sha('f'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'api_key' as const,
});

dbTest('a cancelled plan cannot land its commit, and a committed plan cannot be cancelled', async () => {
  const { submitCommit } = await import('./commits');
  const { endUploadIntent } = await import('./files');
  const v = await volume();

  const cancelled = await plan(v.id, v.head, 5000);
  expect(await endUploadIntent(cancelled.id, 700)).toBe('released');
  await expect(submitCommit(submitArgs(v, cancelled, '2'))).rejects.toMatchObject({ status: 404, code: 'not_found' });
  expect(await pg`SELECT 1 FROM volume_commits WHERE id = ${cancelled.commitId}`).toHaveLength(0);
  const [c] = await pg`SELECT state, pending_bytes FROM volume_commit_intents WHERE id = ${cancelled.id}`;
  expect([c!.state, Number(c!.pending_bytes)]).toEqual(['released', 700]);
  // Ending it again never lowers what it holds.
  expect(await endUploadIntent(cancelled.id, 0)).toBe('released');
  const [again] = await pg`SELECT pending_bytes FROM volume_commit_intents WHERE id = ${cancelled.id}`;
  expect(Number(again!.pending_bytes)).toBe(700);

  const committed = await plan(v.id, v.head, 5000);
  expect((await submitCommit(submitArgs(v, committed, '3'))).outcome).toBe('fast');
  expect(await endUploadIntent(committed.id, 0)).toBe('done');
});

dbTest('a cancel racing the commit of the same plan: exactly one of them wins', async () => {
  const { submitCommit } = await import('./commits');
  const { endUploadIntent } = await import('./files');
  for (let i = 0; i < 12; i++) {
    const v = await volume();
    const p = await plan(v.id, v.head, 4096);
    const [commit, cancel] = await Promise.allSettled([submitCommit(submitArgs(v, p, String(i % 9 + 2))), endUploadIntent(p.id, 1024)]);
    const landed = (await pg`SELECT 1 FROM volume_commits WHERE id = ${p.commitId}`).length === 1;
    const [row] = await pg`SELECT state, pending_bytes FROM volume_commit_intents WHERE id = ${p.id}`;
    expect(cancel.status).toBe('fulfilled');
    const cancelSaw = (cancel as PromiseFulfilledResult<string | undefined>).value;
    if (landed) {
      expect(commit.status).toBe('fulfilled');
      expect([row!.state, cancelSaw]).toEqual(['done', 'done']);
    } else {
      expect(commit.status).toBe('rejected');
      expect([row!.state, cancelSaw, Number(row!.pending_bytes)]).toEqual(['released', 'released', 1024]);
    }
  }
});

dbTest('a plan that ended takes no more blocks and no commit; a committed one answers its commit again', async () => {
  const { submitCommit } = await import('./commits');
  const { commitUpload, endUploadIntent, putUploadBlock } = await import('./files');
  const v = await volume();
  const vol = await volRecord(v.id);
  const author = { kind: 'api_key' as const, id: null };

  // Refused before the gateway is called (this volume's gateway does not exist).
  const ended = await plan(v.id, v.head, 2048);
  await endUploadIntent(ended.id, 0);
  await expect(putUploadBlock(vol, ended.uploadId, sha('a'), new Uint8Array(3))).rejects.toMatchObject({ status: 404, code: 'not_found' });
  await expect(commitUpload(vol, author as any, ended.uploadId)).rejects.toMatchObject({ status: 404, code: 'not_found' });

  const lapsed = await plan(v.id, v.head, 2048);
  await pg`UPDATE volume_commit_intents SET state = 'expired', finished_at = now() WHERE id = ${lapsed.id}`;
  await expect(commitUpload(vol, author as any, lapsed.uploadId)).rejects.toMatchObject({ status: 404, code: 'not_found' });

  const done = await plan(v.id, v.head, 2048);
  await submitCommit(submitArgs(v, done, '4'));
  const r = await commitUpload(await volRecord(v.id), author as any, done.uploadId);
  expect([r.commit_id, r.outcome, r.head_commit_id]).toEqual([done.commitId, 'fast', done.commitId]);
});

dbTest('a commit renews its plan\'s lease past the gateway\'s commit timeout, and never shortens it', async () => {
  const { renewUploadCommitLease } = await import('./files');
  const v = await volume();
  const p = await plan(v.id, v.head, 100);
  await renewUploadCommitLease(p.id);
  const [r] = await pg`SELECT lease_expires_at > now() + interval '10 minutes' AS longer FROM volume_commit_intents WHERE id = ${p.id}`;
  expect(r!.longer).toBe(true);
  await pg`UPDATE volume_commit_intents SET lease_expires_at = now() + interval '1 day' WHERE id = ${p.id}`;
  await renewUploadCommitLease(p.id);
  const [r2] = await pg`SELECT lease_expires_at > now() + interval '23 hours' AS kept FROM volume_commit_intents WHERE id = ${p.id}`;
  expect(r2!.kept).toBe(true);
});
