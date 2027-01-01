// The volume paths where a wrong answer loses or resurrects data, against a
// real schema: a parked merge job its mount has committed again must not be
// retried (it would re-apply stale bytes over newer ones); an unflushed mount
// reopened after vold retired its generation must boot on what it last made
// durable, not on the commit it first opened at; a sub_path side commit is
// never restored as a whole volume; the gateway is told when a base is the
// writer's own side commit; and a template's guest caps come only from a boot
// of the template's own bytes, with a negative that expires.
import { afterAll, beforeAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const templatesMade: string[] = [];
const sandboxesMade: string[] = [];
const hostsMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'a'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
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
  for (const s of sandboxesMade) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  for (const t of templatesMade) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const h of hostsMade) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

type C = { id: string; onHead?: boolean; seq?: number | null; baseId?: string | null; mountId?: string | null; subPath?: string; kind?: string;
  stats?: Record<string, unknown> };
async function commit(volumeId: string, c: C) {
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written, stats)
           VALUES (${c.id}, ${volumeId}, ${orgId}, ${c.seq ?? null}, ${c.onHead ?? false}, ${c.kind ?? (c.onHead ? 'init' : 'side')},
             ${c.baseId ?? null}, 'system', ${c.mountId ?? null}, ${c.subPath ?? ''}, ${sha(c.id.slice(-1))}, ${sha('e')}, 1073741824, true,
             ${pg.json((c.stats ?? {}) as any)})`;
}
/** A volume whose head is one init commit. */
async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'git')`;
  await commit(id, { id: head, onHead: true, seq: 1 });
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

dbTest('a mount that commits again supersedes its parked job, and the retry refuses it', async () => {
  const { submitCommit, retryFailedMergeJob } = await import('./commits');
  const v = await volume();
  const mount = newMountId();
  // Two parked jobs of this mount. The first (base = head) is what vold
  // rebases onto and commits again; the second was built on the first's
  // side commit and is NOT covered by that commit.
  const s1 = newCommitId(), s2 = newCommitId();
  await commit(v.id, { id: s1, baseId: v.head, mountId: mount });
  await commit(v.id, { id: s2, baseId: s1, mountId: mount });
  const j1 = newMergeJobId(), j2 = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, attempts, error, finished_at)
           VALUES (${j1}, ${v.id}, ${s1}, 'failed', 5, 'side image: unexpected EOF', now()),
                  (${j2}, ${v.id}, ${s2}, 'failed', 5, 'side image: unexpected EOF', now())`;
  const again = newCommitId();
  const r = await submitCommit({
    volumeId: v.id, commitId: again, baseCommitId: v.head, mountId: mount, imageSha: sha('9'), indexSha: sha('8'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox',
  });
  expect(r.outcome).toBe('fast');
  const rows = await pg`SELECT id, superseded_at FROM volume_merge_jobs WHERE volume_id = ${v.id} ORDER BY id`;
  const by = new Map(rows.map((x: any) => [x.id, x.superseded_at]));
  expect(by.get(j1)).not.toBeNull();
  expect(by.get(j2)).toBeNull();
  expect(await retryFailedMergeJob(j1)).toBe('superseded');
  const [st] = await pg`SELECT state FROM volume_merge_jobs WHERE id = ${j1}`;
  expect(st!.state).toBe('failed');
});

dbTest('a deleted volume dispatches no merge, and its pending and parked jobs end superseded', async () => {
  const { dispatchMerge } = await import('./commits');
  const { runReapers } = await import('./gc');
  const gone = await volume(), live = await volume();
  const [s1, s2, s3] = [newCommitId(), newCommitId(), newCommitId()];
  await commit(gone.id, { id: s1, baseId: gone.head });
  await commit(gone.id, { id: s2, baseId: gone.head });
  await commit(live.id, { id: s3, baseId: live.head });
  const [pend, parked, other] = [newMergeJobId(), newMergeJobId(), newMergeJobId()];
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, attempts, error, finished_at, not_before)
           VALUES (${pend}, ${gone.id}, ${s1}, 'pending', 0, NULL, NULL, now() + interval '1 hour'),
                  (${parked}, ${gone.id}, ${s2}, 'failed', 5, 'pt-volfs rename: file exists', now(), NULL),
                  (${other}, ${live.id}, ${s3}, 'pending', 0, NULL, NULL, now() + interval '1 hour')`;
  await pg`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${gone.id}`;
  expect(await dispatchMerge(gone.id)).toBeNull();
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE payload->>'volumeId' = ${gone.id}`;
  expect(n).toBe(0);
  await runReapers();
  const rows = await pg`SELECT id, state, superseded_at, error FROM volume_merge_jobs WHERE id IN (${pend}, ${parked}, ${other})`;
  const by = new Map(rows.map((r: any) => [r.id, r]));
  expect([by.get(pend).state, by.get(pend).superseded_at !== null]).toEqual(['failed', true]);
  expect(by.get(pend).error).toContain('deleted');
  expect([by.get(parked).state, by.get(parked).superseded_at !== null, by.get(parked).error]).toEqual(['failed', true, 'pt-volfs rename: file exists']);
  expect([by.get(other).state, by.get(other).superseded_at]).toEqual(['pending', null]);
});

dbTest('an unflushed mount reopens at the base it last made durable, never the commit it opened at', async () => {
  const { unflushedReopenRef } = await import('./mounts');
  const { commitById } = await import('./commits');
  const v = await volume();
  const mount = newMountId();
  const landed = newCommitId();
  await commit(v.id, { id: landed, onHead: true, seq: 2, kind: 'fast', baseId: v.head, mountId: mount });
  const row: any = { id: mount, volumeId: v.id, subPath: '', mountedCommitId: v.head, baseCommitId: landed, lastCommitId: landed };
  expect((await unflushedReopenRef(row))?.commitId).toBe(landed);
  // The boot payload: the same generation, reopened, with the next one at
  // head for vold to open if the unflushed one is already gone.
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const sbx = `sbx_reopen_${process.pid}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id,
             mounted_commit_id, last_commit_id, state)
           VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 3, ${landed}, ${v.head}, ${landed}, 'unflushed')`;
  const { volMounts } = await volMountsForCommand(db, sbx, hostId, 'sandbox.start', true);
  expect(volMounts).toHaveLength(1);
  const vm = volMounts![0]! as import('./mounts').VolMount;
  expect([vm.generation, vm.commit.commitId, vm.baseCommitId, vm.reopen]).toEqual([3, landed, landed, true]);
  expect([vm.fallback?.generation, vm.fallback?.commit.commitId, vm.fallback?.baseCommitId]).toEqual([4, v.head, v.head]);
  // A sub_path mount's own side commit is already the derived image.
  const side = newCommitId();
  await commit(v.id, { id: side, baseId: v.head, mountId: mount, subPath: 'data' });
  const sub: any = { ...row, subPath: 'data', baseCommitId: side, lastCommitId: side };
  const ref = await unflushedReopenRef(sub);
  const c = await commitById(side);
  expect(ref).toEqual({ commitId: side, imageSha: c!.imageSha, indexSha: c!.indexSha!, sizeBytes: Number(c!.sizeBytes), subPath: 'data' });
});

dbTest('a sub_path side commit is never restored as the whole volume, even with its merge job gone', async () => {
  const { restorableCommit } = await import('./service');
  const { commitById } = await import('./commits');
  const v = await volume();
  const side = newCommitId();
  await commit(v.id, { id: side, baseId: v.head, mountId: newMountId(), subPath: 'data' });
  const [vol] = await pg`SELECT * FROM volumes WHERE id = ${v.id}`;
  const c = await commitById(side);
  await expect(restorableCommit({ ...(vol as any), id: v.id }, c!)).rejects.toMatchObject({ status: 409 });
});

dbTest('a merge job whose base is the same mount\'s side commit is sent with baseSide', async () => {
  const { dispatchMerge } = await import('./commits');
  const v = await volume();
  const mount = newMountId();
  const s1 = newCommitId(), s2 = newCommitId(), other = newCommitId();
  await commit(v.id, { id: s1, baseId: v.head, mountId: mount, subPath: 'data' });
  await commit(v.id, { id: s2, baseId: s1, mountId: mount, subPath: 'data' });
  await commit(v.id, { id: other, baseId: s1, mountId: newMountId() });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path)
           VALUES (${newMergeJobId()}, ${v.id}, ${s1}, 'data'), (${newMergeJobId()}, ${v.id}, ${s2}, 'data'), (${newMergeJobId()}, ${v.id}, ${other}, '')`;
  const cmd = await dispatchMerge(v.id);
  expect(cmd).toBeTruthy();
  const [row] = await pg`SELECT payload FROM host_commands WHERE id = ${cmd}`;
  const jobs = (row!.payload as any).jobs as Array<{ side: { commitId: string }; baseSide: boolean }>;
  const flag = new Map(jobs.map((j) => [j.side.commitId, j.baseSide]));
  expect(flag.get(s1)).toBe(false);  // base is the head
  expect(flag.get(s2)).toBe(true);   // base is its own earlier side commit
  expect(flag.get(other)).toBe(false); // base is ANOTHER writer's side commit
});

