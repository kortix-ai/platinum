// The volume half of a start: the enqueue re-points every live private mount
// at its volume's head (next generation, pending), and the host's `mounted`
// report of the memory resume puts the row back on the generation it runs. A
// report refreshes the heartbeat of a temporary volume and writes nothing to
// any other volume.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
const vols: string[] = [];

async function makeVolume(temporary: boolean): Promise<{ volId: string; oldId: string; headId: string }> {
  const volId = newVolumeId();
  const oldId = newCommitId();
  const headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, temporary)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 2, 'git', ${temporary})`;
  for (const [id, seq, c] of [[oldId, 1, '1'], [headId, 2, '2']] as const) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${volId}, ${orgId}, ${seq}, true, 'init', 'system', ${sha(c)}, ${sha('e')}, 1073741824, true)`;
  }
  // The head moved past the commit the mount runs (another writer, or the stop's own final commit).
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  vols.push(volId);
  return { volId, oldId, headId };
}

async function makeMount(volId: string, commitId: string, sandboxId: string, mountPath: string): Promise<string> {
  const id = `vm_rp_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${id}, ${volId}, ${orgId}, ${sandboxId}, ${hostId}, ${mountPath}, 3, ${commitId}, ${commitId}, 'mounted')`;
  return id;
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

dbTest('a start re-points every private mount at its head; the resume report puts it back on the generation it runs', async () => {
  const { volMountsForCommand, reportMount } = await import('./mounts');
  const { db } = await import('../db/client');
  const a = await makeVolume(false);
  const b = await makeVolume(false);
  const sandboxId = `sbx_rp_${Date.now()}`;
  const ma = await makeMount(a.volId, a.oldId, sandboxId, '/workspace');
  const mb = await makeMount(b.volId, b.oldId, sandboxId, '/data');

  const boot = await volMountsForCommand(db, sandboxId, hostId, 'sandbox.start', true);
  expect(boot.hasRw).toBe(true);
  const byId = new Map(boot.volMounts!.map((m) => [(m as import('./mounts').VolMount).mountId, m as import('./mounts').VolMount]));
  expect(byId.get(ma)!.commit.commitId).toBe(a.headId);
  expect(byId.get(mb)!.commit.commitId).toBe(b.headId);
  expect(byId.get(ma)!.generation).toBe(4);
  expect(byId.get(ma)!.commit.imageSha).toBe(sha('2'));
  const [row] = await pg`SELECT state, generation, prev_generation, mounted_commit_id, base_commit_id, prev_mounted_commit_id FROM volume_mounts WHERE id = ${ma}`;
  expect(row).toMatchObject({ state: 'pending', generation: 4, prev_generation: 3, mounted_commit_id: a.headId, base_commit_id: a.headId, prev_mounted_commit_id: a.oldId });

  // The memory resume runs generation 3 on the old commit and says so.
  expect(await reportMount(hostId, ma, { state: 'mounted', generation: 3, mountedCommitId: a.oldId, baseCommitId: a.oldId })).toBe(true);
  const [back] = await pg`SELECT state, generation, mounted_commit_id FROM volume_mounts WHERE id = ${ma}`;
  expect(back).toMatchObject({ state: 'mounted', generation: 3, mounted_commit_id: a.oldId });
  const [v] = await pg`SELECT temp_heartbeat_at FROM volumes WHERE id = ${a.volId}`;
  expect(v!.temp_heartbeat_at).toBeNull();
});

dbTest('a mount report keeps a temporary volume alive', async () => {
  const { reportMount } = await import('./mounts');
  const t = await makeVolume(true);
  const mt = await makeMount(t.volId, t.headId, `sbx_rpt_${Date.now()}`, '/scratch');
  expect(await reportMount(hostId, mt, { state: 'mounted', generation: 3, mountedCommitId: t.headId })).toBe(true);
  const [v] = await pg`SELECT temp_heartbeat_at FROM volumes WHERE id = ${t.volId}`;
  expect(v!.temp_heartbeat_at).not.toBeNull();
});

dbTest('a boot op on a sandbox without live mounts answers nothing and writes nothing', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  expect(await volMountsForCommand(db, `sbx_none_${Date.now()}`, hostId, 'sandbox.start', true)).toEqual({ volMounts: null, hasRw: false });
});

