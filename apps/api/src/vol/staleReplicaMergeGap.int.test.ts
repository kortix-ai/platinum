// The stale-mount fix for node-share replicas (fix/vol-stale-mount-merge):
// givenBase and givenRemovedCopies judged only mounts with a volume_mounts
// row; a replica (vnr_, volume_node_replicas) has none, so a replica opened
// at B whose commit named a newer head H was a fast commit of a tree without
// H's files: the 2026-10-25 shape on node share (failed on b299fb480). A
// replica epoch is now held to what the control plane recorded it was given
// (commits.ts givenOf): the commit its open was dispatched at, the head its
// syncs reached, the heads and change-log rows handed to its host, and its
// own commits of that epoch.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let host2 = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  host2 = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id IN (${hostId}, ${host2})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_drive_log WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${host2})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${host2})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a node replica\'s commit naming a head it was never given is not taken at its word', async () => {
  const { submitCommit } = await import('./commits');
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const replica = 'vnr_' + newCommitId().slice(3);
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id)
           VALUES (${replica}, ${id}, ${orgId}, ${hostId}, 1, 'open', ${b})`;
  // The files API moves head to H; the replica is never synced to it.
  const h = newCommitId();
  expect((await submitCommit({ volumeId: id, commitId: h, baseCommitId: b, imageSha: sha('a'), indexSha: sha('a'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 21513, authorKind: 'api_key', headKind: 'api' })).outcome).toBe('fast');
  const side = newCommitId();
  const r = await submitCommit({ volumeId: id, commitId: side, baseCommitId: h, mountId: replica, hostId, sandboxId: null,
    imageSha: sha('m'), indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 9376, authorKind: 'system', generation: 1 });
  const [head] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}`;
  expect(r.outcome).toBe('queued');
  expect(head!.head_commit_id).toBe(h);
});

// ── edge cases: what a replica epoch was given ───────────────────────────
//
// The record: open_commit_id (written with the epoch when the open is
// dispatched), mounted_commit_id (its syncs; reset by a reopen), the heads
// and change-log rows handed to its host (reset by a reopen), and its own
// commits of this epoch (volume_commits.generation).

let shaN = 0;
async function volume() {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  shaN++;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha(String(shaN % 10))}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  return { id, b };
}

/** A replica as placeReplica opens it: the open dispatched at `open`, not yet reported. */
async function replicaAt(volumeId: string, host: string, open: string | null, mounted: string | null = null): Promise<string> {
  const id = 'vnr_' + newCommitId().slice(3);
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, open_commit_id, mounted_commit_id)
           VALUES (${id}, ${volumeId}, ${orgId}, ${host}, 1, ${mounted ? 'open' : 'opening'}, ${open}, ${mounted})`;
  return id;
}

async function placed(volumeId: string, host: string) {
  const { placeReplica } = await import('./nodeReplicas');
  const { db } = await import('../db/client');
  const p = await db.transaction((tx: any) => placeReplica(tx, { id: volumeId, orgId }, host));
  if (!('replica' in p)) throw new Error(`not placed: ${p.reason}`);
  return p.replica;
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

let repN = 0;
async function replicaCommit(volumeId: string, replica: string, base: string, extra: Record<string, unknown> = {}) {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  const img = sha('ghijkl'[repN++ % 6]!);
  const r = await submitCommit({ volumeId, commitId: id, baseCommitId: base, mountId: replica, hostId, sandboxId: null,
    imageSha: img, indexSha: img, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 9376, authorKind: 'system', generation: 1, ...extra });
  return { id, r };
}

async function commitRow(id: string) {
  const [c] = await pg`SELECT base_id, on_head, generation, stats FROM volume_commits WHERE id = ${id}`;
  return c!;
}
async function headOf(volumeId: string) {
  const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${volumeId}`;
  return v!.head_commit_id as string;
}
async function replicaRow(id: string) {
  const [r] = await pg`SELECT * FROM volume_node_replicas WHERE id = ${id}`;
  return r!;
}

dbTest('a replica\'s open is recorded with its epoch: a commit before the open reports is judged against it, not taken at its word', async () => {
  const v = await volume();
  const r = await placed(v.id, hostId);
  expect(r.epoch).toBe(1);
  expect((await replicaRow(r.id)).open_commit_id).toBe(v.b);
  expect((await replicaRow(r.id)).mounted_commit_id).toBeNull();
  const h = await apiCommit(v.id, v.b);
  const named = await replicaCommit(v.id, r.id, h);
  expect(named.r.outcome).toBe('queued');
  expect(await headOf(v.id)).toBe(h);
  expect((await commitRow(named.id)).base_id).toBe(v.b);
  expect((await commitRow(named.id)).stats.declared_base_id).toBe(h);
  expect((await commitRow(named.id)).generation).toBe(1);
  // Its own commit of this epoch is what it holds.
  const next = await replicaCommit(v.id, r.id, named.id);
  expect((await commitRow(next.id)).base_id).toBe(named.id);
});