dbTest('a resubmitted side commit is sent with its origin and the unmerged commits of its mount, never merged ones', async () => {
  const { dispatchMerge } = await import('./commits');
  const { mergeVisibilityTimeoutS } = await import('../hostCommandPolicy');
  const v = await volume();
  const mount = newMountId();
  // The mount's side commit A parked (scratch over budget). The mount went
  // on committing: B (based on A) merged done, C (based on B) parked too.
  // Then it resubmitted its image under R, naming A. Another mount's commit
  // in between is not R's own; B's versions are on head already and stay
  // copies (re-applied against R's old base they would overwrite newer writes).
  const a = newCommitId(), other = newCommitId(), b = newCommitId(), c = newCommitId(), r = newCommitId();
  await commit(v.id, { id: a, baseId: v.head, mountId: mount, stats: { dirty_blocks: 12100, changed_paths: 2780000 } });
  await commit(v.id, { id: other, baseId: v.head, mountId: newMountId() });
  await commit(v.id, { id: b, baseId: a, mountId: mount, stats: { dirty_blocks: 40, changed_paths: 10 } });
  await commit(v.id, { id: c, baseId: b, mountId: mount, stats: { dirty_blocks: 7, changed_paths: 3 } });
  await commit(v.id, { id: r, baseId: v.head, mountId: mount, stats: { resubmit_of: a } });
  // A side of another mount that is no resubmission: its base clamped back
  // past that mount's merged commit m1. m1 is not its own either.
  const m2 = newMountId(), m1 = newCommitId(), s2 = newCommitId();
  await commit(v.id, { id: m1, baseId: v.head, mountId: m2 });
  await commit(v.id, { id: s2, baseId: v.head, mountId: m2 });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, attempts, error, finished_at, superseded_at)
           VALUES (${newMergeJobId()}, ${v.id}, ${a}, 'failed', 5, 'put x: volimg: scratch image over budget', now(), now()),
                  (${newMergeJobId()}, ${v.id}, ${c}, 'failed', 5, 'put y: volimg: scratch image over budget', now(), null)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, result_commit_id, finished_at)
           VALUES (${newMergeJobId()}, ${v.id}, ${b}, 'done', ${v.head}, now()), (${newMergeJobId()}, ${v.id}, ${m1}, 'done', ${v.head}, now())`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id)
           VALUES (${newMergeJobId()}, ${v.id}, ${r}), (${newMergeJobId()}, ${v.id}, ${s2})`;
  const cmd = await dispatchMerge(v.id);
  expect(cmd).toBeTruthy();
  const [row] = await pg`SELECT payload, visibility_timeout_s FROM host_commands WHERE id = ${cmd}`;
  const jobs = (row!.payload as any).jobs as Array<{ side: { commitId: string }; ownCommits?: string[]; resubmitOf?: string }>;
  const by = new Map(jobs.map((j) => [j.side.commitId, j]));
  expect(by.get(r)?.ownCommits).toEqual([a, c]);
  expect(by.get(r)?.resubmitOf).toBe(a);
  expect(by.get(s2)?.ownCommits).toBeUndefined();
  expect(by.get(s2)?.resubmitOf).toBeUndefined();
  // Sized from what R carries (A and C), not R's own empty stats.
  expect(Number(row!.visibility_timeout_s)).toBe(mergeVisibilityTimeoutS(12107, 2780003));
  expect(Number(row!.visibility_timeout_s)).toBeGreaterThan(600);
});

dbTest('a resubmission whose origin already merged names no origin', async () => {
  const { dispatchMerge } = await import('./commits');
  const v = await volume();
  const mount = newMountId();
  const a = newCommitId(), r = newCommitId();
  await commit(v.id, { id: a, baseId: v.head, mountId: mount });
  await commit(v.id, { id: r, baseId: v.head, mountId: mount, stats: { resubmit_of: a } });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, result_commit_id, finished_at)
           VALUES (${newMergeJobId()}, ${v.id}, ${a}, 'done', ${v.head}, now())`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id) VALUES (${newMergeJobId()}, ${v.id}, ${r})`;
  const cmd = await dispatchMerge(v.id);
  const [row] = await pg`SELECT payload, visibility_timeout_s FROM host_commands WHERE id = ${cmd}`;
  const [job] = (row!.payload as any).jobs;
  expect(job.ownCommits).toBeUndefined();
  expect(job.resubmitOf).toBeUndefined();
  expect(Number(row!.visibility_timeout_s)).toBe(600);
});