dbTest('a cold boot of a sandbox that already ran re-points its ordinary mounts; the root disk and a fresh create open as written', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  // A root-volume start boots with sandbox.create on the host it placed: the
  // root disk was re-pointed there at head (rootVolume.ts repointRootMount);
  // the data mount was parked by the stop on its last host, its base moved by
  // the stop's final commit while it still names the commit of the first boot.
  const lastHost = await makeHost(pg, { state: 'ready' });
  const root = await makeVolume(false);
  const data = await makeVolume(false);
  const fresh = await makeVolume(false);
  const sandboxId = `sbx_rpc_${Date.now()}`;
  const mid = () => `vm_rp_${Math.random().toString(36).slice(2, 12)}`;
  const [mr, md, mf] = [mid(), mid(), mid()];
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mr}, ${root.volId}, ${orgId}, ${sandboxId}, ${hostId}, '/', 2, ${root.headId}, ${root.headId}, 'pending')`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${md}, ${data.volId}, ${orgId}, ${sandboxId}, ${lastHost}, '/mnt/v', 1, ${data.headId}, ${data.oldId}, 'parked')`;
  // A row a create just wrote on this host opens at the commit it was prepared on.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mf}, ${fresh.volId}, ${orgId}, ${sandboxId}, ${hostId}, '/mnt/f', 1, ${fresh.oldId}, ${fresh.oldId}, 'pending')`;
  try {
    const boot = await volMountsForCommand(db, sandboxId, hostId, 'sandbox.create', true);
    const byId = new Map(boot.volMounts!.map((m) => [(m as import('./mounts').VolMount).mountId, m as import('./mounts').VolMount]));
    expect(byId.get(mr)!).toMatchObject({ generation: 2, commit: { commitId: root.headId } });
    expect(byId.get(md)!).toMatchObject({ generation: 2, baseCommitId: data.headId, commit: { commitId: data.headId } });
    expect(byId.get(mf)!).toMatchObject({ generation: 1, commit: { commitId: fresh.oldId } });
    const [row] = await pg`SELECT state, host_id, generation, mounted_commit_id, base_commit_id FROM volume_mounts WHERE id = ${md}`;
    expect(row).toMatchObject({ state: 'pending', host_id: hostId, generation: 2, mounted_commit_id: data.headId, base_commit_id: data.headId });
    const [f] = await pg`SELECT generation, mounted_commit_id FROM volume_mounts WHERE id = ${mf}`;
    expect(f).toMatchObject({ generation: 1, mounted_commit_id: fresh.oldId });
  } finally {
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM hosts WHERE id = ${lastHost}`;
  }
});

dbTest('a failed boot retried on another host re-points the root disk the failure parked on its last host', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const lastHost = await makeHost(pg, { state: 'ready' });
  const root = await makeVolume(false);
  const sandboxId = `sbx_rpf_${Date.now()}`;
  const mr = `vm_rp_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mr}, ${root.volId}, ${orgId}, ${sandboxId}, ${lastHost}, '/', 1, ${root.oldId}, ${root.oldId}, 'parked')`;
  try {
    const boot = await volMountsForCommand(db, sandboxId, hostId, 'sandbox.create', true);
    expect(boot.volMounts!.find((m) => m.mountId === mr)).toMatchObject({ root: true, generation: 2, commit: { commitId: root.headId } });
    const [row] = await pg`SELECT state, host_id, generation, mounted_commit_id FROM volume_mounts WHERE id = ${mr}`;
    expect(row).toMatchObject({ state: 'pending', host_id: hostId, generation: 2, mounted_commit_id: root.headId });
  } finally {
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM hosts WHERE id = ${lastHost}`;
  }
});

dbTest('a node attachment a stop parked is placed again on the host a root-volume start chose, never listed on its last host\'s replica', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const lastHost = await makeHost(pg, { state: 'ready' });
  const root = await makeVolume(false);
  const shared = await makeVolume(false);
  const sandboxId = `sbx_rpn_${Date.now()}`;
  const replica = `vnr_rp_${Math.random().toString(36).slice(2, 12)}`;
  const mid = () => `vm_rp_${Math.random().toString(36).slice(2, 12)}`;
  const [mr, mn] = [mid(), mid()];
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${replica}, ${shared.volId}, ${orgId}, ${lastHost}, 1, 'open')`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mr}, ${root.volId}, ${orgId}, ${sandboxId}, ${hostId}, '/', 2, ${root.headId}, ${root.headId}, 'pending')`;
  // The stop parked it and kept its replica on the last host.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state,
                                      share_requested, share_effective, replica_id)
           VALUES (${mn}, ${shared.volId}, ${orgId}, ${sandboxId}, ${lastHost}, '/mnt/n', 1, ${shared.oldId}, ${shared.oldId}, 'parked',
                   'node', 'node', ${replica})`;
  try {
    const boot = await volMountsForCommand(db, sandboxId, hostId, 'sandbox.create', true);
    const entry = boot.volMounts!.find((m) => m.mountId === mn) as any;
    expect(entry).toBeDefined();
    expect(entry.replicaId).not.toBe(replica);
    const [row] = await pg`SELECT state, host_id, replica_id FROM volume_mounts WHERE id = ${mn}`;
    expect(row).toMatchObject({ state: 'pending', host_id: hostId });
    expect(row!.replica_id).not.toBe(replica);
    // Placed private here (no replica on this host): it opens at head like any private mount.
    if (!('share' in entry)) expect(entry.commit.commitId).toBe(shared.headId);
  } finally {
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${shared.volId}`;
    await pg`DELETE FROM hosts WHERE id = ${lastHost}`;
  }
});
