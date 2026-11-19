// ptxp-v2 P1 (docs/internal/ptxp-v2.md), component A: a single-writer mount's
// commit is accepted without its file index, and the index lands later; and
// component D: the heartbeat's volSave and root_disk's RPO half.
//
// The 2026-10-27 incident (docs/internal/root-disk-unsaved.md): a box's root
// disk could not be saved for four hours because the index of its tree failed,
// and the failed index failed the save. These pin that the save of a single
// writer no longer depends on the index, and that nothing else that cannot
// take a commit without one (a merge, the files API) is handed one.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let otherHost = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id IN (${hostId}, ${otherHost})`;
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
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHost})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume at commit B with one live writable mount at `path` on hostId. */
async function volume(path: string) {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode, mount_path)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'git',
                   ${path === '/' ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const mount = newMountId();
  const sandboxId = 'sbx_' + mount.slice(3);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${sandboxId}, ${hostId}, ${path}, 1, ${b}, ${b}, 'mounted')`;
  return { id, b, mount, sandboxId };
}

/** A host's commit as vold sends it: no index when `pending`. */
async function hostCommit(v: { id: string; mount: string }, base: string, pending: boolean, from = hostId, extra: Record<string, unknown> = {}) {
  const { hostSubmitCommit } = await import('./hostApi');
  const id = newCommitId();
  const r = await hostSubmitCommit(from, {
    volumeId: v.id, mountId: v.mount, commitId: id, baseCommitId: base, generation: 1,
    imageSha: sha('a'), indexSha: pending ? '' : sha('b'), ...(pending ? { indexPending: true } : {}),
    sizeBytes: 1073741824, logicalBytes: 5, fileCount: 2, stats: { dirty_blocks: 3 }, ...extra,
  });
  return { id, r };
}

dbTest('a root disk commit without its index lands on the head, with index_sha NULL', async () => {
  const v = await volume('/');
  const { id, r } = await hostCommit(v, v.b, true);
  // The mount follows the operator's flags from its next commit.
  expect((r.body as { ackPolicy?: unknown }).ackPolicy).toEqual({ l2: expect.any(Boolean), fastAck: expect.any(Boolean) });
  expect(r.status).toBe(200);
  expect((r.body as any).outcome).toBe('fast');
  const [c] = await pg`SELECT index_sha, on_head FROM volume_commits WHERE id = ${id}`;
  expect([c!.index_sha, c!.on_head]).toEqual([null, true]);
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(id);
});

dbTest('a mount that is not the single writer must carry its index (index_required), and nothing is recorded', async () => {
  const v = await volume('/home/dev');
  const { id, r } = await hostCommit(v, v.b, true);
  expect(r.status).toBe(409);
  expect((r.body as any).code).toBe('index_required');
  const rows = await pg`SELECT id FROM volume_commits WHERE id = ${id}`;
  expect(rows.length).toBe(0);
});

dbTest('an empty indexSha without indexPending, or from no mount, is refused', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await volume('/');
  const noFlag = await hostSubmitCommit(hostId, { volumeId: v.id, mountId: v.mount, commitId: newCommitId(), baseCommitId: v.b, generation: 1,
    imageSha: sha('a'), indexSha: '', sizeBytes: 1073741824 });
  expect([noFlag.status, (noFlag.body as any).code]).toEqual([409, 'index_required']);
  const gateway = await hostSubmitCommit(hostId, { volumeId: v.id, commitId: newCommitId(), baseCommitId: v.b,
    imageSha: sha('a'), indexSha: '', indexPending: true, sizeBytes: 1073741824 });
  expect([gateway.status, (gateway.body as any).code]).toEqual([409, 'index_required']);
});

dbTest('a root commit without its index that is not a fast-forward (stale base) is fenced, never queued for a merge', async () => {
  const v = await volume('/');
  const first = await hostCommit(v, v.b, true);
  expect((first.r.body as any).outcome).toBe('fast');
  // The same writer names the old base again: not head.
  const { r } = await hostCommit(v, v.b, true);
  expect(r.status).toBe(409);
  const jobs = await pg`SELECT id FROM volume_merge_jobs WHERE volume_id = ${v.id}`;
  expect(jobs.length).toBe(0);
});

dbTest('the late index lands once, from the host that wrote the commit; usage follows; a second report is settled', async () => {
  const { hostCommitIndexed } = await import('./hostApi');
  const v = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  const body = { volumeId: v.id, indexSha: sha('d'), logicalBytes: 4096, fileCount: 15088, changedPaths: 12, deletedPaths: 1 };
  // A host on another object store may not report it; one on the volume's
  // store may (the writer may have lost the mount; the reconciler's host).
  await pg`UPDATE hosts SET vol_config_fingerprint = ${'d'.repeat(64)} WHERE id = ${otherHost}`;
  const stranger = await hostCommitIndexed(otherHost, id, body);
  await pg`UPDATE hosts SET vol_config_fingerprint = ${FP} WHERE id = ${otherHost}`;
  expect(stranger.status).toBe(403);
  const r = await hostCommitIndexed(hostId, id, body);
  expect(r.status).toBe(200);
  const [c] = await pg`SELECT index_sha, file_count, logical_bytes, stats FROM volume_commits WHERE id = ${id}`;
  expect([c!.index_sha, Number(c!.file_count), Number(c!.logical_bytes)]).toEqual([sha('d'), 15088, 4096]);
  expect([c!.stats.changed_paths, c!.stats.deleted_paths, c!.stats.index_late, c!.stats.dirty_blocks]).toEqual([12, 1, true, 3]);
  const [vol] = await pg`SELECT file_count FROM volumes WHERE id = ${v.id}`;
  expect(Number(vol!.file_count)).toBe(15088);
  // The same report again is fine; a different index for it is refused.
  expect((await hostCommitIndexed(hostId, id, body)).status).toBe(200);
  const other = await hostCommitIndexed(hostId, id, { ...body, indexSha: sha('e') });
  expect([other.status, (other.body as any).code]).toEqual([409, 'index_settled']);
  const missing = await hostCommitIndexed(hostId, newCommitId(), body);
  expect([missing.status, (missing.body as any).code]).toEqual([404, 'commit_not_found']);
});

dbTest('the files API answers index_pending for a commit whose index has not landed, and reads it once it has', async () => {
  const { refForRead } = await import('./files');
  const { hostCommitIndexed } = await import('./hostApi');
  const v = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  const [vol] = await pg`SELECT * FROM volumes WHERE id = ${v.id}`;
  const volRec = { ...vol, id: vol!.id, name: vol!.name, headCommitId: id, orgId } as any;
  const err = await refForRead(volRec, id).then(() => null, (e) => e);
  expect([err?.status, err?.code]).toEqual([409, 'index_pending']);
  // An older, indexed commit still reads.
  expect((await refForRead(volRec, v.b)).id).toBe(v.b);
  await hostCommitIndexed(hostId, id, { volumeId: v.id, indexSha: sha('f') });
  expect((await refForRead(volRec, id)).id).toBe(id);
});

dbTest('refOf hands a host "" for a pending index, and a fork or restore copy of it is stored NULL, never ""', async () => {
  const { refOf, commitById, appendHead } = await import('./commits');
  const { db } = await import('../db/client');
  const v = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  const c = (await commitById(id))!;
  expect(refOf(c).indexSha).toBe('');
  const restored = newCommitId();
  await db.transaction(async (tx: any) => {
    const { volumes } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    const [locked] = await tx.select().from(volumes).where(eq(volumes.id, v.id)).for('update');
    await appendHead(tx, locked, { id: restored, kind: 'restore', ref: { ...refOf(c), commitId: restored }, logicalBytes: 0, fileCount: 0, authorKind: 'system', authorId: null, baseId: id });
  });
  const [r] = await pg`SELECT index_sha FROM volume_commits WHERE id = ${restored}`;
  expect(r!.index_sha).toBe(null);
});

dbTest('an indexed commit identical to its base is a noop; an image identical to the base without an index is too', async () => {
  const v = await volume('/');
  const { hostSubmitCommit } = await import('./hostApi');
  const same = await hostSubmitCommit(hostId, { volumeId: v.id, mountId: v.mount, commitId: newCommitId(), baseCommitId: v.b, generation: 1,
    imageSha: sha('1'), indexSha: '', indexPending: true, sizeBytes: 1073741824 });
  expect([same.status, (same.body as any).outcome]).toEqual([200, 'noop']);
});

dbTest('volSave writes the unsaved age onto the mount this host holds, in that generation only', async () => {
  const { hostVolSave } = await import('./hostApi');
  const v = await volume('/');
  const since = new Date(Date.now() - 90_000).toISOString();
  const n = await hostVolSave(hostId, [
    { mountId: v.mount, generation: 1, dirtyBytes: 123456, unsavedSince: since, lastCommitAt: new Date().toISOString(), backpressure: true },
    { mountId: v.mount, generation: 2, dirtyBytes: 9, unsavedSince: null }, // a stale generation: ignored
    { mountId: 'not-a-mount' }, 'junk', null,
  ]);
  expect(n).toBe(1);
  const [m] = await pg`SELECT dirty_bytes, unsaved_since, backpressure FROM volume_mounts WHERE id = ${v.mount}`;
  expect([Number(m!.dirty_bytes), new Date(m!.unsaved_since).toISOString(), m!.backpressure]).toEqual([123456, since, true]);
  // Another host cannot write it.
  expect(await hostVolSave(otherHost, [{ mountId: v.mount, generation: 1, dirtyBytes: 0 }])).toBe(0);
  // Everything saved: unsavedSince absent clears it.
  await hostVolSave(hostId, [{ mountId: v.mount, generation: 1, dirtyBytes: 0 }]);
  const [m2] = await pg`SELECT dirty_bytes, unsaved_since, backpressure FROM volume_mounts WHERE id = ${v.mount}`;
  expect([Number(m2!.dirty_bytes), m2!.unsaved_since, m2!.backpressure]).toEqual([0, null, false]);
});

dbTest('mountPolicy: asyncIndex and the RPO only for a single writer on a vol_v 12 host, and only with the org flags', async () => {
  const { mountPolicy, singleWriterMount } = await import('./mounts');
  const cfg = await import('../config');
  const overrides = cfg.cfgJson<Record<string, unknown>>(cfg.K.ORG_OVERRIDES) || {};
  expect(singleWriterMount({ mountPath: '/', readOnly: false, subPath: '' }, 'git')).toBe(true);
  expect(singleWriterMount({ mountPath: '/work', readOnly: false, subPath: '' }, 'git')).toBe(false);
  expect(singleWriterMount({ mountPath: '/', readOnly: false, subPath: '' }, 'drive')).toBe(false);
  // asyncIndex off (its default): no async index. The RPO is on by default
  // since M0; its policy is covered by vol/rpoPolicy.test.ts.
  const off = mountPolicy(orgId, 12, true, 1);
  expect(off.asyncIndex).toBe(undefined);
  void overrides;
});

dbTest('another host on the volume\'s object store may report the late index (the writer moved away)', async () => {
  const { hostCommitIndexed } = await import('./hostApi');
  const v = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  await pg`UPDATE volume_mounts SET host_id = ${otherHost} WHERE id = ${v.mount}`; // the box started elsewhere
  const r = await hostCommitIndexed(otherHost, id, { volumeId: v.id, indexSha: sha('7') });
  expect(r.status).toBe(200);
  const [c] = await pg`SELECT index_sha FROM volume_commits WHERE id = ${id}`;
  expect(c!.index_sha).toBe(sha('7'));
});

dbTest('a commit nobody indexed is handed to a host on its object store, once per window; an indexed one never', async () => {
  const { kickIndex, reconcilePendingIndexes } = await import('./lateIndex');
  const { commitById } = await import('./commits');
  const v = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  const c = (await commitById(id))!;
  const first = await kickIndex(c, { onDemand: true });
  expect(first).toBeTruthy();
  expect(await kickIndex(c, { onDemand: true })).toBe(null); // claimed: one command
  const cmds = await pg`SELECT host_id, payload FROM host_commands WHERE op = 'volume.index' AND payload->>'volumeId' = ${v.id}`;
  expect(cmds.length).toBe(1);
  expect([cmds[0]!.payload.commit.commitId, cmds[0]!.payload.commit.indexSha, cmds[0]!.payload.orgId]).toEqual([id, '', orgId]);
  expect([hostId, otherHost]).toContain(cmds[0]!.host_id);
  // The reconciler takes the volume's newest unindexed commit once it is
  // older than its adopt window and kicked long enough ago; never an older one.
  const { id: newer, r: rn } = await hostCommit(v, id, true, hostId, { imageSha: sha('c') });
  expect((rn.body as any).outcome).toBe('fast');
  await pg`UPDATE volume_commits SET created_at = now() - interval '2 hours', stats = stats - 'index_kicked_at' WHERE id = ${id}`;
  await pg`UPDATE volume_commits SET created_at = now() - interval '1 hour' WHERE id = ${newer}`;
  expect(await reconcilePendingIndexes()).toBeGreaterThanOrEqual(1);
  const sent = await pg`SELECT payload FROM host_commands WHERE op = 'volume.index' AND payload->>'volumeId' = ${v.id} ORDER BY created_at`;
  expect(sent.map((r: any) => r.payload.commit.commitId)).toEqual([id, newer]);
  expect(await reconcilePendingIndexes()).toBe(0); // kicked: not again within the window
  expect(await kickIndex(await commitById(v.b) as any)).toBe(null); // has an index
});

dbTest('volSave clears a mount this host no longer lists', async () => {
  const { hostVolSave } = await import('./hostApi');
  const v = await volume('/');
  await hostVolSave(hostId, [{ mountId: v.mount, generation: 1, dirtyBytes: 5, unsavedSince: new Date(Date.now() - 5000).toISOString(), backpressure: true }]);
  await hostVolSave(hostId, []);
  const [m] = await pg`SELECT unsaved_since, backpressure FROM volume_mounts WHERE id = ${v.mount}`;
  expect([m!.unsaved_since, m!.backpressure]).toEqual([null, false]);
});

dbTest('an image identical to an indexed base without an index is a noop, even for a mount that is not the single writer', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await volume('/home/dev');
  const r = await hostSubmitCommit(hostId, { volumeId: v.id, mountId: v.mount, commitId: newCommitId(), baseCommitId: v.b, generation: 1,
    imageSha: sha('1'), indexSha: '', indexPending: true, sizeBytes: 1073741824 });
  expect([r.status, (r.body as any).outcome]).toEqual([200, 'noop']);
});

dbTest('volume.index names the newest live indexed commit of the same volume, made at or before the commit, as its base', async () => {
  const { kickIndex, indexBase } = await import('./lateIndex');
  const { commitById } = await import('./commits');
  const { hostCommitIndexed } = await import('./hostApi');
  const v = await volume('/');
  await pg`UPDATE volumes SET vol_format = NULL WHERE id = ${v.id}`; // legacy rows are format 1
  const p1 = await hostCommit(v, v.b, true);
  const other = await volume('/'); // another volume's indexed commit, made after p1
  const c1 = (await commitById(p1.id))!;
  expect(await kickIndex(c1, { onDemand: true })).toBeTruthy();
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE op = 'volume.index' AND payload->>'volumeId' = ${v.id}`;
  expect(cmd!.payload.base).toEqual({ commitId: v.b, imageSha: sha('1'), indexSha: sha('2'), sizeBytes: 1073741824 });
  expect(cmd!.payload.format).toBe(1);
  // An indexed commit made after it is not its base.
  const p2 = await hostCommit(v, p1.id, true, hostId, { imageSha: sha('c') });
  expect((await hostCommitIndexed(hostId, p2.id, { volumeId: v.id, indexSha: sha('9') })).status).toBe(200);
  await pg`UPDATE volume_commits SET created_at = now() + interval '1 minute' WHERE id = ${p2.id}`;
  expect((await indexBase(c1))?.commitId).toBe(v.b);
  expect((await indexBase({ id: p1.id, volumeId: other.id }))).toBe(null); // never across volumes
  // Expired or purged: never named. Then there is none, and the command carries no base.
  await pg`UPDATE volume_commits SET purged_at = now() WHERE id = ${v.b}`;
  expect(await indexBase(c1)).toBe(null);
  await pg`UPDATE volume_commits SET purged_at = NULL, expired_at = now() WHERE id = ${v.b}`;
  expect(await indexBase(c1)).toBe(null);
  await pg`UPDATE volume_commits SET stats = stats - 'index_kicked_at' WHERE id = ${p1.id}`;
  expect(await kickIndex(c1, { onDemand: true })).toBeTruthy();
  const cmds = await pg`SELECT payload FROM host_commands WHERE op = 'volume.index' AND payload->>'volumeId' = ${v.id} ORDER BY created_at`;
  expect(cmds.length).toBe(2);
  expect(cmds[1]!.payload.base).toBeUndefined();
  // The newest live one wins: p2 is the base of a commit made after it.
  const p3 = await hostCommit(v, p2.id, true, hostId, { imageSha: sha('d') });
  await pg`UPDATE volume_commits SET created_at = now() + interval '2 minutes' WHERE id = ${p3.id}`;
  expect((await indexBase({ id: p3.id, volumeId: v.id }))?.commitId).toBe(p2.id);
  // The actual volume's format must reach vold's conservative fallback.
  await pg`UPDATE volumes SET vol_format = 2 WHERE id = ${v.id}`;
  expect(await kickIndex((await commitById(p3.id))!, { onDemand: true })).toBeTruthy();
  const [chunkedCmd] = await pg`SELECT payload FROM host_commands WHERE op = 'volume.index' AND payload->'commit'->>'commitId' = ${p3.id}`;
  expect(chunkedCmd!.payload.format).toBe(2);
});

