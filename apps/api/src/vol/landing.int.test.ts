// A stop whose volumes' final commits land behind it (the completion's
// volLanding): the rows stay departing writers until the host reports the
// landing, never longer, and a landing that came first is not undone.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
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
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${orgId}`;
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

dbTest('a landing commit whose host went silent stays departing and is landed by another host', async () => {
  const { markLandingOnStop, departingWriters } = await import('./mounts');
  const { reconcileLandings, landAllowed, onLandComplete } = await import('./landing');
  const { __setHeartbeatWatch } = await import('./fastack');
  const { hostSubmitCommit } = await import('./hostApi');
  const r = await rig();
  const region = `e3b-${Date.now()}`;
  await pg`UPDATE hosts SET region = ${region}, regional_cache_enabled = true, vol_v = 16, state = 'ready' WHERE id = ${hostId}`;
  const commitId = newCommitId();
  const l2Sha = sha('9');
  const entry = { mountId: r.mount, generation: 3, commitId, l2Sha, l2Node: 'https://l2:8082' };
  await markLandingOnStop(hostId, r.sbx, [entry]);
  const stop = await makeHostCommand(pg, { hostId, sandboxId: r.sbx }, { op: 'sandbox.stop', status: 'done', finishedAt: new Date() });
  await pg`UPDATE host_commands SET result = ${pg.json({ volLanding: [entry] })} WHERE id = ${stop}`;
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${r.sbx}`;
  // The host goes silent: its row still holds the volume's writers back.
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '10 minutes', state = 'lost' WHERE id = ${hostId}`;
  await pg`UPDATE volume_mounts SET updated_at = now() - interval '1 minute' WHERE id = ${r.mount}`;
  expect((await departingWriters(r.vol)).mounts).toBe(1);
  const target = await makeHost(pg, { state: 'ready', region });
  await pg`UPDATE hosts SET regional_cache_enabled = true, vol_v = 16 WHERE id = ${target}`;
  __setHeartbeatWatch(Date.now() - 120_000);
  expect((await reconcileLandings()).dispatched).toBe(1);
  const [cmd] = await pg`SELECT id, host_id, payload FROM host_commands WHERE op = 'volume.land' AND payload->>'commitId' = ${commitId}`;
  expect(cmd!.host_id).toBe(target);
  expect(cmd!.payload).toMatchObject({ mountId: r.mount, generation: 3, fromHostId: hostId, l2Sha, l2Node: 'https://l2:8082', volumeId: r.vol });
  // One in flight at a time.
  expect((await reconcileLandings()).dispatched).toBe(0);
  // Only the asked host may submit it for the silent one, and only that commit.
  expect(await landAllowed(target, hostId, r.vol, commitId)).toBe(true);
  expect(await landAllowed(target, hostId, r.vol, newCommitId())).toBe(false);
  const other = await makeHost(pg, { state: 'ready', region });
  const refused = await hostSubmitCommit(other, { volumeId: r.vol, mountId: r.mount, commitId, landFor: hostId, imageSha: sha('5'), indexSha: sha('6'), sizeBytes: 1 });
  expect([403, 409]).toContain(refused.status);
  // Landed: the row ends as its host's own report would have ended it.
  await onLandComplete({ id: cmd!.id, hostId: target, payload: cmd!.payload }, 'done', { outcome: 'fast', commitId });
  expect((await stateOf(r.mount)).state).toBe('parked');
  expect((await departingWriters(r.vol)).mounts).toBe(0);
  await pg`DELETE FROM host_commands WHERE host_id IN (${target}, ${other})`;
  await pg`DELETE FROM hosts WHERE id IN (${target}, ${other})`;
  await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${hostId}`;
});
