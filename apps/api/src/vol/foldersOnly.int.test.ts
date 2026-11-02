// A drive mount's commit of its own folders' times alone (foldersOnly) is
// settled without a merge as a side commit, but taken onto the head when its
// base is the head: a lone writer's temp file made and removed between two
// commits looks the same, and a side commit there left its base behind the
// head for good. A sole writer (a root disk) is never foreign-only.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '', hostId = '', tpl = '';
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);
beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 3, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
});
afterAll(async () => { await pg.end(); });

async function oneMountVol(mountPath: string) {
  const vol = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode, mount_path)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive', ${mountPath === '/' ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${m}, ${vol}, ${orgId}, ${sbx}, ${hostId}, ${mountPath}, '', 1, ${head}, ${head}, 'mounted')`;
  return { vol, head, m };
}

const base = { sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, generation: 1 };

dbTest('a lone drive writer at head stays on the fast path through a folders-only commit', async () => {
  const { submitCommit } = await import('./commits');
  const g = await oneMountVol('/data');
  const c = newCommitId();
  const q1 = await submitCommit({ ...base, volumeId: g.vol, commitId: c, baseCommitId: g.head, mountId: g.m, hostId, imageSha: sha('2'), indexSha: sha('3'), foreignOnly: true, foldersOnly: true });
  expect(q1.outcome).toBe('fast');
  const d = newCommitId();
  const q2 = await submitCommit({ ...base, volumeId: g.vol, commitId: d, baseCommitId: c, mountId: g.m, hostId, imageSha: sha('4'), indexSha: sha('5') });
  expect(q2.outcome).toBe('fast');
  const [h] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${g.vol}`;
  expect(h.head_commit_id).toBe(d);
  const jobs = await pg`SELECT id FROM volume_merge_jobs WHERE volume_id = ${g.vol}`;
  expect(jobs.length).toBe(0);
});

dbTest('a foreign-only commit holding a copy is settled as a side commit, at head too', async () => {
  const { submitCommit } = await import('./commits');
  const g = await oneMountVol('/data');
  const c = newCommitId();
  const q1 = await submitCommit({ ...base, volumeId: g.vol, commitId: c, baseCommitId: g.head, mountId: g.m, hostId, imageSha: sha('2'), indexSha: sha('3'), foreignOnly: true });
  expect(q1.outcome).toBe('queued');
  const [j] = await pg`SELECT state FROM volume_merge_jobs WHERE side_commit_id = ${c}`;
  expect(j.state).toBe('done');
  const [h] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${g.vol}`;
  expect(h.head_commit_id).toBe(g.head);
});

dbTest('a drive-mode root disk is never foreign-only: its next commit is not fenced', async () => {
  const { submitCommit } = await import('./commits');
  const f = await oneMountVol('/');
  const a = newCommitId();
  const r1 = await submitCommit({ ...base, volumeId: f.vol, commitId: a, baseCommitId: f.head, mountId: f.m, hostId, imageSha: sha('2'), indexSha: sha('3'), foreignOnly: true, foldersOnly: true });
  expect(r1.outcome).toBe('fast');
  const b = newCommitId();
  const r2 = await submitCommit({ ...base, volumeId: f.vol, commitId: b, baseCommitId: a, mountId: f.m, hostId, imageSha: sha('4'), indexSha: sha('5') });
  expect(r2.outcome).toBe('fast');
  const c = newCommitId();
  const r3 = await submitCommit({ ...base, volumeId: f.vol, commitId: c, baseCommitId: b, mountId: f.m, hostId, imageSha: sha('6'), indexSha: sha('7'), foreignOnly: true });
  expect(r3.outcome).toBe('fast');
});
