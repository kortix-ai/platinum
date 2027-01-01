// A read-only mount opened at a tag serves that commit for its whole life:
// the create, every later boot (start, resume) and the host's head lookup all
// answer with the tagged commit while the volume's head moves on.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let oldId = '';
let headId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  volId = newVolumeId();
  oldId = newCommitId();
  headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 2)`;
  for (const [id, seq, c] of [[oldId, 1, '1'], [headId, 2, '2']] as const) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${volId}, ${orgId}, ${seq}, true, 'init', 'system', ${sha(c)}, ${sha('e')}, 1073741824, true)`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${volId}, 'v1', ${oldId})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_tags WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a read-only mount at a tag stays on the tagged commit across boots and pulls', async () => {
  const { parseSandboxVolumes, prepareMounts, insertMountRows, volMountsForCommand } = await import('./mounts');
  const { hostMountHead } = await import('./hostApi');
  const { db } = await import('../db/client');

  expect(() => parseSandboxVolumes({ '/a': { volume: volId, ref: 'v1' } })).toThrow(/read-only/);
  const specs = parseSandboxVolumes({ '/a': { volume: volId, read_only: true, ref: 'v1' } });
  await expect(prepareMounts(orgId, [{ ...specs[0]!, ref: 'nope' }], { subimageWaitMs: 0, mayCreateSubdirs: false })).rejects.toThrow(/not a tag or commit/);

  const prepared = await prepareMounts(orgId, specs, { subimageWaitMs: 0, mayCreateSubdirs: false });
  expect(prepared[0]!.commit.commitId).toBe(oldId);
  const sandboxId = `sbx_mountref_${Date.now()}`;
  const [row] = await db.transaction((tx: any) => insertMountRows(tx, sandboxId, orgId, hostId, prepared));
  expect(row!.pinnedCommitId).toBe(oldId);

  // A later boot re-points live mounts; a pinned one stays on its commit.
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sandboxId, hostId, 'sandbox.start', true));
  expect(boot.volMounts!.map((m) => (m as import('./mounts').VolMount).commit.commitId)).toEqual([oldId]);

  // The host's head lookup (a pull after resume) answers with the pinned commit.
  const head = await hostMountHead(hostId, row!.id, { waitMs: '0' });
  expect((head.body as any).head.commitId).toBe(oldId);
});

// Mounting a commit retention let go must not take it back out of retention:
// the mount is refused and the commit stays expired. A mount row naming
// another volume's commit serves nothing.
dbTest('an expired commit is refused as a ref and stays expired; a pinned commit must be the mount\'s volume\'s', async () => {
  const { parseSandboxVolumes, prepareMounts, pinnedRefFor } = await import('./mounts');
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${oldId}`;
  try {
    const specs = parseSandboxVolumes({ '/a': { volume: volId, read_only: true, ref: oldId } });
    await expect(prepareMounts(orgId, specs, { subimageWaitMs: 0, mayCreateSubdirs: false })).rejects.toMatchObject({ status: 409, code: 'ref_expired' });
    const [c] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${oldId}`;
    expect(c!.expired_at).not.toBeNull();
  } finally {
    await pg`UPDATE volume_commits SET expired_at = NULL WHERE id = ${oldId}`;
  }
  const row = { volumeId: newVolumeId(), pinnedCommitId: oldId, subPath: '' } as any;
  expect(await pinnedRefFor(row)).toBeNull();
  expect((await pinnedRefFor({ ...row, volumeId: volId }))!.ref.commitId).toBe(oldId);
});