dbTest('guest caps: only a template\'s own boot counts, and a negative expires', async () => {
  const { capsEvidenceTemplate, recordGuestCaps, templateVolumeSupport, GUEST_CAPS_NEGATIVE_TTL_MS } = await import('./mounts');
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl });
  sandboxesMade.push(sbx);
  // A later boot runs the tenant's own rootfs: never evidence about the template.
  for (const op of ['sandbox.start', 'sandbox.restore_from_backup', 'sandbox.resize_boot', 'volume.mount']) {
    expect(capsEvidenceTemplate({ op, sandboxId: sbx, payload: {} })).toBeNull();
  }
  expect(capsEvidenceTemplate({ op: 'sandbox.create', sandboxId: sbx, payload: {} })).toEqual({ sandboxId: sbx });
  expect(capsEvidenceTemplate({ op: 'template.build_from_image', sandboxId: null, payload: { templateId: tpl } })).toEqual({ templateId: tpl });

  expect(await templateVolumeSupport(tpl)).toBeNull();
  await recordGuestCaps(tpl, []);
  expect(await templateVolumeSupport(tpl)).toBe(false);
  await pg`UPDATE templates SET guest_caps_at = now() - make_interval(secs => ${GUEST_CAPS_NEGATIVE_TTL_MS / 1000 + 60}) WHERE id = ${tpl}`;
  expect(await templateVolumeSupport(tpl)).toBeNull(); // healed: the next boot observes again
  await recordGuestCaps(tpl, ['exec', 'vol1']);
  expect(await templateVolumeSupport(tpl)).toBe(true);
});

dbTest('a new mount waits for a deleted writer\'s last commit, never for a live one\'s', async () => {
  const { departingWriters, onSandboxState, waitForDepartingWriters } = await import('./mounts');
  const { notifyVol, headKey } = await import('./events');
  const v = await volume();
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sandboxesMade.push(sbx);
  const mount = newMountId(), side = newCommitId(), job = newMergeJobId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, 'mounted')`;
  await commit(v.id, { id: side, baseId: v.head, mountId: mount });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${job}, ${v.id}, ${side}, 'pending')`;
  // A busy shared volume: its live writer's merges hold no mount up.
  expect(await departingWriters(v.id)).toEqual({ mounts: 0, merges: 0 });
  // DELETE returned; the host has not run the final commit yet.
  await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${sbx}`;
  expect(await departingWriters(v.id)).toEqual({ mounts: 1, merges: 1 });
  // The host finished the delete; the final commit is still in the merge queue.
  await onSandboxState(sbx, 'deleted');
  expect(await departingWriters(v.id)).toEqual({ mounts: 0, merges: 1 });
  const landed = setTimeout(async () => {
    await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${job}`;
    notifyVol(headKey(v.id));
  }, 300);
  const t0 = Date.now();
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 5_000)).toBe(true);
  expect(Date.now() - t0).toBeLessThan(2_000);
  clearTimeout(landed);
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 5_000)).toBe(false);
});

// Prod E2E 2026-10-17: children kept being deleted while new ones attached,
// so a wait for "no writer leaving" never ended and every attach rode the
// 15 s bound. A wait follows only the departures it started with, and a
// subdir mount only those that can change its folder.
dbTest('a new mount waits only for the departures in flight when it asked, and only those that reach its folder', async () => {
  const { waitForDepartingWriters } = await import('./mounts');
  const { notifyVol, headKey } = await import('./events');
  const v = await volume();
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const leaving = async (path: string, sub: string) => {
    const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
    sandboxesMade.push(sbx);
    const mount = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, ${path}, ${sub}, 1, ${v.head}, ${v.head}, 'mounted')`;
    await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${sbx}`;
    return mount;
  };
  const gone = (mount: string) => pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE id = ${mount}`;

  // A child leaving children/a does not hold up a mount of children/b, nor a
  // sibling whose name only shares a prefix; it does hold up the whole volume.
  const a = await leaving('/out', 'children/a');
  let t0 = Date.now();
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 2_000, 'children/b')).toBe(false);
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 2_000, 'children/ab')).toBe(false);
  expect(Date.now() - t0).toBeLessThan(500);
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 300, 'children')).toBe(true);
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 300, 'children/a/deeper')).toBe(true);

  // The wait ends when the first departure lands, though another child
  // started leaving in the meantime.
  setTimeout(async () => { await leaving('/out2', 'children/c'); }, 100);
  setTimeout(async () => { await gone(a); notifyVol(headKey(v.id)); }, 400);
  t0 = Date.now();
  expect(await waitForDepartingWriters({ id: v.id, name: v.id }, 5_000)).toBe(true);
  expect(Date.now() - t0).toBeLessThan(2_000);
});

// Rig 2026-10-28: a sandbox was deleted while its 3.2M-file final commit was
// still uploading on its host; a new sandbox on the other host mounted the
// volume 15 s later at the head from before it (418,935 files), and the
// final commit landed minutes later as an orphan. A head mount waits for such
// a writer however long it takes and is refused at the bound, unless the
// writer's host has gone silent or been marked lost.
dbTest('a head mount is refused while another host still saves a departed writer\'s last writes, never for a lost host', async () => {
  const { prepareMounts, waitForDepartingWriters, departingWaits } = await import('./mounts');
  const v = await volume();
  const saving = await makeHost(pg, { state: 'ready' });
  hostsMade.push(saving);
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const leaving = async (state: string, deletedAgoS: number) => {
    const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: saving });
    sandboxesMade.push(sbx);
    const mount = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes, updated_at)
             VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${saving}, '/data', 1, ${v.head}, ${v.head}, ${state}, 4096, now() - make_interval(secs => ${deletedAgoS}))`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() - make_interval(secs => ${deletedAgoS}) WHERE id = ${sbx}`;
    return mount;
  };
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ status: e.status, code: e.code, mounts: e.extra?.mount_ids }));
  const head = (d = '') => waitForDepartingWriters({ id: v.id, name: v.id }, 300, d, { refuse: true });

  // An unflushed final commit retrying for minutes on a live host: the create
  // or attach is refused at the bound, not opened at the old head.
  const unflushed = await leaving('unflushed', 7 * 60);
  const refused = departingWaits.refused;
  expect(await refusal(prepareMounts(orgId, [{ mountPath: '/data', volume: v.id, readOnly: false, subdir: '' }], { subimageWaitMs: 0, mayCreateSubdirs: false })))
    .toEqual({ status: 409, code: 'volume_flushing', mounts: [unflushed] });
  expect(departingWaits.refused).toBe(refused + 1);
  // So is a mount still open on a sandbox deleted minutes ago whose host is
  // still running the delete.
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${unflushed}`;
  const open = await leaving('mounted', 3 * 60);
  const [{ sandbox_id: openSbx }] = await pg`SELECT sandbox_id FROM volume_mounts WHERE id = ${open}`;
  await makeHostCommand(pg, { hostId: saving, sandboxId: openSbx }, { op: 'sandbox.delete', status: 'in_progress' });
  expect(await refusal(head())).toEqual({ status: 409, code: 'volume_flushing', mounts: [open] });
  // A read-only head mount is not a writer and holds nothing up.
  await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${open}`;
  expect(await head()).toBe(false);
  await pg`UPDATE volume_mounts SET read_only = false WHERE id = ${open}`;

  // A silent host saves nothing: the mount goes ahead (vol_unflushed pages).
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '6 minutes' WHERE id = ${saving}`;
  expect(await head()).toBe(false);
  await pg`UPDATE hosts SET last_heartbeat = now(), state = 'lost' WHERE id = ${saving}`;
  expect(await head()).toBe(false);
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${saving}`;
  expect(await refusal(head())).toMatchObject({ code: 'volume_flushing' });

  // The final commit landed as a side commit whose merge is still queued:
  // refused until the merge lands, however old the job.
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${open}`;
  const side = newCommitId(), job = newMergeJobId();
  await commit(v.id, { id: side, baseId: v.head, mountId: open, kind: 'orphan' });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, created_at) VALUES (${job}, ${v.id}, ${side}, 'pending', now() - interval '10 minutes')`;
  expect(await refusal(head())).toMatchObject({ status: 409, code: 'volume_flushing', mounts: [] });
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${job}`;
  expect(await head()).toBe(false);
}, 30_000);