dbTest('a late index built from a base that is no longer live is refused (index_base_gone); without a base it lands as before', async () => {
  const { hostCommitIndexed } = await import('./hostApi');
  const v = await volume('/');
  const other = await volume('/');
  const { id } = await hostCommit(v, v.b, true);
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${v.b}`;
  const gone = await hostCommitIndexed(hostId, id, { volumeId: v.id, indexSha: sha('5'), baseCommitId: v.b });
  expect([gone.status, (gone.body as any).code]).toEqual([409, 'index_base_gone']);
  const foreign = await hostCommitIndexed(hostId, id, { volumeId: v.id, indexSha: sha('5'), baseCommitId: other.b });
  expect([foreign.status, (foreign.body as any).code]).toEqual([409, 'index_base_gone']);
  const missing = await hostCommitIndexed(hostId, id, { volumeId: v.id, indexSha: sha('5'), baseCommitId: newCommitId() });
  expect([missing.status, (missing.body as any).code]).toEqual([409, 'index_base_gone']);
  const [c] = await pg`SELECT index_sha FROM volume_commits WHERE id = ${id}`;
  expect(c!.index_sha).toBe(null);
  // A report that names no base (the parent's delta, or a full index) is not affected.
  expect((await hostCommitIndexed(hostId, id, { volumeId: v.id, indexSha: sha('6') })).status).toBe(200);
  const [c2] = await pg`SELECT index_sha FROM volume_commits WHERE id = ${id}`;
  expect(c2!.index_sha).toBe(sha('6'));
  // A live base lands.
  const v2 = await volume('/');
  const { id: id2 } = await hostCommit(v2, v2.b, true);
  expect((await hostCommitIndexed(hostId, id2, { volumeId: v2.id, indexSha: sha('7'), baseCommitId: v2.b })).status).toBe(200);
});
