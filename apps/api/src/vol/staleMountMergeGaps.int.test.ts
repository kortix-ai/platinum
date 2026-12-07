// Adversarial review of givenBase (staleMountMerge.int.test.ts): two ways a
// mount that was never given a head commit could still delete that commit's
// files, both the 2026-10-25 shape (files-API uploads move head from B to H;
// a mount that holds only B commits). Both failed on 8d3dbf096.
//
//  1. The start marks H as given before the host has it. volMountsForCommand
//     writes mounted_commit_id = base_commit_id = H for every row of a start,
//     but a memory resume brings the guest back on the generation the
//     snapshot was taken on (B). Until the resumed host's mounted report
//     lands, the row describes a generation that commit is not from: it is
//     judged by what its own generation had when the start re-pointed the row
//     (prev_*), and refused (retried) when nothing is known.
//
//  2. Removed copies bypassed the base entirely. A drive-mode commit's
//     stats.removed_copies went to the merge as they were, and the gateway
//     deletes every head path whose vid matches. A copy is kept only when the
//     mount could have held that version: its own, landed at or before what
//     it was given or a head read handed it (a partial sync), or handed out
//     by a change-log read.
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
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 11, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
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
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1, ${syncMode})`;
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

// ── edge cases of the two fixes ───────────────────────────────────────────

async function start(sandboxId: string) {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  await db.transaction((tx: any) => volMountsForCommand(tx, sandboxId, hostId, 'sandbox.start', true));
}

async function row(mountId: string) {
  const [r] = await pg`SELECT * FROM volume_mounts WHERE id = ${mountId}`;
  return r!;
}

async function sideBase(commitId: string) {
  const [c] = await pg`SELECT base_id, on_head, stats FROM volume_commits WHERE id = ${commitId}`;
  return c!;
}

dbTest('a commit of the generation a start dispatched (a cold boot at head) is taken at its word, pending or not', async () => {
  const v = await volume('git');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  await start(v.sandboxId);
  expect((await row(v.mount)).state).toBe('pending');
  // The host booted generation 2 cold at H and commits before its report lands.
  const { id, r } = await mountCommit(v.id, v.mount, h, { generation: 2 });
  expect(r.outcome).toBe('fast');
  expect((await sideBase(id)).base_id).toBe(h);
});

dbTest('the stash survives a start that never opened: two starts, then a memory resume of the first generation', async () => {
  const v = await volume('git');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  await start(v.sandboxId); // generation 2, never opened (the start failed)
  const h2 = await apiCommit(v.id, h);
  await start(v.sandboxId); // generation 3, still pending: generation 1's stash stays
  const r0 = await row(v.mount);
  expect([r0.generation, r0.mounted_commit_id, r0.prev_generation, r0.prev_mounted_commit_id]).toEqual([3, h2, 1, v.b]);
  const { id, r } = await mountCommit(v.id, v.mount, h2, { generation: 1 });
  expect(r.outcome).toBe('queued');
  expect((await sideBase(id)).base_id).toBe(v.b);
  expect((await sideBase(id)).stats.declared_base_id).toBe(h2);
});

dbTest('a generation the control plane knows nothing of is refused, not taken at its word, until its report lands', async () => {
  const { reportMount } = await import('./mounts');
  const v = await volume('git');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  await start(v.sandboxId);
  // A generation older than the stash's (and with no commit of its own on record).
  await pg`UPDATE volume_mounts SET prev_generation = 7 WHERE id = ${v.mount}`;
  const refused = await mountCommit(v.id, v.mount, h, { generation: 1 }).then(() => null, (e) => e);
  expect(refused?.code).toBe('base_not_given');
  expect(refused?.status).toBe(409);
  const [head0] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(head0!.head_commit_id).toBe(h);
  // The resumed host's report: the row describes generation 1 on B again,
  // and vold's retry is merged against B.
  expect(await reportMount(hostId, v.mount, { state: 'mounted', generation: 1, mountedCommitId: v.b, baseCommitId: v.b })).toBe(true);
  const { id, r } = await mountCommit(v.id, v.mount, h, { generation: 1 });
  expect(r.outcome).toBe('queued');
  expect((await sideBase(id)).base_id).toBe(v.b);
});

dbTest('a commit without a generation is not judged by a row no host confirmed', async () => {
  const v = await volume('git');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  await start(v.sandboxId);
  const refused = await mountCommit(v.id, v.mount, h).then(() => null, (e) => e);
  expect(refused?.code).toBe('base_not_given');
});

dbTest('a stale generation\'s own commits count beside its stash; with no stash for it, it is refused', async () => {
  const v = await volume('git');
  // Generation 1 commits once on B (a side commit: head moved meanwhile).
  const h = await apiCommit(v.id, v.b);
  const own = await mountCommit(v.id, v.mount, v.b, { generation: 1 });
  expect(own.r.outcome).toBe('queued');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  await start(v.sandboxId);
  const r0 = await row(v.mount);
  expect([r0.prev_generation, r0.prev_mounted_commit_id, r0.prev_base_commit_id]).toEqual([1, v.b, own.id]);
  // Its own side commit as base: what it holds.
  const again = await mountCommit(v.id, v.mount, own.id, { generation: 1, imageSha: sha('q') });
  expect((await sideBase(again.id)).base_id).toBe(own.id);
  // A head commit after the one its own chain started from: clamped to B.
  const named = await mountCommit(v.id, v.mount, h, { generation: 1, imageSha: sha('r') });
  expect(named.r.outcome).toBe('queued');
  expect((await sideBase(named.id)).base_id).toBe(v.b);
  // No stash for generation 1 (a row from before it, or a failed start that
  // parked the never-opened generation and a second start that stashed it):
  // last_commit_id alone names no generation, so the commit waits for the report.
  await pg`UPDATE volume_mounts SET prev_generation = 2 WHERE id = ${v.mount}`;
  const refused = await mountCommit(v.id, v.mount, h, { generation: 1, imageSha: sha('s') }).then(() => null, (e) => e);
  expect(refused?.code).toBe('base_not_given');
});

dbTest('a commit of a newer generation than the row (a pull whose report is in flight) is clamped, never refused', async () => {
  const v = await volume('git');
  const h = await apiCommit(v.id, v.b);
  const { id, r } = await mountCommit(v.id, v.mount, h, { generation: 2 });
  expect(r.outcome).toBe('queued');
  expect((await sideBase(id)).base_id).toBe(v.b);
});

dbTest('a base that is another mount\'s side commit is clamped to what this mount was given', async () => {
  const v = await volume('git');
  const other = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${other}, ${v.id}, ${orgId}, ${'sbx_' + other.slice(3)}, ${hostId}, '/home/dev', 1, ${v.b}, ${v.b}, 'mounted')`;
  await apiCommit(v.id, v.b);
  const theirs = await mountCommit(v.id, other, v.b, { generation: 1 });
  expect(theirs.r.outcome).toBe('queued');
  const mine = await mountCommit(v.id, v.mount, theirs.id, { generation: 1, imageSha: sha('q') });
  expect((await sideBase(mine.id)).base_id).toBe(v.b);
  expect((await sideBase(mine.id)).stats.declared_base_id).toBe(theirs.id);
});