// A departing writer whose save can never land on its own (a tree too large
// to index, a mutation over the scratch budget) is not waited on: refused, a
// head mount of a shared volume would be held until an operator fenced the
// writer's whole host. Nor is a mount of a sandbox whose stop wedged with no
// live stop command left: only a teardown the host is still running saves.
dbTest('a head mount goes ahead past a departing writer whose save is stuck, and past a wedged stop', async () => {
  const { prepareMounts, waitForDepartingWriters, departingWaits } = await import('./mounts');
  const v = await volume();
  const host = await makeHost(pg, { state: 'ready' });
  hostsMade.push(host);
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const head = () => waitForDepartingWriters({ id: v.id, name: v.id }, 300, '', { refuse: true });
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: host });
  sandboxesMade.push(sbx);
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() - interval '10 minutes' WHERE id = ${sbx}`;
  const stuck = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes, error)
           VALUES (${stuck}, ${v.id}, ${orgId}, ${sbx}, ${host}, '/data', 1, ${v.head}, ${v.head}, 'unflushed', 3000000000,
             'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover): 3200000 entries')`;
  const before = departingWaits.stuck;
  expect(await prepareMounts(orgId, [{ mountPath: '/data', volume: v.id, readOnly: false, subdir: '' }], { subimageWaitMs: 0, mayCreateSubdirs: false })).toHaveLength(1);
  expect(departingWaits.stuck).toBe(before + 1);
  await pg`UPDATE volume_mounts SET error = 'final commit failed; retrying: index: delta: volimg: scratch image over budget' WHERE id = ${stuck}`;
  expect(await head()).toBe(false);
  // A transient failure is still in flight: refused.
  await pg`UPDATE volume_mounts SET error = 'final commit failed; retrying: s3: 503 SlowDown' WHERE id = ${stuck}`;
  expect(await head().then(() => null, (e: any) => e.code)).toBe('volume_flushing');
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${stuck}`;

  // A stop wedged for hours: the row is still 'mounted', its stop command
  // long finished. Nothing is saving, so nothing is waited on.
  const wedged = await makeSandbox(pg, { orgId, templateId: tpl, hostId: host }, { state: 'stopping' });
  sandboxesMade.push(wedged);
  const open = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, updated_at)
           VALUES (${open}, ${v.id}, ${orgId}, ${wedged}, ${host}, '/data', 1, ${v.head}, ${v.head}, 'mounted', now() - interval '3 hours')`;
  const stop = await makeHostCommand(pg, { hostId: host, sandboxId: wedged }, { op: 'sandbox.stop', status: 'done', finishedAt: new Date(Date.now() - 3 * 3600_000) });
  expect(await head()).toBe(false);
  // While the stop is live it is saving that mount: refused.
  await pg`UPDATE host_commands SET status = 'in_progress', finished_at = NULL, picked_at = now() WHERE id = ${stop}`;
  expect(await head().then(() => null, (e: any) => e.code)).toBe('volume_flushing');
  // Past its visibility window the reaper would fail it: not saving any more.
  await pg`UPDATE host_commands SET picked_at = now() - make_interval(secs => visibility_timeout_s + 1) WHERE id = ${stop}`;
  expect(await head()).toBe(false);
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${open}`;
}, 30_000);

// A departing mount whose final commit lands off the head (another writer
// moved it) becomes a merge job of its side commit, and its row ends, while
// a new mount waits on it. The wait follows it into that merge.
dbTest('a departing mount that turns into a merge job during the wait is still waited on', async () => {
  const { waitForDepartingWriters } = await import('./mounts');
  const v = await volume();
  const host = await makeHost(pg, { state: 'ready' });
  hostsMade.push(host);
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: host });
  sandboxesMade.push(sbx);
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sbx}`;
  const leaving = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes)
           VALUES (${leaving}, ${v.id}, ${orgId}, ${sbx}, ${host}, '/data', 1, ${v.head}, ${v.head}, 'unflushed', 4096)`;
  const side = newCommitId(), job = newMergeJobId();
  const wait = waitForDepartingWriters({ id: v.id, name: v.id }, 1_500, '', { refuse: true })
    .then(() => null, (e: any) => ({ code: e.code, merges: e.extra?.merge_job_ids }));
  await new Promise((r) => setTimeout(r, 400));
  await commit(v.id, { id: side, baseId: v.head, mountId: leaving, kind: 'orphan' });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${job}, ${v.id}, ${side}, 'pending')`;
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${leaving}`;
  expect(await wait).toEqual({ code: 'volume_flushing', merges: [job] });
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${job}`;
}, 30_000);

dbTest('a lost host ends its live mounts but keeps the unflushed and parked ones', async () => {
  const { markHostMountsLost } = await import('./mounts');
  const v = await volume();
  const live = newMountId(), unflushed = newMountId(), parked = newMountId();
  for (const [id, state] of [[live, 'mounted'], [unflushed, 'unflushed'], [parked, 'parked']] as const) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${id}, ${v.id}, ${orgId}, ${`sbx_lost_${id}`}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, ${state})`;
  }
  await markHostMountsLost(hostId);
  const rows = await pg`SELECT id, state FROM volume_mounts WHERE id IN (${live}, ${unflushed}, ${parked})`;
  const st = new Map(rows.map((r: any) => [r.id, r.state]));
  expect(st.get(live)).toBe('lost');
  // Its overlays are durable on that host: a reboot brings them back.
  expect(st.get(unflushed)).toBe('unflushed');
  // A stopped sandbox's mount: no VM went with the host, and nothing would
  // ever bring a lost one back; its next start remounts it.
  expect(st.get(parked)).toBe('parked');
});

dbTest('a deleted volume opens no upload intent', async () => {
  const { hostBeginIntent } = await import('./hostApi');
  const v = await volume();
  await pg`UPDATE volumes SET gateway_host_id = ${hostId}, deleted_at = now() WHERE id = ${v.id}`;
  const r = await hostBeginIntent(hostId, { volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head });
  expect([r.status, (r.body as any).code]).toEqual([404, 'volume_not_found']);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${v.id}`;
  expect(n).toBe(0);
});

