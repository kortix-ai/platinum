// A stop whose volumes' final commits land behind it (the completion's
// volLanding): the rows stay departing writers until the host reports the
// landing, never longer, and a landing that came first is not undone.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let templateId = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, {});
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const s of sandboxesMade) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume, a stopping sandbox and its mounted row at generation 3. */
async function rig() {
  const vol = newVolumeId();
  const head = newCommitId();
  vols.push(vol);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopping' });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${vol}, ${orgId}, ${sbx}, ${hostId}, '/data', 3, ${head}, ${head}, 'mounted')`;
  return { vol, head, sbx, mount };
}

const stateOf = async (id: string) => (await pg`SELECT state, error FROM volume_mounts WHERE id = ${id}`)[0] as { state: string; error: string | null };

dbTest('a landing mount is a departing writer until its host reports the landing', async () => {
  const { markLandingOnStop, sandboxLandingMounts, waitForLandingMounts, reportMount, onSandboxState, LANDING_ERROR } = await import('./mounts');
  const r = await rig();
  const landing = newCommitId();
  await markLandingOnStop(hostId, r.sbx, [{ mountId: r.mount, generation: 3, commitId: landing }]);
  expect(await stateOf(r.mount)).toEqual({ state: 'unflushed', error: LANDING_ERROR });
  // The stop's own completion does not park it.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${r.sbx}`;
  await onSandboxState(r.sbx, 'stopped');
  expect((await stateOf(r.mount)).state).toBe('unflushed');
  expect(await sandboxLandingMounts(r.sbx)).toEqual([r.mount]);
  // A start waits; the host's report of the landing ends the wait.
  const waited = waitForLandingMounts([r.mount], 5_000);
  await new Promise((res) => setTimeout(res, 150));
  await reportMount(hostId, r.mount, { state: 'unmounted', generation: 3, dirtyBytes: 0, lastCommitId: landing });
  expect(await waited).toBe(true);
  expect((await stateOf(r.mount)).state).toBe('parked');
  expect(await sandboxLandingMounts(r.sbx)).toEqual([]);
});

dbTest('a commit that already landed leaves the row as its report left it', async () => {
  const { markLandingOnStop, reportMount } = await import('./mounts');
  const r = await rig();
  const landed = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${landed}, ${r.vol}, ${orgId}, 2, true, 'fast', 'system', ${sha('3')}, ${sha('4')}, 1073741824, false)`;
  // Landed and reported before the completion arrived.
  await reportMount(hostId, r.mount, { state: 'unmounted', generation: 3, dirtyBytes: 0, lastCommitId: landed });
  expect((await stateOf(r.mount)).state).toBe('parked');
  await markLandingOnStop(hostId, r.sbx, [{ mountId: r.mount, generation: 3, commitId: landed }]);
  expect((await stateOf(r.mount)).state).toBe('parked');
  // Landed, its report still on the way: the row is not marked either.
  const r2 = await rig();
  await pg`UPDATE volume_commits SET volume_id = ${r2.vol} WHERE id = ${landed}`;
  await markLandingOnStop(hostId, r2.sbx, [{ mountId: r2.mount, generation: 3, commitId: landed }]);
  expect((await stateOf(r2.mount)).state).toBe('mounted');
});

dbTest('a landing entry for another host or generation changes nothing', async () => {
  const { markLandingOnStop } = await import('./mounts');
  const r = await rig();
  const other = await makeHost(pg, { state: 'ready' });
  await markLandingOnStop(other, r.sbx, [{ mountId: r.mount, generation: 3, commitId: newCommitId() }]);
  await markLandingOnStop(hostId, r.sbx, [{ mountId: r.mount, generation: 2, commitId: newCommitId() }]);
  expect((await stateOf(r.mount)).state).toBe('mounted');
  await pg`DELETE FROM hosts WHERE id = ${other}`;
});
