// Adversarial review of givenBase (staleMountMerge.int.test.ts): two ways a
// mount that was never given a head commit can still delete that commit's
// files. Both are the 2026-10-25 shape (files-API uploads move head from B to
// H; a mount that holds only B commits) and both fail on 8d3dbf096.
//
//  1. The start marks H as given before the host has it. volMountsForCommand
//     writes mounted_commit_id = base_commit_id = H for every row of a start,
//     but a memory resume brings the guest back on the generation the
//     snapshot was taken on (B). Until the resumed host's mounted report
//     lands, givenBase trusts the row, so a commit of that generation naming
//     H is taken at its word: a fast commit of a tree without H's files.
//
//  2. Removed copies bypass the base entirely. A drive-mode commit's
//     stats.removed_copies go to the merge as they are, and the gateway
//     deletes every head path whose vid matches. A mount the sync never gave
//     H can name H's files (an adopt record restored into the wrong
//     generation, a buggy host), and each is deleted.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sbxs: string[] = [];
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

let shaN = 0;
async function volume(syncMode: 'git' | 'drive') {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, ${syncMode})`;
  shaN++;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha(String(shaN % 10))}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const mount = newMountId();
  const sandboxId = 'sbx_' + mount.slice(3);
  sbxs.push(sandboxId);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${sandboxId}, ${hostId}, '/home/dev', 1, ${b}, ${b}, 'mounted')`;
  return { id, b, mount, sandboxId };
}

let apiN = 0;
async function apiCommit(volumeId: string, base: string): Promise<string> {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  const img = sha('abcdef'[apiN++ % 6]!);
  const r = await submitCommit({ volumeId, commitId: id, baseCommitId: base, imageSha: img, indexSha: img,
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 21513, authorKind: 'api_key', headKind: 'api' });
  expect(r.outcome).toBe('fast');
  return id;
}

async function mountCommit(volumeId: string, mountId: string, base: string, extra: Record<string, unknown> = {}) {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  const r = await submitCommit({ volumeId, commitId: id, baseCommitId: base, mountId, hostId, sandboxId: 'sbx_' + mountId.slice(3),
    imageSha: sha('m'), indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 9376, authorKind: 'sandbox', ...extra });
  return { id, r };
}

async function mergePayloadJob(volumeId: string, sideId: string): Promise<any> {
  const { dispatchMerge } = await import('./commits');
  await dispatchMerge(volumeId);
  for (let i = 0; i < 100; i++) {
    const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${volumeId}`;
    for (const row of rows) {
      const job = ((row.payload as any).jobs ?? []).find((j: any) => j.side.commitId === sideId);
      if (job) return job;
    }
    await Bun.sleep(20);
  }
  return null;
}

dbTest('a start does not make a head the resumed generation never had count as given', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const v = await volume('git');
  // Stopped (the memory image holds generation 1 on B); the files API moves head to H.
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  // The start re-points the row at H, generation 2, before any host has it.
  await db.transaction((tx: any) => volMountsForCommand(tx, v.sandboxId, hostId, 'sandbox.start', true));
  const [row] = await pg`SELECT generation, mounted_commit_id, base_commit_id FROM volume_mounts WHERE id = ${v.mount}`;
  expect([row!.generation, row!.mounted_commit_id, row!.base_commit_id]).toEqual([2, h, h]);
  // The host resumes from memory on generation 1 (still B) and, before its
  // mounted report lands, that generation commits naming H.
  const { id, r } = await mountCommit(v.id, v.mount, h, { generation: 1 });
  const [head] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  const [side] = await pg`SELECT base_id FROM volume_commits WHERE id = ${id}`;
  // Taken at its word this is a fast commit: head becomes generation 1's
  // tree, which lacks every file H added.
  expect(r.outcome).toBe('queued');
  expect(head!.head_commit_id).toBe(h);
  expect(side!.base_id).toBe(v.b);
});

dbTest('removed copies a mount names from a head commit it was never given never reach the merge', async () => {
  const v = await volume('drive');
  // The files API adds H's files; no sync ever gave this mount H.
  const h = await apiCommit(v.id, v.b);
  const removed = Array.from({ length: 3 }, (_, i) => ({ path: `uploads/f${i}.bin`, vid: h.slice(3) }));
  const { id, r } = await mountCommit(v.id, v.mount, v.b, { stats: { removed_copies: removed } });
  expect(r.outcome).toBe('queued');
  const job = await mergePayloadJob(v.id, id);
  expect(job.base.commitId).toBe(v.b);
  // The gateway removes each path while head holds exactly that vid: here,
  // every file H uploaded. A mount can only have removed a copy of a version
  // it was given (mounted, synced, pulled), never one of H.
  expect(job.removed ?? []).toEqual([]);
});