dbTest('the host a data-mount sandbox left is fenced once the sandbox moves again, not forbidden', async () => {
  // Prod 2026-09-30: restore_from_backup moved a sandbox from host A to B, a
  // second restore re-placed it on B (prev_host_id B), and A's generation of
  // its /data mount got a 403 for good: vold retried every 30 s for a week
  // and paged hourly, long after the volume was deleted and purged.
  const { hostBeginIntent, hostSubmitCommit } = await import('./hostApi');
  const v = await volume();
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const other = await makeHost(pg, { state: 'ready' });
  try {
    const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: other });
    sandboxesMade.push(sbx);
    await pg`UPDATE sandboxes SET prev_host_id = ${hostId} WHERE id = ${sbx}`;
    const mount = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${other}, '/data', 5, ${v.head}, ${v.head}, 'mounted')`;
    const body = () => ({ volumeId: v.id, mountId: mount, commitId: newCommitId(), baseCommitId: v.head, generation: 4,
      imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1073741824 });
    // The host the sandbox just left still lands its final commit.
    expect((await hostBeginIntent(hostId, body())).status).toBe(200);
    // The sandbox moved again: that host is no writer any more, and is told so for good.
    await pg`UPDATE sandboxes SET prev_host_id = ${other} WHERE id = ${sbx}`;
    for (const r of [await hostBeginIntent(hostId, body()), await hostSubmitCommit(hostId, body())]) {
      expect([r.status, (r.body as any).code]).toEqual([409, 'mount_fenced']);
    }
    // Deleted (and later purged) changes nothing: still final.
    await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${v.id}`;
    const r = await hostBeginIntent(hostId, body());
    expect([r.status, (r.body as any).code]).toEqual([409, 'mount_fenced']);
  } finally {
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v.id}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v.id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE host_id = ${other})`;
    await pg`DELETE FROM sandboxes WHERE host_id = ${other}`;
    await pg`DELETE FROM hosts WHERE id = ${other}`;
  }
});

dbTest('a pull that finishes inside a detach leaves the detach in charge, and a busy detach leaves a mount that parks at the next stop', async () => {
  const { onVolCommandComplete } = await import('./hostApi');
  const { reportMount } = await import('./mounts');
  const v = await volume();
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  // The pull route set pulling; the detach route then set unmounting and named its command.
  const pull = await makeHostCommand(pg, { hostId, sandboxId: sbx }, { op: 'volume.pull', status: 'done' });
  const detach = await makeHostCommand(pg, { hostId, sandboxId: sbx }, { op: 'volume.unmount', status: 'failed' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, command_id)
           VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, 'unmounting', ${detach})`;
  const cmd = (id: string, op: string) => ({ id, op, hostId, sandboxId: sbx, payload: { sandboxId: sbx, mountId: mount, head: { commitId: v.head } } });
  // The host runs the pull first (one device swap at a time per sandbox).
  await onVolCommandComplete(cmd(pull, 'volume.pull'), { status: 'done', result: { mountedCommitId: v.head, generation: 2, deviceId: 'd2', serial: 's2' } }, null);
  let [row] = await pg`SELECT state, generation, command_id FROM volume_mounts WHERE id = ${mount}`;
  expect([row!.state, row!.generation]).toEqual(['unmounting', 2]);
  // Then the detach is refused: open files.
  await onVolCommandComplete(cmd(detach, 'volume.unmount'), { status: 'failed', result: { code: 'volume_busy' }, errorMessage: 'open files' }, null);
  [row] = await pg`SELECT state, command_id FROM volume_mounts WHERE id = ${mount}`;
  expect([row!.state, row!.command_id]).toEqual(['mounted', null]);
  // A stop: the mount parks for the next start instead of ending.
  expect(await reportMount(hostId, mount, { state: 'unmounted', generation: 2 })).toBe(true);
  [row] = await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${mount}`;
  expect([row!.state, row!.unmounted_at]).toEqual(['parked', null]);
});

dbTest('a merge batch that changes nothing finishes its jobs and leaves head where it is', async () => {
  const { dispatchMerge, completeMerge } = await import('./commits');
  const v = await volume();
  const side = newCommitId();
  await commit(v.id, { id: side, baseId: v.head, mountId: newMountId() });
  const job = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path) VALUES (${job}, ${v.id}, ${side}, '')`;
  const cmd = await dispatchMerge(v.id);
  const [row] = await pg`SELECT payload FROM host_commands WHERE id = ${cmd}`;
  expect((row!.payload as any).allowUnchanged).toBe(true);
  const body = {
    commandId: cmd!, headCommitId: v.head, commitId: (row!.payload as any).newCommitId, imageSha: sha(v.head.slice(-1)), indexSha: sha('e'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, jobs: [{ jobId: job, skipped: [{ path: '/d', reason: 'conflict_copy_limit' }] }], unchanged: true,
  };
  // A report that is not the head it merged onto is refused.
  await expect(completeMerge(hostId, { ...body, indexSha: sha('f') })).rejects.toMatchObject({ code: 'bad_request' });
  expect(await completeMerge(hostId, body)).toEqual({ headCommitId: v.head, seq: 1 });
  const [vol] = await pg`SELECT head_commit_id, commit_seq FROM volumes WHERE id = ${v.id}`;
  expect([vol!.head_commit_id, Number(vol!.commit_seq)]).toEqual([v.head, 1]);
  const [j] = await pg`SELECT state, result_commit_id FROM volume_merge_jobs WHERE id = ${job}`;
  expect([j!.state, j!.result_commit_id]).toEqual(['done', v.head]);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id} AND on_head`;
  expect(n!.n).toBe(1);
  const [sc] = await pg`SELECT overwritten_count FROM volume_commits WHERE id = ${side}`;
  expect(Number(sc!.overwritten_count)).toBe(1);
  // The gateway's retry of the same hand-off is answered the same way.
  expect(await completeMerge(hostId, body)).toEqual({ headCommitId: v.head, seq: 1 });
});

dbTest('a sub_path mount\'s commit carries its removed copies to the merge, never foreign-only', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  await pg`UPDATE volumes SET sync_mode = 'drive' WHERE id = ${v.id}`;
  const mount = newMountId(), id = newCommitId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${v.id}, ${orgId}, ${'sbx_' + mount.slice(3)}, '/data', 'docs', 1, ${v.head}, ${v.head}, 'mounted')`;
  // One of the head it was given, and one it never had (dropped).
  const removed = [{ path: 'a.txt', vid: v.head.slice(3) }];
  const r = await submitCommit({ volumeId: v.id, commitId: id, baseCommitId: v.head, mountId: mount, subPath: 'docs', imageSha: sha('8'), indexSha: sha('9'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox', foreignOnly: true,
    stats: { removed_copies: [...removed, { path: 'b.txt', vid: newCommitId().slice(3) }] } });
  expect(r.outcome).toBe('queued');
  let sent: any;
  for (let i = 0; i < 50 && !sent; i++) {
    const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${v.id}`;
    sent = rows[0]?.payload.jobs.find((j: any) => j.side.commitId === id);
    if (!sent) await Bun.sleep(20);
  }
  expect([sent.subPath, sent.removed]).toEqual(['docs', removed]);
});

dbTest('a commit carrying removed copies is merged even with the base\'s image, never foreign-only, and the job names them', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  await pg`UPDATE volumes SET sync_mode = 'drive' WHERE id = ${v.id}`;
  // Its row, ended: dispatch reads the given through it. The removed copy is
  // of the mount's own commit, which givenRemovedCopies keeps. (A single
  // writer's ended row would not do: its save is never merged.)
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, generation, base_commit_id, mounted_commit_id, state, unmounted_at)
           VALUES (${mount}, ${v.id}, ${orgId}, ${'sbx_' + mount.slice(3)}, '/data', 1, ${v.head}, NULL, 'unmounted', now())`;
  const base = newCommitId();
  await commit(v.id, { id: base, baseId: v.head, mountId: mount });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state) VALUES (${newMergeJobId()}, ${v.id}, ${base}, '', 'done')`;
  const [b] = await pg`SELECT image_sha, index_sha FROM volume_commits WHERE id = ${base}`;
  const removed = [{ path: 'docs/a.txt', vid: base.slice(3) }];
  const same = { volumeId: v.id, baseCommitId: base, mountId: mount, imageSha: b!.image_sha, indexSha: b!.index_sha,
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };

  // The same image with nothing to carry is a noop.
  expect((await submitCommit({ ...same, commitId: newCommitId(), stats: {} })).outcome).toBe('noop');

  // Carrying a removal (and claiming foreign-only), it is a side commit whose job runs.
  const carrier = newCommitId();
  const r = await submitCommit({ ...same, commitId: carrier, stats: { removed_copies: [...removed, { path: 7, vid: 'x' }] }, foreignOnly: true });
  expect(r.outcome).toBe('queued');
  const [job] = await pg`SELECT state FROM volume_merge_jobs WHERE side_commit_id = ${carrier}`;
  expect(job!.state).not.toBe('done');
  let payload: any = null;
  for (let i = 0; i < 50 && !payload; i++) {
    const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${v.id}`;
    payload = rows[0]?.payload ?? null;
    if (!payload) await Bun.sleep(20);
  }
  const sent = (payload?.jobs ?? []).find((j: any) => j.side.commitId === carrier);
  expect(sent?.removed).toEqual(removed);

  // Head at the base with nothing queued: head lacks the copies, a noop.
  const v2 = await volume();
  const r2 = await submitCommit({ ...same, volumeId: v2.id, baseCommitId: v2.head, mountId: null,
    imageSha: sha(v2.head.slice(-1)), indexSha: sha('e'), commitId: newCommitId(), stats: { removed_copies: removed } });
  expect(r2.outcome).toBe('noop');
});