dbTest('removed copies of a head a head read handed the mount (a partial sync) reach the merge', async () => {
  const { hostMountHead } = await import('./hostApi');
  const v = await volume('drive');
  const h = await apiCommit(v.id, v.b);
  // The sync reads head (H), places some copies, runs out of budget: mounted stays B.
  const got = await hostMountHead(hostId, v.mount, { waitMs: '0' });
  expect(got.status).toBe(200);
  expect(Number((await row(v.mount)).synced_head_seq)).toBe(2);
  expect((await row(v.mount)).mounted_commit_id).toBe(v.b);
  const removed = [{ path: 'uploads/f0.bin', vid: h.slice(3) }];
  const { id } = await mountCommit(v.id, v.mount, v.b, { stats: { removed_copies: removed } });
  const job = await mergePayloadJob(v.id, id);
  expect(job.removed).toEqual(removed);
});

dbTest('removed copies of a version the change log handed the mount reach the merge; others of the same commit do not', async () => {
  const { hostReadDriveLog } = await import('./driveLog');
  const v = await volume('drive');
  const other = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${other}, ${v.id}, ${orgId}, ${'sbx_' + other.slice(3)}, ${hostId}, '/home/dev', 1, ${v.b}, ${v.b}, 'mounted')`;
  // Another mount's side commit S, not on head yet, logged for one path.
  await apiCommit(v.id, v.b);
  const s2 = await mountCommit(v.id, other, v.b, { generation: 1 });
  expect(s2.r.outcome).toBe('queued');
  const vid = s2.id.slice(3);
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, vid)
           VALUES (${v.id}, 5, ${'op5_' + v.id}, 'shared/a.txt', 'put', ${s2.id}, ${sha('3')}, ${sha('4')}, ${other}, ${vid})`;
  const read = await hostReadDriveLog(hostId, v.mount, { after: '0' });
  expect(read.status).toBe(200);
  expect(Number((await row(v.mount)).drive_log_read_seq)).toBe(5);
  const removed = [{ path: 'shared/a.txt', vid }, { path: 'shared/b.txt', vid }];
  const { id } = await mountCommit(v.id, v.mount, v.b, { generation: 1, stats: { removed_copies: removed } });
  const [c] = await pg`SELECT stats FROM volume_commits WHERE id = ${id}`;
  expect(c!.stats.removed_copies).toEqual([removed[0]]);
  expect(c!.stats.removed_copies_dropped).toBe(1);
});

