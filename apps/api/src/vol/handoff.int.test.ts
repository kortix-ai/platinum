// Publish-and-wait against a real schema: a wait on a side commit ends once
// the mount shows the head that merged it, not before, and not on an older head.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function commit(volumeId: string, id: string, seq: number | null, mergedFrom: string[] = []) {
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, merged_from, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${id}, ${volumeId}, ${orgId}, ${seq}, ${seq != null}, ${seq == null ? 'side' : seq === 1 ? 'init' : 'merge'},
             ${pg.json(mergedFrom)}, 'system', ${sha('a')}, ${sha('e')}, 1, true)`;
}

async function mount(volumeId: string, at: string, state = 'mounted') {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, mounted_commit_id, state)
           VALUES (${id}, ${volumeId}, ${orgId}, ${'sbx_' + id.slice(3)}, ${hostId}, '/data', false, 1, ${at}, ${state})`;
  return id;
}

dbTest('a wait on a side commit ends when the mount shows the head that merged it', async () => {
  const { waitApplied } = await import('./handoff');
  const { notifyVol, appliedKey } = await import('./events');
  const v = newVolumeId();
  vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${v}, ${orgId}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1)`;
  const h1 = newCommitId(), side = newCommitId(), h2 = newCommitId(), h3 = newCommitId();
  await commit(v, h1, 1);
  await commit(v, side, null);
  const reader = await mount(v, h1);
  const parked = await mount(v, h1, 'parked'); // a stopped sandbox: not waited on

  // Still merging: nothing contains it yet.
  let r = await waitApplied(v, side, reader, 200);
  expect(r.applied).toBe(false);
  expect(r.head_commit_id).toBeNull();

  // Merged into h2; the reader still shows h1.
  await commit(v, h2, 2, [side]);
  r = await waitApplied(v, side, null, 200);
  expect(r).toMatchObject({ applied: false, head_commit_id: h2 });
  expect(r.mounts.map((m) => m.mount_id)).toEqual([reader]);

  // The reader's sync lands h2: the wait ends at once on the notify.
  const t0 = Date.now();
  setTimeout(async () => {
    await pg`UPDATE volume_mounts SET mounted_commit_id = ${h2} WHERE id = ${reader}`;
    notifyVol(appliedKey(v));
  }, 300);
  r = await waitApplied(v, side, null, 10_000);
  expect(r.applied).toBe(true);
  expect(Date.now() - t0).toBeLessThan(1_500);

  // A later head also holds it; the head itself is a valid barrier too.
  await commit(v, h3, 3);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h3} WHERE id = ${reader}`;
  expect((await waitApplied(v, h2, reader, 0)).applied).toBe(true);
  expect((await waitApplied(v, h3, reader, 0)).applied).toBe(true);
  expect((await waitApplied(v, h3, parked, 0)).applied).toBe(false);

  // A side commit whose merge changed nothing: its job names the head it left.
  const noop = newCommitId();
  await commit(v, noop, null);
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, attempts, result_commit_id, finished_at)
           VALUES (${newMergeJobId()}, ${v}, ${noop}, 'done', 1, ${h3}, now())`;
  expect(await waitApplied(v, noop, reader, 0)).toMatchObject({ applied: true, head_commit_id: h3 });

  await expect(waitApplied(v, newCommitId(), reader, 0)).rejects.toMatchObject({ code: 'commit_not_found' });
  await expect(waitApplied(v, h2, newMountId(), 0)).rejects.toMatchObject({ code: 'mount_not_found' });
});