// What a drive commit's stats say and its image cannot show: the removals that
// are not its mount's own, and the copies it removed before a commit held them.
// A commit sent again after its merge failed is a new row without those stats,
// so its job names what the commits it stands for said. The cases are shared
// with the host, whose saves say this and whose gateway merges these jobs
// (cmd/host-agent/vol_foreign_removed_test.go).
dbTest('the merge job of a drive commit names what its image cannot show, also after a failed merge', async () => {
  const { dispatchMerge } = await import('./commits');
  type Job = { side: { commitId: string }; base: { commitId: string }; removed?: unknown; foreignRemoved?: unknown; ownCommits?: unknown; resubmitOf?: unknown };
  type Case = { name: string; saves: Array<{ id: string; base: string; merge: string; stats: Record<string, unknown> }>; jobs: Job[] };
  const file = readFileSync(new URL('./testdata/foreignRemoved.json', import.meta.url), 'utf8');
  const says = (j: Job) => ({ side: j.side.commitId, base: j.base.commitId, removed: j.removed, foreignRemoved: j.foreignRemoved, ownCommits: j.ownCommits, resubmitOf: j.resubmitOf });
  const tpl = await makeTemplate(pg);
  templatesMade.push(tpl);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sandboxesMade.push(sbx);
  for (const mode of ['drive', 'git']) {
    for (const [n, shared] of (JSON.parse(file) as Case[]).entries()) {
      const v = await volume();
      await pg`UPDATE volumes SET sync_mode = ${mode} WHERE id = ${v.id}`;
      const ids = new Map([[shared.saves[0]!.base, v.head]]);
      for (const s of shared.saves) ids.set(s.id, newCommitId());
      const c = JSON.parse(JSON.stringify(shared).replace(/vc_\w{26}/g, (id) => ids.get(id)!)) as Case;
      const mountId = newMountId();
      await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
               VALUES (${mountId}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, ${`/${mode}${n}`}, 1, ${v.head}, ${v.head}, 'mounted')`;
      for (const s of c.saves) {
        await commit(v.id, { id: s.id, baseId: s.base, mountId, stats: s.stats });
        await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, attempts, finished_at)
                 VALUES (${newMergeJobId()}, ${v.id}, ${s.id}, ${s.merge}, ${s.merge === 'failed' ? 5 : 0}, ${s.merge === 'pending' ? null : new Date()})`;
      }
      const cmd = await dispatchMerge(v.id);
      const [row] = await pg`SELECT payload FROM host_commands WHERE id = ${cmd}`;
      const want = c.jobs.map((j) => (mode === 'drive' ? j : { ...j, removed: undefined, foreignRemoved: undefined }));
      expect({ name: c.name, mode, jobs: (row!.payload as any).jobs.map(says) }).toEqual({ name: c.name, mode, jobs: want.map(says) });
    }
  }
});