dbTest('removed copies are judged by the committing generation: a resumed generation never synced past B drops H\'s', async () => {
  const v = await volume('drive');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  const h = await apiCommit(v.id, v.b);
  await start(v.sandboxId); // the row now names H for generation 2
  const removed = [{ path: 'uploads/f0.bin', vid: h.slice(3) }, { path: 'old/kept.txt', vid: v.b.slice(3) }];
  const { id, r } = await mountCommit(v.id, v.mount, v.b, { generation: 1, stats: { removed_copies: removed } });
  expect(r.outcome).toBe('queued');
  const job = await mergePayloadJob(v.id, id);
  // B's version was given (the generation opened at B): its removal stands.
  expect(job.removed).toEqual([removed[1]]);
});

dbTest('a commit whose only change was removed copies it was never given is a noop when its image is the base\'s', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume('drive');
  const h = await apiCommit(v.id, v.b);
  const [b] = await pg`SELECT image_sha, index_sha FROM volume_commits WHERE id = ${v.b}`;
  const r = await submitCommit({ volumeId: v.id, commitId: newCommitId(), baseCommitId: v.b, mountId: v.mount, hostId, sandboxId: v.sandboxId,
    imageSha: b!.image_sha, indexSha: b!.index_sha, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'sandbox', generation: 1,
    stats: { removed_copies: [{ path: 'uploads/f0.bin', vid: h.slice(3) }] } });
  expect(r.outcome).toBe('noop');
  const [head] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(head!.head_commit_id).toBe(h);
});

// ── adversarial pass after node-share replicas (fix/vol-stale-mount-merge) ──
//
// A mount's own earlier commit was trusted as a base (and its versions as
// removable copies) whatever generation made it. A generation opens fresh
// at head (a start, a pull: vold keys its state by mount and generation), so
// an own side commit of an earlier generation that had not merged when this
// one opened holds files this generation never had: against it, the merge
// deletes them once that commit lands. Only a host bug names one (an adopt
// or state record restored into the wrong generation), and that is exactly
// what the record exists to stop. Commits from before migration 0156 carry
// no generation and are trusted as before.

dbTest('a new generation naming its own unmerged side commit of an earlier generation is clamped to what it opened at', async () => {
  const v = await volume('git');
  const h = await apiCommit(v.id, v.b);
  // Generation 1 commits S on B; head moved, so S waits for its merge.
  const s = await mountCommit(v.id, v.mount, v.b, { generation: 1 });
  expect(s.r.outcome).toBe('queued');
  // Stopped and started before S merged: generation 2 opens at H (without S's files) and reports it.
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  await start(v.sandboxId);
  const { reportMount } = await import('./mounts');
  expect(await reportMount(hostId, v.mount, { state: 'mounted', generation: 2, mountedCommitId: h, baseCommitId: h })).toBe(true);
  const named = await mountCommit(v.id, v.mount, s.id, { generation: 2, imageSha: sha('t') });
  expect(named.r.outcome).toBe('queued');
  expect((await sideBase(named.id)).base_id).toBe(h);
  expect((await sideBase(named.id)).stats.declared_base_id).toBe(s.id);
});

