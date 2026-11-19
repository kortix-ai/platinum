// A node replica on a host declared lost. Its attachments are marked lost with
// the host's other mounts (markHostMountsLost: the uncommitted data went with
// it); the replica itself is fenced, its terminal state for "its host is
// gone", so it no longer holds the volume's (volume, host) slot or reads as a
// live writer. One already closing keeps waiting for its host (its last
// writes may still be on that host's overlay, as an unflushed mount's are),
// but its close is no longer sent again every ten minutes to a host that
// cannot answer.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let lostHost = '';
let liveHost = '';
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  lostHost = await makeHost(pg, { state: 'lost' });
  liveHost = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${lostHost}, ${liveHost})`;
  await pg`DELETE FROM hosts WHERE id IN (${lostHost}, ${liveHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function replica(hostId: string, state: string, updatedAgo = '0 seconds'): Promise<{ id: string; volumeId: string }> {
  const volumeId = newVolumeId();
  const head = newCommitId();
  vols.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volumeId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  const id = `vr_${volumeId.slice(4)}`;
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id, updated_at)
           VALUES (${id}, ${volumeId}, ${orgId}, ${hostId}, 2, ${state}, ${head}, now() - ${updatedAgo}::interval)`;
  return { id, volumeId };
}

const rrow = async (id: string) => (await pg`SELECT state, closed_at FROM volume_node_replicas WHERE id = ${id}`)[0]!;

dbTest('a lost host\'s open replicas are fenced; its closing ones wait, and those on a live host are left alone', async () => {
  const { fenceLostHostReplicas } = await import('./nodeReplicas');
  const open = await replica(lostHost, 'open');
  const opening = await replica(lostHost, 'opening');
  const closing = await replica(lostHost, 'closing');
  const elsewhere = await replica(liveHost, 'open');
  expect(await fenceLostHostReplicas()).toBeGreaterThanOrEqual(2);
  for (const r of [open, opening]) {
    const got = await rrow(r.id);
    expect(got.state).toBe('fenced');
    expect(got.closed_at).not.toBeNull();
  }
  expect(await rrow(closing.id)).toMatchObject({ state: 'closing', closed_at: null });
  expect(await rrow(elsewhere.id)).toMatchObject({ state: 'open', closed_at: null });
});

dbTest('a replica closing on a lost host is not sent its close again', async () => {
  const { reapIdleReplicas } = await import('./nodeReplicas');
  const closing = await replica(lostHost, 'closing', '11 minutes');
  const live = await replica(liveHost, 'closing', '11 minutes');
  await reapIdleReplicas();
  const sent = async (r: { id: string }) => (await pg`
    SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.replica.close' AND payload->>'replicaId' = ${r.id}`)[0]!.n;
  expect(await sent(closing)).toBe(0);
  expect(await sent(live)).toBe(1);
});