dbTest('a commit sent again names every removal that is not its mount\'s own, or all of them when there are too many', async () => {
  const { ownCommitsOf } = await import('./commits');
  const { db } = await import('../db/client');
  const named = async (stats: Array<Record<string, unknown>>) => {
    const v = await volume();
    const mountId = newMountId(), origin = newCommitId(), side = newCommitId();
    for (const [i, s] of stats.entries()) await commit(v.id, { id: i ? newCommitId() : origin, baseId: v.head, mountId, stats: s });
    await commit(v.id, { id: side, baseId: v.head, mountId, stats: { resubmit_of: origin } });
    const [r] = await pg`SELECT * FROM volume_commits WHERE id = ${side}`;
    return (await ownCommitsOf(db as any, v.id, [{ ...r, mountId, createdAt: r!.created_at } as any])).get(side)!.foreignRemoved;
  };
  expect(await named([{ foreign_removed: ['a/f', 7] }, {}, { foreign_removed: ['a/f', 'b/'] }])).toEqual(['a/f', 'b/']);
  expect(await named([{}, {}])).toEqual([]);
  const long = (c: string) => Array.from({ length: 40 }, (_, i) => `${c}${i}/`.padStart(1000, 'x'));
  expect(await named([{ foreign_removed: long('a') }])).toHaveLength(40);
  expect(await named([{ foreign_removed: long('a') }, { foreign_removed: long('b') }])).toEqual(['/']);
  // The same names again and again are no more names, until there is too much to read.
  expect(await named(Array.from({ length: 5 }, () => ({ foreign_removed: long('a') })))).toHaveLength(40);
  expect(await named(Array.from({ length: 9 }, () => ({ foreign_removed: long('a') })))).toEqual(['/']);
  expect(await named([{ foreign_removed: ['a/f'] }, { foreign_removed: ['/'] }])).toEqual(['/']);
});