dbTest('a replica the control plane knows nothing of is refused (retryable), never fast-forwarded', async () => {
  const v = await volume();
  const r = await replicaAt(v.id, hostId, null);
  const h = await apiCommit(v.id, v.b);
  const refused = await replicaCommit(v.id, r, h).then(() => null, (e) => e);
  expect(refused?.status).toBe(409);
  expect(refused?.code).toBe('base_not_given');
  expect(refused?.extra?.retryable).toBe(true);
  expect(await headOf(v.id)).toBe(h);
  // The open's report lands (mounted at B): the retry is merged against B.
  const { hostReportMount } = await import('./hostApi');
  expect((await hostReportMount(hostId, r, { state: 'mounted', generation: 1, mountedCommitId: v.b })).status).toBe(200);
  const retry = await replicaCommit(v.id, r, h);
  expect(retry.r.outcome).toBe('queued');
  expect((await commitRow(retry.id)).base_id).toBe(v.b);
});

dbTest('a mounted report of another epoch says nothing of what this epoch holds', async () => {
  const { hostReportMount } = await import('./hostApi');
  const v = await volume();
  const r = await replicaAt(v.id, hostId, null);
  const h = await apiCommit(v.id, v.b);
  expect((await hostReportMount(hostId, r, { state: 'mounted', generation: 2, mountedCommitId: h })).status).toBe(200);
  expect((await hostReportMount(hostId, r, { state: 'mounted', mountedCommitId: h })).status).toBe(200);
  expect((await replicaRow(r)).mounted_commit_id).toBeNull();
});

dbTest('epoch switch: a reopened replica is fenced at its old epoch and never holds the old epoch\'s commits or reads', async () => {
  const { hostMountHead } = await import('./hostApi');
  const { hostReadDriveLog } = await import('./driveLog');
  const v = await volume();
  const r = await placed(v.id, hostId);
  // Epoch 1: a side commit S1 (head moved meanwhile, so it waits for its merge).
  const h = await apiCommit(v.id, v.b);
  const s1 = await replicaCommit(v.id, r.id, v.b);
  expect(s1.r.outcome).toBe('queued');
  // Epoch 1 read the head and the log.
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, vid)
           VALUES (${v.id}, 3, ${'op3_' + v.id}, 'shared/x.txt', 'put', ${h}, ${sha('3')}, ${sha('4')}, 'vm_other', ${newCommitId().slice(3)})`;
  expect((await hostMountHead(hostId, r.id, { waitMs: '0' })).status).toBe(200);
  expect((await hostReadDriveLog(hostId, r.id, { after: '0' })).status).toBe(200);
  expect(Number((await replicaRow(r.id)).synced_head_seq)).toBe(2);
  expect(Number((await replicaRow(r.id)).drive_log_read_seq)).toBe(3);
  // Closed and reopened on the same host: epoch 2 opens at head (H, S1 not merged).
  await pg`UPDATE volume_node_replicas SET state = 'closed', closed_at = now() WHERE id = ${r.id}`;
  const r2 = await placed(v.id, hostId);
  expect([r2.id, r2.epoch]).toEqual([r.id, 2]);
  const row = await replicaRow(r.id);
  expect([row.open_commit_id, row.mounted_commit_id, row.synced_head_seq, row.drive_log_read_seq]).toEqual([h, null, null, null]);
  // Epoch 1's late commit is fenced.
  const late = await replicaCommit(v.id, r.id, s1.id, { generation: 1 }).then(() => null, (e) => e);
  expect(late?.code).toBe('mount_fenced');
  // Epoch 2 naming its epoch-1 side commit: that tree holds S1's files, which
  // epoch 2 never had (S1 was not on head when it opened); against it the
  // merge would delete them once S1 lands. Clamped to what epoch 2 opened at.
  const named = await replicaCommit(v.id, r.id, s1.id, { generation: 2 });
  expect(named.r.outcome).toBe('queued');
  expect((await commitRow(named.id)).base_id).toBe(h);
  expect((await commitRow(named.id)).stats.declared_base_id).toBe(s1.id);
  // Removed copies: S1's version (epoch 1's own, never on head for epoch 2)
  // and the log row epoch 1 read are dropped; H's version (opened at) and
  // epoch 2's own are kept.
  const own2 = await replicaCommit(v.id, r.id, named.id, { generation: 2 });
  const removed = [
    { path: 'a/s1.txt', vid: s1.id.slice(3) },
    { path: 'a/h.txt', vid: h.slice(3) },
    { path: 'a/own2.txt', vid: own2.id.slice(3) },
  ];
  const c = await replicaCommit(v.id, r.id, own2.id, { generation: 2, stats: { removed_copies: removed } });
  expect((await commitRow(c.id)).stats.removed_copies).toEqual([removed[1], removed[2]]);
  expect((await commitRow(c.id)).stats.removed_copies_dropped).toBe(1);
});

dbTest('cross-node change-log ordering: a replica may remove a copy only of a version the log (or a push) already handed it', async () => {
  const { hostReadDriveLog, recordLogHanded } = await import('./driveLog');
  const v = await volume();
  const r1 = await replicaAt(v.id, hostId, v.b, v.b);
  const r2 = await replicaAt(v.id, host2, v.b, v.b);
  // r1 (node 1) commits twice; each lands in the log before its merge.
  const s1 = await replicaCommit(v.id, r1, v.b);
  const s2 = await replicaCommit(v.id, r1, s1.id);
  for (const [seq, c, path] of [[5, s1.id, 'shared/a.txt'], [6, s2.id, 'shared/b.txt']] as const) {
    await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, vid)
             VALUES (${v.id}, ${seq}, ${`op${seq}_` + v.id}, ${path}, 'put', ${c}, ${sha('3')}, ${sha('4')}, ${r1}, ${c.slice(3)})`;
  }
  const removed = [{ path: 'shared/a.txt', vid: s1.id.slice(3) }, { path: 'shared/b.txt', vid: s2.id.slice(3) }];
  const r2commit = (stats: Record<string, unknown>) => replicaCommit(v.id, r2, v.b, { hostId: host2, stats });
  // Before node 2 read anything, neither version is its to remove.
  const none = await r2commit({ removed_copies: removed });
  expect((await commitRow(none.id)).stats.removed_copies).toEqual([]);
  // Node 2 reads one row (its logapply's first page): only S1's version.
  expect((await hostReadDriveLog(host2, r2, { after: '0', limit: '1' })).status).toBe(200);
  expect(Number((await replicaRow(r2)).drive_log_read_seq)).toBe(5);
  const one = await r2commit({ removed_copies: removed });
  expect((await commitRow(one.id)).stats.removed_copies).toEqual([removed[0]]);
  // A sequencer push meant for another epoch does not count; one for this epoch does.
  await recordLogHanded(r2, 6, 2);
  expect(Number((await replicaRow(r2)).drive_log_read_seq)).toBe(5);
  await recordLogHanded(r2, 6, 1);
  const both = await r2commit({ removed_copies: removed });
  expect((await commitRow(both.id)).stats.removed_copies).toEqual(removed);
  expect((await commitRow(both.id)).stats.removed_copies_dropped).toBeUndefined();
  // A read never moves the mark back.
  await recordLogHanded(r2, 4, 1);
  expect(Number((await replicaRow(r2)).drive_log_read_seq)).toBe(6);
});

