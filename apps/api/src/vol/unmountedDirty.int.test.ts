// A closed mount whose close left more than one epoch to upload: the landing
// of the first must not end the row. A host that reports such a mount
// unmounted with bytes still to save (one from before vold said unflushed)
// keeps the row live and unflushed, so the volume's live mounts stay above 0
// and its delete waits; the last landing's clean unmounted report ends it.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
const vols: string[] = [];

async function makeVolumeAndMount(): Promise<{ volId: string; mountId: string }> {
  const volId = newVolumeId();
  const commitId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${commitId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'e'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${commitId} WHERE id = ${volId}`;
  vols.push(volId);
  // Its sandbox is gone (deleted): an unmounted report ends the row.
  const mountId = `vm_ud_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes)
           VALUES (${mountId}, ${volId}, ${orgId}, ${`sbx_ud_gone_${Date.now()}`}, ${hostId}, '/workspace', 1, ${commitId}, ${commitId}, 'unflushed', 2147483648)`;
  return { volId, mountId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('an unmounted report that still holds bytes keeps the mount live and unflushed until the last landing', async () => {
  const { reportMount } = await import('./mounts');
  const { liveMountCounts } = await import('./service');
  const { volId, mountId } = await makeVolumeAndMount();

  // First of two queued epochs landed; the second (1 GiB) is still uploading.
  expect(await reportMount(hostId, mountId, { state: 'unmounted', generation: 1, dirtyBytes: 1073741824, lastCommitId: 'vc_first' })).toBe(true);
  let [row] = await pg`SELECT state, unmounted_at, dirty_bytes, last_commit_id FROM volume_mounts WHERE id = ${mountId}`;
  expect(row).toMatchObject({ state: 'unflushed', unmounted_at: null, last_commit_id: 'vc_first' });
  expect(Number(row.dirty_bytes)).toBe(1073741824);
  expect((await liveMountCounts([volId])).get(volId)).toBe(1);

  // The last landing: clean.
  expect(await reportMount(hostId, mountId, { state: 'unmounted', generation: 1, dirtyBytes: 0, lastCommitId: 'vc_last' })).toBe(true);
  [row] = await pg`SELECT state, unmounted_at, dirty_bytes FROM volume_mounts WHERE id = ${mountId}`;
  expect(row.state).toBe('unmounted');
  expect(row.unmounted_at).not.toBeNull();
  expect(Number(row.dirty_bytes)).toBe(0);
  expect((await liveMountCounts([volId])).get(volId) ?? 0).toBe(0);
});

dbTest('a clean close that counts only thaw noise (an older host) still ends the mount', async () => {
  const { reportMount } = await import('./mounts');
  const { mountId } = await makeVolumeAndMount();
  expect(await reportMount(hostId, mountId, { state: 'unmounted', generation: 1, dirtyBytes: 8192 })).toBe(true);
  const [row] = await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${mountId}`;
  expect(row.state).toBe('unmounted');
  expect(row.unmounted_at).not.toBeNull();
});