dbTest('a merge that died with the gateway\'s agent goes back to the FIFO at the next heartbeat, nobody charged', async () => {
  const { dispatchMerge } = await import('./commits');
  const { failVolCommandsOfDeadAgent } = await import('./hostApi');
  const v = await volume();
  const side = newCommitId();
  await commit(v.id, { id: side, baseId: v.head, mountId: newMountId() });
  const job = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path) VALUES (${job}, ${v.id}, ${side}, '')`;
  const cmd = await dispatchMerge(v.id);
  expect(cmd).toBeTruthy();
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now() - interval '30 seconds' WHERE id = ${cmd}`;
  // The restarted agent holds it: still running, untouched.
  await failVolCommandsOfDeadAgent(hostId, [cmd!]);
  let [j] = await pg`SELECT state FROM volume_merge_jobs WHERE id = ${job}`;
  expect(j!.state).toBe('running');
  // It does not: failed, and its job requeued at once (an outage: no attempt
  // charged), not left running until the minute reaper finds it.
  await failVolCommandsOfDeadAgent(hostId, []);
  const [c] = await pg`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(c!.status).toBe('failed');
  [j] = await pg`SELECT state, attempts, command_id FROM volume_merge_jobs WHERE id = ${job}`;
  expect([j!.state, Number(j!.attempts), j!.command_id]).toEqual(['pending', 0, null]);
  // Its backoff ends within seconds and the next batch goes to the gateway.
  await pg`UPDATE volume_merge_jobs SET not_before = NULL WHERE id = ${job}`;
  const next = await dispatchMerge(v.id);
  expect(next).toBeTruthy();
  expect(next).not.toBe(cmd);
});

dbTest('concurrent writers on one base: one lands on head, the rest merge in one batch, and no job is left behind', async () => {
  const { submitCommit, completeMerge } = await import('./commits');
  const v = await volume();
  const mounts = [newMountId(), newMountId(), newMountId(), newMountId()];
  for (const m of mounts) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${m}, ${v.id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, 'mounted')`;
  }
  const ids = mounts.map(() => newCommitId());
  const rs = await Promise.all(mounts.map((m, i) => submitCommit({
    volumeId: v.id, commitId: ids[i]!, baseCommitId: v.head, mountId: m, hostId, imageSha: sha(String(i + 1)), indexSha: sha('f'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox',
  })));
  expect(rs.map((r) => r.outcome).sort()).toEqual(['fast', 'queued', 'queued', 'queued']);
  for (const [i, m] of mounts.entries()) {
    const [row] = await pg`SELECT base_commit_id FROM volume_mounts WHERE id = ${m}`;
    expect(row!.base_commit_id).toBe(ids[i]);
  }
  // Hand back every batch the dispatcher sends, as the gateway would.
  for (let spin = 0; ; spin++) {
    const left = await pg`SELECT id, state, command_id FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state IN ('pending', 'running') ORDER BY seq`;
    if (!left.length) break;
    const running = left.filter((j: any) => j.state === 'running');
    if (!running.length) {
      expect(spin).toBeLessThan(100); // a pending job nothing will dispatch is data that never reaches head
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    const [{ head }] = await pg`SELECT head_commit_id AS head FROM volumes WHERE id = ${v.id}`;
    await completeMerge(hostId, { commandId: running[0].command_id, headCommitId: head, commitId: newCommitId(),
      imageSha: sha('c'), indexSha: sha('d'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0,
      jobs: running.map((j: any) => ({ jobId: j.id, overwritten: [{ path: 'f', reason: 'conflict' }] })) });
    await pg`UPDATE host_commands SET status = 'done' WHERE id = ${running[0].command_id}`;
  }
  const jobs = await pg`SELECT j.state, c.overwritten_count FROM volume_merge_jobs j JOIN volume_commits c ON c.id = j.side_commit_id WHERE j.volume_id = ${v.id}`;
  expect(jobs.map((j: any) => [j.state, j.overwritten_count])).toEqual([['done', 1], ['done', 1], ['done', 1]]);
  const [vol] = await pg`SELECT commit_seq FROM volumes WHERE id = ${v.id}`;
  expect(Number(vol!.commit_seq)).toBeGreaterThanOrEqual(3);
});

dbTest('two conditional writes from the same head: exactly one lands, the other records nothing', async () => {
  const { submitCommit } = await import('./commits');
  for (let i = 0; i < 8; i++) {
    const v = await volume();
    const a = newCommitId(), b = newCommitId();
    const args = (id: string, img: string) => ({
      volumeId: v.id, commitId: id, baseCommitId: v.head, requireHead: true,
      imageSha: sha(img), indexSha: sha('f'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 1, authorKind: 'api_key' as const,
    });
    const [ra, rb] = await Promise.allSettled([submitCommit(args(a, '2')), submitCommit(args(b, '3'))]);
    const won = [ra, rb].filter((r) => r.status === 'fulfilled');
    const lost = [ra, rb].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect((won[0] as PromiseFulfilledResult<{ outcome: string }>).value.outcome).toBe('fast');
    expect(lost[0]!.reason).toMatchObject({ status: 409, code: 'head_moved' });
    // The loser left no side commit and no merge job: nothing can replay it over the winner.
    expect(await pg`SELECT 1 FROM volume_commits WHERE id IN (${a}, ${b}) AND NOT on_head`).toHaveLength(0);
    expect(await pg`SELECT 1 FROM volume_merge_jobs WHERE volume_id = ${v.id}`).toHaveLength(0);
  }
});

// A batch about to run past its deadline lands its first jobs and names only
// those: the rest go straight back to the FIFO, uncharged, and head the next
// batch. Left running, they waited for the reaper and were charged a failure.
dbTest('a partial merge hand-off requeues the jobs it left out', async () => {
  const { submitCommit, completeMerge, dispatchMerge } = await import('./commits');
  const v = await volume();
  const mounts = [newMountId(), newMountId(), newMountId(), newMountId()];
  for (const m of mounts) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${m}, ${v.id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, 'mounted')`;
  }
  // The first commit is fast-forwarded; the three behind it queue.
  for (const [i, m] of mounts.entries()) {
    await submitCommit({ volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: m, hostId, imageSha: sha(String(i + 1)),
      indexSha: sha('f'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' });
  }
  // Each queued commit dispatched what was there; send the three as one batch.
  await pg`UPDATE volume_merge_jobs SET state = 'pending', command_id = NULL WHERE volume_id = ${v.id} AND state = 'running'`;
  await dispatchMerge(v.id);
  const running = await pg`SELECT id, command_id FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state = 'running' ORDER BY seq`;
  expect(running.length).toBe(3);
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE id = ${running[0]!.command_id}`;
  expect(cmd!.payload.allowPartial).toBe(true);
  const [{ head }] = await pg`SELECT head_commit_id AS head FROM volumes WHERE id = ${v.id}`;
  await completeMerge(hostId, { commandId: running[0]!.command_id, headCommitId: head, commitId: newCommitId(),
    imageSha: sha('c'), indexSha: sha('d'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, jobs: [{ jobId: running[0]!.id }] });
  const after = await pg`SELECT id, state, command_id, failures, attempts FROM volume_merge_jobs WHERE volume_id = ${v.id} ORDER BY seq`;
  const byId = new Map(after.map((j: any) => [j.id, j]));
  expect(byId.get(running[0]!.id)!.state).toBe('done');
  for (const j of running.slice(1)) {
    const row = byId.get(j.id)! as any;
    // Back in the FIFO (or already in the next batch the hand-off sent), never charged.
    expect(['pending', 'running']).toContain(row.state);
    expect(row.command_id === null || row.command_id !== running[0]!.command_id).toBe(true);
    expect([Number(row.failures), Number(row.attempts)]).toEqual([0, 0]);
  }
});

dbTest('the merge reaper goes past a volume whose dispatch throws, and backs it off', async () => {
  const { reapMergeJobs, reaperBackoff } = await import('./gc');
  const bad = await volume(), good = await volume();
  const [sb, sg] = [newCommitId(), newCommitId()];
  await commit(bad.id, { id: sb, baseId: bad.head });
  await commit(good.id, { id: sg, baseId: good.head });
  const [jb, jg] = [newMergeJobId(), newMergeJobId()];
  // The bad volume's job is the older one, so it is dispatched first.
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${jb}, ${bad.id}, ${sb}, 'pending')`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${jg}, ${good.id}, ${sg}, 'pending')`;
  // A head with no commit row throws in dispatch, under the volume lock.
  await pg`UPDATE volumes SET head_commit_id = ${newCommitId()} WHERE id = ${bad.id}`;
  await reapMergeJobs();
  const state = async (j: string) => (await pg`SELECT state FROM volume_merge_jobs WHERE id = ${j}`)[0]!.state;
  expect(await state(jg)).toBe('running');
  expect(await state(jb)).toBe('pending');
  expect(reaperBackoff.get(bad.id)?.fails).toBe(1);
  // Backing off: the next tick does not try it again.
  await reapMergeJobs();
  expect(reaperBackoff.get(bad.id)?.fails).toBe(1);
  // Fixed and due again: dispatched, and its backoff forgotten.
  await pg`UPDATE volumes SET head_commit_id = ${bad.head} WHERE id = ${bad.id}`;
  reaperBackoff.get(bad.id)!.until = 0;
  await reapMergeJobs();
  expect(await state(jb)).toBe('running');
  expect(reaperBackoff.has(bad.id)).toBe(false);
});

dbTest('ownCommitsOf answers every resubmitted side of a batch in one statement, as it did one by one', async () => {
  const { ownCommitsOf } = await import('./commits');
  const { db } = await import('../db/client');
  const v = await volume();
  const [ma, mb] = [newMountId(), newMountId()];
  const at = (ms: number) => new Date(Date.now() - 60_000 + ms);
  const mk = async (id: string, mountId: string, ms: number, stats: Record<string, unknown> = {}) => {
    await commit(v.id, { id, baseId: v.head, mountId, stats });
    await pg`UPDATE volume_commits SET created_at = ${at(ms)} WHERE id = ${id}`;
  };
  // Mount a: origin, one more unmerged commit, one merged, then the resubmission.
  const [oa, a1, a2, ra] = [newCommitId(), newCommitId(), newCommitId(), newCommitId()];
  await mk(oa, ma, 0, { dirty_blocks: 1 });
  await mk(a1, ma, 10, { dirty_blocks: 2, changed_paths: 3 });
  await mk(a2, ma, 20);
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, finished_at) VALUES (${newMergeJobId()}, ${v.id}, ${a2}, 'done', now())`;
  await mk(ra, ma, 30, { resubmit_of: oa, dirty_blocks: 4 });
  // Mount b: its resubmission names an origin of mount a (names nothing).
  const rb = newCommitId();
  await mk(rb, mb, 40, { resubmit_of: oa, dirty_blocks: 5 });
  // A plain side is not looked at.
  const plain = newCommitId();
  await mk(plain, mb, 50);
  const rows = await pg`SELECT * FROM volume_commits WHERE id IN (${ra}, ${rb}, ${plain})`;
  const rec = (id: string) => { const r = rows.find((x: any) => x.id === id)!; return { ...r, id, mountId: r.mount_id, stats: r.stats, createdAt: r.created_at } as any; };
  const own = await ownCommitsOf(db as any, v.id, [rec(ra), rec(rb), rec(plain)]);
  expect(own.get(ra)).toEqual({ ids: [oa, a1], resubmitOf: oa, dirtyBlocks: 7, changedPaths: 3, removedCopies: [], foreignRemoved: [] });
  expect(own.get(rb)).toEqual({ ids: [], dirtyBlocks: 5, changedPaths: 0, removedCopies: [], foreignRemoved: [] });
  expect(own.has(plain)).toBe(false);
  // The same answer asked one side at a time.
  expect((await ownCommitsOf(db as any, v.id, [rec(ra)])).get(ra)).toEqual(own.get(ra)!);
});

dbTest('mountMergePending is scoped to the volume', async () => {
  const { mountMergePending } = await import('./hostApi');
  const v = await volume(), other = await volume();
  const mount = newMountId(), side = newCommitId(), job = newMergeJobId();
  await commit(v.id, { id: side, baseId: v.head, mountId: mount });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${job}, ${v.id}, ${side}, 'running')`;
  expect(await mountMergePending(v.id, mount)).toBe(true);
  expect(await mountMergePending(other.id, mount)).toBe(false);
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${job}`;
  expect(await mountMergePending(v.id, mount)).toBe(false);
});