dbTest('a replica on a second host is judged by its own record, never by the other replica\'s, and only from its own host', async () => {
  const { hostMountHead } = await import('./hostApi');
  const v = await volume();
  const r1 = await replicaAt(v.id, hostId, v.b, v.b);
  const h = await apiCommit(v.id, v.b);
  // Node 1 syncs to H; node 2 stays at B.
  await pg`UPDATE volume_node_replicas SET mounted_commit_id = ${h} WHERE id = ${r1}`;
  const r2 = await replicaAt(v.id, host2, v.b, v.b);
  const s1 = await replicaCommit(v.id, r1, h);
  expect(s1.r.outcome).toBe('fast');
  // Node 2 naming node 1's commit, or the head node 1 synced to: clamped to B.
  const a = await replicaCommit(v.id, r2, s1.id, { hostId: host2 });
  expect(a.r.outcome).toBe('queued');
  expect((await commitRow(a.id)).base_id).toBe(v.b);
  const b = await replicaCommit(v.id, r2, h, { hostId: host2 });
  expect((await commitRow(b.id)).base_id).toBe(v.b);
  // Node 2's replica committing from node 1 is fenced.
  const wrongHost = await replicaCommit(v.id, r2, v.b, { hostId }).then(() => null, (e) => e);
  expect(wrongHost?.code).toBe('mount_fenced');
  // Removed copies of H's version: dropped until a head read hands node 2 H.
  const removed = [{ path: 'uploads/f0.bin', vid: h.slice(3) }];
  const before = await replicaCommit(v.id, r2, v.b, { hostId: host2, stats: { removed_copies: removed } });
  expect((await commitRow(before.id)).stats.removed_copies).toEqual([]);
  expect((await hostMountHead(host2, r2, { waitMs: '0' })).status).toBe(200);
  const after = await replicaCommit(v.id, r2, v.b, { hostId: host2, stats: { removed_copies: removed } });
  expect((await commitRow(after.id)).stats.removed_copies).toEqual(removed);
  expect(await headOf(v.id)).toBe(s1.id);
});