dbTest('a removed copy of the mount\'s own version is the generation\'s to remove only when that generation made it or was given it', async () => {
  const v = await volume('drive');
  const h = await apiCommit(v.id, v.b);
  const s = await mountCommit(v.id, v.mount, v.b, { generation: 1 });
  expect(s.r.outcome).toBe('queued');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  await start(v.sandboxId);
  const removed = [{ path: 'g1/only.txt', vid: s.id.slice(3) }, { path: 'uploads/f0.bin', vid: h.slice(3) }];
  const { id } = await mountCommit(v.id, v.mount, h, { generation: 2, stats: { removed_copies: removed } });
  const [c] = await pg`SELECT stats FROM volume_commits WHERE id = ${id}`;
  // S's version never reached head, and generation 2 opened at H: not its to remove.
  expect(c!.stats.removed_copies).toEqual([removed[1]]);
  expect(c!.stats.removed_copies_dropped).toBe(1);
  // Its own version of this generation is.
  const own = await mountCommit(v.id, v.mount, id, { generation: 2, imageSha: sha('u') });
  const mine = [{ path: 'g2/own.txt', vid: own.id.slice(3) }];
  const again = await mountCommit(v.id, v.mount, own.id, { generation: 2, imageSha: sha('w'), stats: { removed_copies: mine } });
  const [c2] = await pg`SELECT stats FROM volume_commits WHERE id = ${again.id}`;
  expect(c2!.stats.removed_copies).toEqual(mine);
  expect(c2!.stats.removed_copies_dropped).toBeUndefined();
});

// The marks of what a mount's host was handed (synced_head_seq,
// drive_log_read_seq) named no generation: a start's new generation, opened
// fresh at head, inherited the change-log rows the previous generation had
// read, so a removed copy of another writer's version that was still only in
// the log (not on the head it opened at) counted as its to remove.
dbTest('a new generation does not inherit the change-log rows the previous one read; the resumed previous one keeps them', async () => {
  const { hostReadDriveLog } = await import('./driveLog');
  const v = await volume('drive');
  const other = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${other}, ${v.id}, ${orgId}, ${'sbx_' + other.slice(3)}, ${hostId}, '/home/dev', 1, ${v.b}, ${v.b}, 'mounted')`;
  const h = await apiCommit(v.id, v.b);
  const s = await mountCommit(v.id, other, v.b, { generation: 1 });
  expect(s.r.outcome).toBe('queued');
  const vid = s.id.slice(3);
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, vid)
           VALUES (${v.id}, 9, ${'op9_' + v.id}, 'shared/c.txt', 'put', ${s.id}, ${sha('3')}, ${sha('4')}, ${other}, ${vid})`;
  expect((await hostReadDriveLog(hostId, v.mount, { after: '0' })).status).toBe(200);
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  await start(v.sandboxId);
  const r0 = await row(v.mount);
  expect([r0.generation, r0.drive_log_read_seq, Number(r0.prev_drive_log_read_seq)]).toEqual([2, null, 9]);
  const removed = [{ path: 'shared/c.txt', vid }];
  // Generation 2 opened at H, without S's file: not its to remove.
  const g2 = await mountCommit(v.id, v.mount, h, { generation: 2, stats: { removed_copies: removed } });
  const [c2] = await pg`SELECT stats FROM volume_commits WHERE id = ${g2.id}`;
  expect(c2!.stats.removed_copies).toEqual([]);
  // Generation 1, resumed from memory, read it: its removal stands.
  const g1 = await mountCommit(v.id, v.mount, v.b, { generation: 1, stats: { removed_copies: removed } });
  const [c1] = await pg`SELECT stats FROM volume_commits WHERE id = ${g1.id}`;
  expect(c1!.stats.removed_copies).toEqual(removed);
  expect(h).toBeTruthy();
});

dbTest('the resumed generation\'s report gives the row back its stashed marks', async () => {
  const { reportMount } = await import('./mounts');
  const { hostReadDriveLog } = await import('./driveLog');
  const v = await volume('drive');
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, vid)
           VALUES (${v.id}, 4, ${'op4_' + v.id}, 'shared/d.txt', 'put', ${v.b}, ${sha('3')}, ${sha('4')}, 'vm_other', ${newCommitId().slice(3)})`;
  expect((await hostReadDriveLog(hostId, v.mount, { after: '0' })).status).toBe(200);
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${v.mount}`;
  await start(v.sandboxId);
  expect((await row(v.mount)).drive_log_read_seq).toBeNull();
  expect(await reportMount(hostId, v.mount, { state: 'mounted', generation: 1, mountedCommitId: v.b, baseCommitId: v.b })).toBe(true);
  const r1 = await row(v.mount);
  expect([r1.generation, Number(r1.drive_log_read_seq)]).toEqual([1, 4]);
});
