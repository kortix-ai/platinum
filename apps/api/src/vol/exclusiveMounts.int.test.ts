// Exclusive mounts (docs/internal/ptxp-v2.md, the work volume), against a real
// schema: a volume mounted exclusively has one writer, fenced exactly like a
// root disk. No other mount of it may exist; its commits only move the head
// forward from its host and generation, never as a side commit or a merge; a
// start re-points it at head only once its last session's writes are saved;
// and it cannot be deleted, detached, pulled or restored under its sandbox.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostA = '';
let hostB = '';
let templateId = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  for (const h of [hostA, hostB]) {
    await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${h}`;
  }
  templateId = await makeTemplate(pg, {});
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
  for (const s of sandboxesMade) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`UPDATE volumes SET attached_to = null WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(opts: { syncMode?: 'git' | 'drive'; createdAgo?: string } = {}): Promise<{ id: string; head: string; name: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path, sync_mode, created_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1,
             null, ${opts.syncMode ?? 'drive'}, now() - ${opts.createdAgo ?? '0 seconds'}::interval)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head, name: id.toLowerCase() };
}

/** A sandbox on `host` with `vid` mounted at /work, exclusively unless `exclusive` is false. */
async function workSandbox(vid: string, head: string, host: string, o: { state?: string; generation?: number; sbxState?: string; exclusive?: boolean; error?: string | null; dirty?: number } = {}) {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: host }, { state: o.sbxState ?? 'running' });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state, exclusive, error, dirty_bytes)
           VALUES (${mount}, ${vid}, ${orgId}, ${sbx}, ${host}, '/work', '', false, ${o.generation ?? 1}, ${head}, ${head},
             ${o.state ?? 'mounted'}, ${o.exclusive ?? true}, ${o.error ?? null}, ${o.dirty ?? 0})`;
  return { sbx, mount };
}

// A distinct image per commit: a random one of nine repeated the last image
// one run in nine, and an identical image is a noop, not a fast-forward.
let imageN = 0;
const commitArgs = (vid: string, base: string, extra: Record<string, unknown>) => ({
  volumeId: vid, commitId: newCommitId(), baseCommitId: base, imageSha: (++imageN).toString(16).padStart(64, 'c'),
  indexSha: sha('a'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, ...extra,
});
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e?.code ?? String(e));
const sideCommits = async (vid: string) => Number((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${vid} AND on_head = false`)[0]!.n);
const mergeJobs = async (vid: string) => Number((await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${vid}`)[0]!.n);

// ── the create-time spec ──────────────────────────────────────────────────

test('an exclusive mount is a whole, writable, private mount at the head, in the map form only', async () => {
  const { parseSandboxVolumes } = await import('./mounts');
  const ok = parseSandboxVolumes({ '/work': { volume: 'w', exclusive: true, delete_with_sandbox: true }, '/data': { volume: 'd' } });
  expect(ok[0]).toMatchObject({ mountPath: '/work', exclusive: true, deleteWithSandbox: true, readOnly: false, subdir: '' });
  expect(ok[1]!.exclusive).toBeUndefined();
  const refused = (raw: unknown) => { try { parseSandboxVolumes(raw); return 'ok'; } catch (e: any) { return e.message as string; } };
  expect(refused({ '/work': { volume: 'w', exclusive: true, read_only: true } })).toContain('read_only');
  expect(refused({ '/work': { volume: 'w', exclusive: true, subdir: 'a' } })).toContain('subdir');
  // share is accepted and ignored on a block volume, an exclusive mount included.
  expect(refused({ '/work': { volume: 'w', exclusive: true, share: 'node' } })).toBe('ok');
  expect(refused({ '/work': { volume: 'w', delete_with_sandbox: true } })).toContain('needs exclusive');
  expect(refused({ '/': { volume: 'w', exclusive: true } })).not.toBe('ok');
  expect(refused([{ volume_id: 'w', mount_path: '/work', exclusive: true }])).toContain('map form');
  expect(refused({ '/work': { volume: 'w', exclusive: 'yes' } })).not.toBe('ok');
});

// ── single writer at mount time ───────────────────────────────────────────

dbTest('an exclusive mount is refused next to any other mount, and every mount is refused next to one', async () => {
  const { prepareMounts } = await import('./mounts');
  const { assertSingleWriter, assertAttachBeside } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const opts = { subimageWaitMs: 1000, mayCreateSubdirs: false };
  // A volume someone mounts (not exclusively): an exclusive mount of it is refused.
  const shared = await volume();
  await workSandbox(shared.id, shared.head, hostA, { exclusive: false });
  expect(await code(prepareMounts(orgId, [{ mountPath: '/work', volume: shared.id, readOnly: false, subdir: '', exclusive: true }], opts))).toBe('volume_in_use');

  // A volume mounted exclusively: a plain mount, a read-only one, a pinned one and another exclusive one are refused.
  const work = await volume();
  await workSandbox(work.id, work.head, hostA);
  for (const spec of [
    { mountPath: '/w', volume: work.id, readOnly: false, subdir: '' },
    { mountPath: '/w', volume: work.id, readOnly: true, subdir: '' },
    { mountPath: '/w', volume: work.id, readOnly: true, subdir: '', ref: work.head },
    { mountPath: '/w', volume: work.id, readOnly: false, subdir: '', exclusive: true },
  ]) {
    expect(await code(prepareMounts(orgId, [spec], opts)), JSON.stringify(spec)).toBe('volume_in_use');
  }
  // The attach of a running sandbox, under the create's lock.
  expect(await code(db.transaction(async (tx: any) => assertAttachBeside(tx, { id: work.id, name: work.name })))).toBe('volume_in_use');

  // A merge still queued: its landing would fence the new writer, so the mount waits.
  const queued = await volume();
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${queued.id}, ${orgId}, null, false, 'side', 'system', ${sha('3')}, ${sha('4')}, 1073741824, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state) VALUES (${'vj_' + side.slice(3)}, ${queued.id}, ${side}, '', 'pending')`;
  expect(await code(prepareMounts(orgId, [{ mountPath: '/work', volume: queued.id, readOnly: false, subdir: '', exclusive: true }], opts))).toBe('volume_busy');

  // Two creates that raced past prepareMounts: the second insert finds the first row under the lock.
  const raced = await volume();
  await workSandbox(raced.id, raced.head, hostA, { exclusive: false });
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'provisioning' });
  sandboxesMade.push(sbx);
  const res = await code(db.transaction(async (tx: any) => {
    await tx.execute((await import('drizzle-orm')).sql`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, exclusive)
      VALUES (${newMountId()}, ${raced.id}, ${orgId}, ${sbx}, ${hostA}, '/work', 1, 'pending', true)`);
    await assertSingleWriter(tx, [{ vol: { id: raced.id, name: raced.name } as any, mountPath: '/work', readOnly: false, subPath: '', commit: {} as any, baseCommitId: raced.head, exclusive: true }], sbx);
  }));
  expect(res).toBe('volume_in_use');
});

dbTest('a create hands an exclusive delete_with_sandbox volume to its sandbox, and the reaper takes it with the sandbox', async () => {
  const { assertSingleWriter, reapRootVolumes } = await import('./rootVolume');
  const { onSandboxState } = await import('./mounts');
  const { db } = await import('../db/client');
  const owned = await volume();
  const kept = await volume();
  const { sbx } = await workSandbox(owned.id, owned.head, hostA, { sbxState: 'stopped', state: 'parked' });
  await db.transaction(async (tx: any) => assertSingleWriter(tx, [
    { vol: { id: owned.id, name: owned.name } as any, mountPath: '/work', readOnly: false, subPath: '', commit: {} as any, baseCommitId: owned.head, exclusive: true, deleteWithSandbox: true },
  ], sbx));
  const [o] = await pg`SELECT attached_to, delete_with_sandbox FROM volumes WHERE id = ${owned.id}`;
  expect([o!.attached_to, o!.delete_with_sandbox]).toEqual([sbx, true]);

  // The user cannot delete it under the sandbox (it is the box's /work).
  const { deleteVolume } = await import('./service');
  const [row] = await pg`SELECT * FROM volumes WHERE id = ${owned.id}`;
  expect(await code(deleteVolume({ ...(row as any), id: owned.id, orgId, name: row!.name }))).toBe('volume_in_use');

  // An orphan a failed fork left (marked, never handed to a sandbox), and a plain volume.
  const orphan = await volume({ createdAgo: '20 minutes' });
  await pg`UPDATE volumes SET delete_with_sandbox = true WHERE id = ${orphan.id}`;
  await reapRootVolumes();
  let del = new Map((await pg`SELECT id, deleted_at FROM volumes WHERE id IN (${owned.id}, ${orphan.id}, ${kept.id})`).map((r: any) => [r.id, r.deleted_at !== null]));
  expect([del.get(owned.id), del.get(orphan.id), del.get(kept.id)]).toEqual([false, true, false]);

  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sbx}`;
  await onSandboxState(sbx, 'deleted');
  await reapRootVolumes();
  del = new Map((await pg`SELECT id, deleted_at FROM volumes WHERE id IN (${owned.id}, ${kept.id})`).map((r: any) => [r.id, r.deleted_at !== null]));
  expect([del.get(owned.id), del.get(kept.id)]).toEqual([true, false]);
});

// ── commits ───────────────────────────────────────────────────────────────

dbTest('only the exclusive mount, on its host, in its generation, moving the head forward, may commit — never a side commit', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const { mount } = await workSandbox(v.id, v.head, hostA, { generation: 2 });

  const first = await submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 2 }));
  expect(first.outcome).toBe('fast');
  // A stale base: on a shared mount this is a side commit and a merge; here it is fenced.
  expect(await code(submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 2 })))).toBe('mount_fenced');
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA, generation: 1 })))).toBe('mount_fenced');
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostB, generation: 2 })))).toBe('mount_fenced');
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA })))).toBe('mount_fenced');
  // The file API (the gateway, no mount) and any other mount.
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { hostId: hostA })))).toBe('volume_in_use');
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: newMountId(), hostId: hostA, generation: 2 })))).toBe('volume_in_use');
  // A foreign-only commit would be a settled side commit: refused and retried instead.
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA, generation: 2, foreignOnly: true })))).toBe('merge_pending');

  const second = await submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA, generation: 2 }));
  expect(second.outcome).toBe('fast');
  const [{ head_commit_id }] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(head_commit_id).toBe(second.commitId);
  expect(await sideCommits(v.id)).toBe(0);
  expect(await mergeJobs(v.id)).toBe(0);
});

dbTest('a merge queued under an exclusive mount refuses its commit (retried), never queues another', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const { mount } = await workSandbox(v.id, v.head, hostA, { generation: 1 });
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${v.id}, ${orgId}, null, false, 'side', 'system', ${sha('3')}, ${sha('4')}, 1073741824, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state) VALUES (${'vj_' + side.slice(3)}, ${v.id}, ${side}, '', 'pending')`;
  const err = await submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 1 })).then(() => null, (e: any) => e);
  expect([err?.code, err?.status, err?.extra?.retryable]).toEqual(['merge_pending', 503, true]);
  expect(await sideCommits(v.id)).toBe(1);
  expect(await mergeJobs(v.id)).toBe(1);
});

// ── a save after the single writer's row ended ────────────────────────────

/** End a mount row, as a delete's completion or the deleted-sandbox reaper does. */
const endMount = (mount: string) => pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${mount}`;
const headOf = async (vid: string) => (await pg`SELECT head_commit_id FROM volumes WHERE id = ${vid}`)[0]!.head_commit_id as string;
const jobOf = async (id: string) => (await pg`SELECT state, superseded_at, error FROM volume_merge_jobs WHERE id = ${id}`)[0] as any;

dbTest('an ended exclusive mount\'s late save lands only as its own fast-forward; any other is kept as a side commit, never merged', async () => {
  const { submitCommit } = await import('./commits');
  const { hostMountHead, hostSubmitCommit } = await import('./hostApi');
  const v = await volume({ syncMode: 'git' });
  const a = await workSandbox(v.id, v.head, hostA, { generation: 2 });
  const c1 = await submitCommit(commitArgs(v.id, v.head, { mountId: a.mount, hostId: hostA, generation: 2 }));
  expect(c1.outcome).toBe('fast');
  await endMount(a.mount);

  // Nothing holds the volume and the head is still where A left it: A's last
  // save lands as the fast-forward it would have been.
  const c2 = await submitCommit(commitArgs(v.id, c1.commitId, { mountId: a.mount, hostId: hostA, generation: 2 }));
  expect(c2.outcome).toBe('fast');
  expect(await headOf(v.id)).toBe(c2.commitId);

  // The head moved (the files API wrote it once A was gone): a late save on
  // the old base is kept, not merged over the newer files.
  const api = await submitCommit(commitArgs(v.id, c2.commitId, { authorKind: 'api_key' }));
  expect(api.outcome).toBe('fast');
  const late = await submitCommit(commitArgs(v.id, c2.commitId, { mountId: a.mount, hostId: hostA, generation: 2 }));
  expect(late.outcome).toBe('queued');
  expect(await headOf(v.id)).toBe(api.commitId);
  const job = await jobOf(late.mergeJobId!);
  expect([job.state, job.superseded_at !== null]).toEqual(['failed', true]);
  expect(job.error).toContain('its base is not the head');
  expect(job.error).toContain('; abandoned: ');
  const [side] = await pg`SELECT on_head, base_id FROM volume_commits WHERE id = ${late.commitId}`;
  expect([side!.on_head, side!.base_id]).toEqual([false, c2.commitId]);
  // The host that follows the job is told it was given up, so it drops it
  // (its data is that side commit now) instead of resubmitting.
  const head = await hostMountHead(hostA, a.mount, { afterJob: late.mergeJobId!, waitMs: '0' });
  expect([head.status, (head.body as any).jobState, (head.body as any).jobGivenUp]).toEqual([200, 'failed', true]);
  // A retry of the same commit answers what was recorded.
  const again = await submitCommit({ ...commitArgs(v.id, c2.commitId, { mountId: a.mount, hostId: hostA, generation: 2 }), commitId: late.commitId });
  expect([again.outcome, again.mergeJobId]).toEqual(['queued', late.mergeJobId]);

  // Another generation of the ended row, on the head: not the writer it was, kept.
  const stale = await submitCommit(commitArgs(v.id, api.commitId, { mountId: a.mount, hostId: hostA, generation: 1 }));
  expect(stale.outcome).toBe('queued');
  expect((await jobOf(stale.mergeJobId!)).error).toContain('is not the one that last held the mount');

  // A new exclusive writer holds the volume: the late save is kept (it used
  // to be refused as volume_in_use for good, and retried forever), and B's
  // head is untouched. Without an index too: it is never merged.
  const b = await workSandbox(v.id, api.commitId, hostB, { generation: 1 });
  const r = await hostSubmitCommit(hostA, { volumeId: v.id, mountId: a.mount, commitId: newCommitId(), baseCommitId: api.commitId, generation: 2,
    imageSha: sha('d'), indexSha: '', indexPending: true, sizeBytes: 1073741824 });
  expect([r.status, (r.body as any).outcome], JSON.stringify(r.body)).toEqual([200, 'queued']);
  expect((await jobOf((r.body as any).mergeJobId)).error).toContain('another sandbox now holds the volume');
  expect(await headOf(v.id)).toBe(api.commitId);
  const mine = await submitCommit(commitArgs(v.id, api.commitId, { mountId: b.mount, hostId: hostB, generation: 1 }));
  expect(mine.outcome).toBe('fast');

  // None of the kept saves is queued to merge, nor holds a later exclusive mount back.
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id} AND (state IN ('pending', 'running') OR superseded_at IS NULL)`;
  expect(n).toBe(0);
});

dbTest('a root disk\'s late save after its mount ended is kept, never merged over a newer head', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume({ syncMode: 'git' });
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'running' });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${v.id}, ${orgId}, ${sbx}, ${hostA}, '/', '', false, 3, ${v.head}, ${v.head}, 'mounted')`;
  const c1 = await submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 3 }));
  expect(c1.outcome).toBe('fast');
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sbx}`;
  await endMount(mount);
  // The volume is written once the sandbox is gone (an API write).
  const api = await submitCommit(commitArgs(v.id, c1.commitId, { authorKind: 'api_key' }));
  expect(api.outcome).toBe('fast');
  // Before: the late save was a side commit queued to merge onto the newer head.
  const late = await submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 3, sideKind: 'orphan' }));
  expect(late.outcome).toBe('queued');
  const job = await jobOf(late.mergeJobId!);
  expect([job.state, job.superseded_at !== null]).toEqual(['failed', true]);
  expect(await headOf(v.id)).toBe(api.commitId);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state IN ('pending', 'running')`;
  expect(n).toBe(0);
});

// The head standing where the old writer left it does not say that nobody took
// over: a mount made since may be writing without having saved yet (a drive
// mount would be handed the older files under a running program), or may have
// come and gone.
dbTest('a late save is kept once another writable mount was made after the single writer\'s, though the head has not moved', async () => {
  const { submitCommit } = await import('./commits');
  const end = async (m: { mount: string }) => { await endMount(m.mount); };
  const got: Record<string, string> = {}, want: Record<string, string> = {};
  for (const path of ['/work', '/']) {
    const cases: Array<[string, (vid: string, head: string) => Promise<{ mount: string } | void>, boolean]> = [
      ['an exclusive mount that left without a change', async (v, h) => end(await workSandbox(v, h, hostB)), false],
      ['a plain mount that left without a change', async (v, h) => end(await workSandbox(v, h, hostB, { exclusive: false })), false],
      ['a plain mount that is still there', async (v, h) => workSandbox(v, h, hostB, { exclusive: false }), false],
      ['a read-only mount', async (v, h) => {
        const m = await workSandbox(v, h, hostB, { exclusive: false });
        await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${m.mount}`;
      }, true],
      ['a mount of another volume', async () => { const o = await volume(); await workSandbox(o.id, o.head, hostB); }, true],
    ];
    for (const [who, arrives, lands] of cases) {
      const v = await volume();
      // A mount from before the single writer's says nothing about who came after it.
      await end(await workSandbox(v.id, v.head, hostB, { exclusive: false }));
      const old = await workSandbox(v.id, v.head, hostA, { exclusive: path !== '/' });
      await pg`UPDATE volume_mounts SET mount_path = ${path} WHERE id = ${old.mount}`;
      const saved = await submitCommit(commitArgs(v.id, v.head, { mountId: old.mount, hostId: hostA, generation: 1 }));
      await end(old);
      const after = await arrives(v.id, saved.commitId);

      const late = await submitCommit(commitArgs(v.id, saved.commitId, { mountId: old.mount, hostId: hostA, generation: 1 }));
      const head = await headOf(v.id);
      got[`${path}, then ${who}`] = head === late.commitId ? 'landed' : head === saved.commitId ? late.outcome : head;
      want[`${path}, then ${who}`] = lands ? 'landed' : 'queued';
      if (late.outcome !== 'queued') continue;
      // Kept: recorded with its base, given up to the host, never merged, and in nobody's way.
      const job = await jobOf(late.mergeJobId!);
      expect([job.state, job.superseded_at !== null], who).toEqual(['failed', true]);
      expect(job.error).toContain('another sandbox has mounted the volume since');
      const [side] = await pg`SELECT on_head, base_id FROM volume_commits WHERE id = ${late.commitId}`;
      expect([side!.on_head, side!.base_id]).toEqual([false, saved.commitId]);
      if (!after) continue;
      const mine = await submitCommit(commitArgs(v.id, saved.commitId, { mountId: after.mount, hostId: hostB, generation: 1 }));
      expect(mine.outcome).toBe('fast');
    }
  }
  expect(got).toEqual(want);
});

dbTest('a plain mount\'s save after its row ended still merges, as before', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume({ syncMode: 'git' });
  const p = await workSandbox(v.id, v.head, hostA, { exclusive: false });
  await endMount(p.mount);
  const api = await submitCommit(commitArgs(v.id, v.head, { authorKind: 'api_key' }));
  const late = await submitCommit(commitArgs(v.id, v.head, { mountId: p.mount, hostId: hostA, generation: 1 }));
  expect(late.outcome).toBe('queued');
  const job = await jobOf(late.mergeJobId!);
  expect(job.superseded_at).toBeNull();
  expect(String(job.error ?? '')).not.toContain('abandoned');
});

dbTest('the host an exclusive mount\'s sandbox left gets no authority over it, and a stale generation is fenced at the intent', async () => {
  const { hostSubmitCommit, hostBeginIntent } = await import('./hostApi');
  const v = await volume();
  const { sbx, mount } = await workSandbox(v.id, v.head, hostB, { state: 'pending', generation: 2, sbxState: 'provisioning' });
  await pg`UPDATE sandboxes SET prev_host_id = ${hostA} WHERE id = ${sbx}`;
  const body = { volumeId: v.id, mountId: mount, commitId: newCommitId(), baseCommitId: v.head, imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1073741824, generation: 1 };
  for (const r of [await hostSubmitCommit(hostA, body), await hostBeginIntent(hostA, body)]) {
    expect([r.status, r.body.code]).toEqual([409, 'mount_fenced']);
  }
  const stale = await hostBeginIntent(hostB, body);
  expect([stale.status, stale.body.code]).toEqual([409, 'mount_fenced']);
  expect((await hostBeginIntent(hostB, { ...body, generation: 2 })).status).toBe(200);

  // A plain mount keeps today's rule: its departing host may still commit.
  const p = await volume();
  const plain = await workSandbox(p.id, p.head, hostB, { state: 'pending', generation: 2, sbxState: 'provisioning', exclusive: false });
  await pg`UPDATE sandboxes SET prev_host_id = ${hostA} WHERE id = ${plain.sbx}`;
  const r = await hostBeginIntent(hostA, { ...body, volumeId: p.id, mountId: plain.mount, baseCommitId: p.head });
  expect(r.status).toBe(200);
});

// ── the boot ──────────────────────────────────────────────────────────────

dbTest('a start re-points an exclusive mount at head, next generation, only once its last session is saved', async () => {
  const { repointExclusiveMounts } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const repoint = (sbx: string, host: string) => code(db.transaction(async (tx: any) => repointExclusiveMounts(tx, sbx, host)));

  for (const [state, error, want] of [
    ['unflushed', 'tree_too_large: walk budget', 'exclusive_volume_unsaved'],
    ['mounted', 'tree_too_large: walk budget', 'exclusive_volume_unsaved'],
    ['unflushed', null, 'exclusive_volume_flushing'],
    ['mounted', null, 'exclusive_volume_busy'],
    ['unmounting', null, 'exclusive_volume_busy'],
    ['pending', null, 'exclusive_volume_busy'],
  ] as const) {
    const v = await volume();
    const { sbx, mount } = await workSandbox(v.id, v.head, hostA, { state, error, sbxState: 'stopped', generation: 3, dirty: 5e9 });
    expect(await repoint(sbx, hostB), `${state} ${error}`).toBe(want);
    const [m] = await pg`SELECT generation, host_id, state FROM volume_mounts WHERE id = ${mount}`;
    expect([m!.generation, m!.host_id, m!.state]).toEqual([3, hostA, state]);
  }

  // Closed and saved: re-pointed at head on the new host, next generation.
  const v = await volume();
  const later = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, parent_id)
           VALUES (${later}, ${v.id}, ${orgId}, 2, true, 'fast', 'sandbox', ${sha('5')}, ${sha('6')}, 1073741824, true, ${v.head})`;
  await pg`UPDATE volumes SET head_commit_id = ${later}, commit_seq = 2 WHERE id = ${v.id}`;
  const { sbx, mount } = await workSandbox(v.id, v.head, hostA, { state: 'parked', sbxState: 'stopped', generation: 3 });
  expect(await repoint(sbx, hostB)).toBe('ok');
  const [m] = await pg`SELECT generation, host_id, state, base_commit_id, mounted_commit_id FROM volume_mounts WHERE id = ${mount}`;
  expect(m).toMatchObject({ generation: 4, host_id: hostB, state: 'pending', base_commit_id: later, mounted_commit_id: later });

  // The boot payload: exclusive, a root disk's cadence, git semantics on a drive-mode volume, never parked.
  const { volMountsForCommand } = await import('./mounts');
  const out = await db.transaction(async (tx: any) => volMountsForCommand(tx, sbx, hostB, 'sandbox.create', true));
  const vm = out.volMounts!.find((x: any) => x.mountId === mount) as any;
  expect(vm).toMatchObject({ exclusive: true, generation: 4, commit: { commitId: later } });
  expect(vm.drive).toBeUndefined();
  expect(vm.view).toBeUndefined();
  expect(vm.policy.driveLog).toBeUndefined();
  expect(vm.policy.backgroundMs).toBeGreaterThanOrEqual(10_000);
  expect(vm.policy.minIntervalMs).toBeGreaterThanOrEqual(5_000);
});

dbTest('a boot never opens without an exclusive mount whose writes are on another host', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const v = await volume();
  const { sbx } = await workSandbox(v.id, v.head, hostA, { state: 'unflushed', sbxState: 'stopped' });
  expect(await code(db.transaction(async (tx: any) => volMountsForCommand(tx, sbx, hostB, 'sandbox.start', true)))).toBe('exclusive_volume_flushing');
  // A plain mount in the same state is left out of the boot, as before.
  const p = await volume();
  const plain = await workSandbox(p.id, p.head, hostA, { state: 'unflushed', sbxState: 'stopped', exclusive: false });
  const out = await db.transaction(async (tx: any) => volMountsForCommand(tx, plain.sbx, hostB, 'sandbox.start', true));
  expect(out.volMounts).toEqual([]);
});

dbTest('a stopped sandbox\'s exclusive mount that reads busy long after the stop is settled with its host', async () => {
  const { settleStrandedExclusiveMounts } = await import('./rootVolume');
  const v = await volume();
  const { sbx, mount } = await workSandbox(v.id, v.head, hostA, { state: 'mounted', sbxState: 'stopped' });
  await pg`UPDATE volume_mounts SET updated_at = now() - interval '10 minutes' WHERE id = ${mount}`;
  // The host still holds it with writes: kept, and now reads unflushed.
  expect(await settleStrandedExclusiveMounts(sbx, { ask: async () => ({ known: true, closed: true, clean: false, dirtyBytes: 42 }) })).toBe('held');
  let [m] = await pg`SELECT state FROM volume_mounts WHERE id = ${mount}`;
  expect(m!.state).toBe('unflushed');
  // The host holds nothing of it: released (parked) so the start can go on.
  await pg`UPDATE volume_mounts SET state = 'mounted', updated_at = now() - interval '10 minutes' WHERE id = ${mount}`;
  expect(await settleStrandedExclusiveMounts(sbx, { ask: async () => ({ known: false, onDisk: [] }) })).toBe('released');
  [m] = await pg`SELECT state FROM volume_mounts WHERE id = ${mount}`;
  expect(m!.state).toBe('parked');
  // Pointed at its next opening by a start: that start's command may yet open it. With none open it was taken back, and lost nothing.
  await pg`UPDATE volume_mounts SET state = 'pending', error = NULL, updated_at = now() - interval '10 minutes' WHERE id = ${mount}`;
  const [cmd] = await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status) VALUES (gen_random_uuid()::text, ${hostA}, ${sbx}, 'sandbox.start', '{}', 'pending') RETURNING id`;
  for (const [status, want, state] of [['pending', 'skipped', 'pending'], ['in_progress', 'skipped', 'pending'], ['failed', 'released', 'parked']] as const) {
    await pg`UPDATE host_commands SET status = ${status} WHERE id = ${cmd!.id}`;
    expect(await settleStrandedExclusiveMounts(sbx, { ask: async () => ({ known: false, onDisk: [] }) }), status).toBe(want);
    [m] = await pg`SELECT state, error FROM volume_mounts WHERE id = ${mount}`;
    expect([m!.state, m!.error], status).toEqual([state, null]);
  }
  // A backup of its files, still open, opens nothing.
  await pg`UPDATE volume_mounts SET state = 'pending', updated_at = now() - interval '10 minutes' WHERE id = ${mount}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status) VALUES (gen_random_uuid()::text, ${hostA}, ${sbx}, 'sandbox.backup', '{}', 'in_progress')`;
  expect(await settleStrandedExclusiveMounts(sbx, { ask: async () => ({ known: false, onDisk: [] }) })).toBe('released');
});

/** A starting sandbox whose exclusive mount a start pointed at `host`, generation 2; `boot`: what became of that start's command. */
async function pointedAt(host: string, restart: Record<string, unknown>, boot?: { picked?: boolean; attempts?: number; generation?: number }) {
  const v = await volume();
  const w = await workSandbox(v.id, v.head, host, { state: 'pending', sbxState: 'starting', generation: 2 });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ restart: { phase: 'starting', ...restart } } as any)} WHERE id = ${w.sbx}`;
  if (boot) {
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, attempts)
             VALUES (gen_random_uuid()::text, ${host}, ${w.sbx}, 'sandbox.create', ${pg.json({ volMounts: [{ mountId: newMountId(), generation: 7 }, { mountId: w.mount, generation: boot.generation ?? 2 }] })},
               'failed', ${boot.picked ? new Date() : null}, ${boot.attempts ?? 0})`;
  }
  const now = async () => (await pg`SELECT m.state, m.error, s.metadata->'restart'->'losses' AS losses FROM volume_mounts m JOIN sandboxes s ON s.id = m.sandbox_id WHERE m.id = ${w.mount}`)[0]!;
  return { ...w, now };
}

dbTest('a pending exclusive mount is released as lost when a host was handed its boot, and without a word when none was', async () => {
  const { settleStrandedExclusiveMounts } = await import('./rootVolume');
  const lost = await makeHost(pg, { state: 'lost', lastHeartbeat: new Date(Date.now() - 11 * 60_000) });
  try {
    for (const [name, boot, told] of [
      ['its boot was never queued', undefined, false],
      ['its boot was never handed out', {}, false],
      ['an earlier generation was', { picked: true, generation: 1 }, false],
      ['its boot was handed out', { picked: true }, true],
      ['its boot was handed out and queued again', { attempts: 1 }, true],
      ['its boot is so old that its command is deleted', undefined, true],
    ] as const) {
      const m = await pointedAt(lost, {}, boot);
      if (name.includes('so old')) await pg`UPDATE volume_mounts SET updated_at = now() - interval '8 days' WHERE id = ${m.mount}`;
      expect(await settleStrandedExclusiveMounts(m.sbx, { ask: async () => null }), name).toBe('released');
      const r = await m.now();
      expect([r.state, !!r.error?.startsWith('lost:'), r.losses?.length ?? 0], name).toEqual(['parked', told, told ? 1 : 0]);
    }
  } finally {
    await pg`DELETE FROM volume_mounts WHERE host_id = ${lost}`;
    await pg`UPDATE sandboxes SET host_id = NULL WHERE host_id = ${lost}`;
    await pg`DELETE FROM hosts WHERE id = ${lost}`;
  }
});

dbTest('a fenced restart never takes a pending mount from a host that says it holds it, nor from one it was not fenced off that says nothing', async () => {
  const { settleStrandedExclusiveMounts } = await import('./rootVolume');
  type Said = { known: boolean; closed?: boolean; clean?: boolean; onDisk?: string[] } | null;
  const open: Said = { known: true, closed: false, clean: false }, gone: Said = { known: false, onDisk: [] };
  for (const [name, from, said, want] of [
    ['the new host has it open', hostA, open, 'held'],
    ['the new host has it on disk', hostA, { known: false, onDisk: ['2'] }, 'held'],
    ['the new host says nothing', hostA, null, 'unknown'],
    ['the new host holds nothing', hostA, gone, 'released'],
    ['the new host closed it clean', hostA, { known: true, closed: true, clean: true, onDisk: ['2'] }, 'released'],
    ['the fenced host has it open', hostB, open, 'held'],
    ['the fenced host says nothing', hostB, null, 'released'],
  ] as Array<[string, string, Said, string]>) {
    const m = await pointedAt(hostB, { fenced: true, host_from: from }, { picked: true });
    expect(await settleStrandedExclusiveMounts(m.sbx, { ask: async () => said }), name).toBe(want as any);
    expect((await m.now()).state, name).toBe(want === 'released' ? 'parked' : 'pending');
  }
});

/** A root disk for `sbx`, so that it boots from a volume. */
async function rootDiskOf(sbx: string, host: string) {
  const r = await volume({ syncMode: 'git' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${r.id}, ${orgId}, ${sbx}, ${host}, '/', '', false, 1, ${r.head}, ${r.head}, 'parked')`;
  return r;
}

dbTest('a restore waits for a root-volume box\'s exclusive mount to stop, and never runs under a template sandbox\'s', async () => {
  const { assertRootRestorable } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const restorable = (vid: string) => code(db.transaction(async (tx: any) => assertRootRestorable(tx, vid)));
  const v = await volume();
  const { sbx, mount } = await workSandbox(v.id, v.head, hostA, { state: 'mounted' });
  await rootDiskOf(sbx, hostA);
  expect(await restorable(v.id)).toBe('volume_in_use');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${mount}`;
  expect(await restorable(v.id)).toBe('ok');
  // A sandbox that boots from its template resumes a memory image of the
  // head its stop saved: stopped is not enough.
  const t = await volume();
  const tpl = await workSandbox(t.id, t.head, hostA, { state: 'parked', sbxState: 'stopped' });
  expect(await restorable(t.id)).toBe('volume_in_use');
  await endMount(tpl.mount);
  expect(await restorable(t.id)).toBe('ok');
});

// ── a template sandbox's exclusive mount: its boots ───────────────────────

/** Move a volume's head to a new commit (as a fast-ack rewind would, under a live mount). */
async function moveHead(vid: string): Promise<string> {
  const c = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, parent_id)
           VALUES (${c}, ${vid}, ${orgId}, 2, true, 'restore', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true, (SELECT head_commit_id FROM volumes WHERE id = ${vid}))`;
  await pg`UPDATE volumes SET head_commit_id = ${c}, commit_seq = 2 WHERE id = ${vid}`;
  return c;
}

dbTest('a template sandbox\'s exclusive mount boots only when its last session let go, and never under a foreign memory image', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const boot = (sbx: string, host: string, op: string) => db.transaction(async (tx: any) => volMountsForCommand(tx, sbx, host, op, true));

  // Held by the last session, or its writes not saved yet: refused, nothing re-pointed.
  for (const [state, error, host, want] of [
    ['mounted', null, hostA, 'exclusive_volume_busy'],
    ['unmounting', null, hostA, 'exclusive_volume_busy'],
    ['pending', null, hostB, 'exclusive_volume_busy'],
    ['unflushed', null, hostB, 'exclusive_volume_flushing'],
    ['unflushed', 'tree_too_large: walk budget', hostA, 'exclusive_volume_unsaved'],
  ] as const) {
    const v = await volume({ syncMode: 'git' });
    const { sbx, mount } = await workSandbox(v.id, v.head, hostA, { state, error, sbxState: 'stopped', generation: 3 });
    const err = await boot(sbx, host, 'sandbox.start').then(() => null, (e: any) => e);
    expect(err?.code, `${state} ${error}`).toBe(want);
    expect(err?.extra?.retry_after, `${state}`).toBe(want === 'exclusive_volume_unsaved' ? 60 : 5);
    const [m] = await pg`SELECT generation, host_id, state FROM volume_mounts WHERE id = ${mount}`;
    expect([m!.generation, m!.host_id, m!.state]).toEqual([3, hostA, state]);
  }

  // A memory image from another time: a snapshot or backup restore, a clone.
  for (const op of ['sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.clone']) {
    const v = await volume({ syncMode: 'git' });
    const { sbx } = await workSandbox(v.id, v.head, hostA, { state: 'parked', sbxState: 'stopped' });
    expect(await code(boot(sbx, hostA, op)), op).toBe('exclusive_volume');
  }

  // A resume whose volume moved past its stop's last save: refused for good.
  const moved = await volume({ syncMode: 'git' });
  const m1 = await workSandbox(moved.id, moved.head, hostA, { state: 'parked', sbxState: 'stopped', generation: 3 });
  await moveHead(moved.id);
  expect(await code(boot(m1.sbx, hostA, 'sandbox.start'))).toBe('exclusive_volume_moved');
  // A cold boot (resize) opens the next generation at head: no image to match.
  const cold = await boot(m1.sbx, hostA, 'sandbox.resize_boot');
  expect((cold.volMounts as any[]).map((x) => [x.mountId, x.generation])).toEqual([[m1.mount, 4]]);

  // Unflushed on the host it resumes on: that generation reopens, overlays and all.
  const same = await volume({ syncMode: 'git' });
  const s1 = await workSandbox(same.id, same.head, hostA, { state: 'unflushed', sbxState: 'stopped', generation: 3 });
  const re = await boot(s1.sbx, hostA, 'sandbox.start');
  expect((re.volMounts as any[]).map((x) => [x.mountId, x.generation, x.exclusive])).toEqual([[s1.mount, 3, true]]);

  // A fresh create's own row opens as written.
  const fresh = await volume({ syncMode: 'git' });
  const f1 = await workSandbox(fresh.id, fresh.head, hostA, { state: 'pending', sbxState: 'provisioning' });
  const made = await boot(f1.sbx, hostA, 'sandbox.create');
  expect((made.volMounts as any[]).map((x) => [x.mountId, x.generation])).toEqual([[f1.mount, 1]]);
});

dbTest('a memory resume of a template sandbox reopens its stop\'s generation, and that generation saves as the writer', async () => {
  const { volMountsForCommand, reportMount } = await import('./mounts');
  const { submitCommit } = await import('./commits');
  const { db } = await import('../db/client');
  const v = await volume({ syncMode: 'git' });
  const a = await workSandbox(v.id, v.head, hostA, { state: 'mounted', generation: 3 });
  // The session saves, then stops: its final save is the head, the row parks.
  const last = await submitCommit(commitArgs(v.id, v.head, { mountId: a.mount, hostId: hostA, generation: 3 }));
  expect(last.outcome).toBe('fast');
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${a.mount}`;
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${a.sbx}`;
  // The start re-points the row (generation 4 at head)...
  const out = await db.transaction(async (tx: any) => volMountsForCommand(tx, a.sbx, hostA, 'sandbox.start', true));
  expect((out.volMounts as any[])[0]).toMatchObject({ mountId: a.mount, generation: 4, commit: { commitId: last.commitId } });
  // ...and the host resumes the memory image's generation 3, at that save, and says so.
  await reportMount(hostA, a.mount, { state: 'mounted', generation: 3, mountedCommitId: last.commitId, baseCommitId: last.commitId });
  const [m] = await pg`SELECT generation, state, base_commit_id FROM volume_mounts WHERE id = ${a.mount}`;
  expect([m!.generation, m!.state, m!.base_commit_id]).toEqual([3, 'mounted', last.commitId]);
  // Its saves land as the writer's; generation 4 (never opened) is fenced.
  const next = await submitCommit(commitArgs(v.id, last.commitId, { mountId: a.mount, hostId: hostA, generation: 3 }));
  expect(next.outcome).toBe('fast');
  expect(await code(submitCommit(commitArgs(v.id, next.commitId, { mountId: a.mount, hostId: hostA, generation: 4 })))).toBe('mount_fenced');
  expect(await sideCommits(v.id)).toBe(0);
});

dbTest('a start of a template sandbox waits for its last session, settles a lost close once, and refuses with retry_after', async () => {
  const { awaitExclusiveResume } = await import('./rootVolume');
  // Parked at the head: nothing to wait for.
  const ok = await volume({ syncMode: 'git' });
  const o1 = await workSandbox(ok.id, ok.head, hostA, { state: 'parked', sbxState: 'starting' });
  expect(await code(awaitExclusiveResume(o1.sbx, hostA))).toBe('ok');
  // Still held: the start waits (here 300 ms), then is refused, retry_after 5.
  const held = await volume({ syncMode: 'git' });
  const h1 = await workSandbox(held.id, held.head, hostA, { state: 'mounted', sbxState: 'starting' });
  const t0 = Date.now();
  const err = await awaitExclusiveResume(h1.sbx, hostA, { waitMs: 300, pollMs: 50 }).then(() => null, (e: any) => e);
  expect([err?.code, err?.extra?.retry_after]).toEqual(['exclusive_volume_busy', 5]);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  // The close of the last session was lost (its host holds nothing of it): released once, and the start goes on.
  await pg`UPDATE volume_mounts SET updated_at = now() - interval '10 minutes' WHERE id = ${h1.mount}`;
  expect(await code(awaitExclusiveResume(h1.sbx, hostA, { waitMs: 300, pollMs: 50, settle: { ask: async () => ({ known: false, onDisk: [] }) } }))).toBe('ok');
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${h1.mount}`)[0]!.state).toBe('parked');
  // A volume that moved is refused at once (no wait).
  const mv = await volume({ syncMode: 'git' });
  const v1 = await workSandbox(mv.id, mv.head, hostA, { state: 'parked', sbxState: 'starting' });
  await moveHead(mv.id);
  const t1 = Date.now();
  expect(await code(awaitExclusiveResume(v1.sbx, hostA, { waitMs: 5_000 }))).toBe('exclusive_volume_moved');
  expect(Date.now() - t1).toBeLessThan(2_000);
});

// ── a new sandbox on the volume while the old one holds it ────────────────

dbTest('a create next to a held exclusive mount: refused while its sandbox lives, retryable once it is deleted, mounted once its row ends', async () => {
  const { prepareMounts } = await import('./mounts');
  const opts = { subimageWaitMs: 1000, mayCreateSubdirs: false };
  const spec = (vid: string) => [{ mountPath: '/workspace', volume: vid, readOnly: false, subdir: '', exclusive: true }];
  const refusal = (vid: string) => prepareMounts(orgId, spec(vid), opts).then(() => null, (e: any) => e);

  // A running (or stopped) holder: no retry_after, delete it to release.
  const v = await volume({ syncMode: 'git' });
  const a = await workSandbox(v.id, v.head, hostA, { state: 'parked', sbxState: 'stopped' });
  let e = await refusal(v.id);
  expect([e?.code, e?.extra?.holder_deleted, e?.extra?.retry_after, e?.extra?.sandbox_id]).toEqual(['volume_in_use', false, undefined, a.sbx]);

  // Deleted, its host not yet done with the close: retryable.
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${a.sbx}`;
  e = await refusal(v.id);
  expect([e?.code, e?.extra?.holder_deleted, e?.extra?.retry_after]).toEqual(['volume_in_use', true, 10]);

  // The row ends (the delete's completion, or the reaper): the create mounts it.
  await endMount(a.mount);
  expect(await code(prepareMounts(orgId, spec(v.id), opts))).toBe('ok');
});

dbTest('a holder deleted with its final save in flight keeps the volume until that save lands; the next sandbox opens on it', async () => {
  const { prepareMounts, markUnflushedOnDelete, onSandboxState, reportMount } = await import('./mounts');
  const { submitCommit } = await import('./commits');
  const opts = { subimageWaitMs: 1000, mayCreateSubdirs: false };
  const v = await volume({ syncMode: 'git' });
  const a = await workSandbox(v.id, v.head, hostA, { state: 'mounted', generation: 2 });
  // The delete's completion names the mount it left unflushed; its rows end, but not that one.
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${a.sbx}`;
  await markUnflushedOnDelete(hostA, a.sbx, [{ mountId: a.mount, generation: 2, dirtyBytes: 4096, error: 'final commit failed' }]);
  await onSandboxState(a.sbx, 'deleted');
  expect((await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${a.mount}`)[0]).toMatchObject({ state: 'unflushed', unmounted_at: null });
  // A create meanwhile: not two writers. While hostA beats, the departing
  // writer is waited for (15 s) and the create then answers volume_flushing
  // (the departing-writer tests cover that); with hostA quiet past the saving
  // window it is refused at once, retryable.
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '10 minutes' WHERE id = ${hostA}`;
  let e: any;
  try {
    e = await prepareMounts(orgId, [{ mountPath: '/workspace', volume: v.id, readOnly: false, subdir: '', exclusive: true }], opts).then(() => null, (x: any) => x);
  } finally {
    await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostA}`;
  }
  expect([e?.code, e?.extra?.holder_deleted, e?.extra?.retry_after]).toEqual(['volume_in_use', true, 10]);
  // The save lands as the writer's (its row is still live), then the close ends the row.
  const final = await submitCommit(commitArgs(v.id, v.head, { mountId: a.mount, hostId: hostA, generation: 2 }));
  expect(final.outcome).toBe('fast');
  await reportMount(hostA, a.mount, { state: 'unmounted', generation: 2, dirtyBytes: 0 });
  expect((await pg`SELECT unmounted_at FROM volume_mounts WHERE id = ${a.mount}`)[0]!.unmounted_at).not.toBeNull();
  const [b] = await prepareMounts(orgId, [{ mountPath: '/workspace', volume: v.id, readOnly: false, subdir: '', exclusive: true }], opts);
  expect(b!.baseCommitId).toBe(final.commitId);
});

dbTest('a holder whose host was lost is released with that host, and its late save then cannot move the head', async () => {
  const { reapDeletedSandboxMounts } = await import('./gc');
  const { endSoleMountsOnLostHosts, markHostMountsLost } = await import('./mounts');
  const { submitCommit } = await import('./commits');
  const lost = await makeHost(pg, { state: 'lost' });
  try {
    const v = await volume({ syncMode: 'git' });
    const a = await workSandbox(v.id, v.head, lost, { state: 'mounted', generation: 2 });
    await markHostMountsLost(lost);
    expect((await pg`SELECT state FROM volume_mounts WHERE id = ${a.mount}`)[0]!.state).toBe('lost');
    // Deleted long ago, but that does not release it.
    await pg`UPDATE sandboxes SET deleted_at = now() - interval '20 minutes', state = 'deleted' WHERE id = ${a.sbx}`;
    await reapDeletedSandboxMounts();
    expect((await pg`SELECT unmounted_at FROM volume_mounts WHERE id = ${a.mount}`)[0]!.unmounted_at).toBeNull();
    await pg`UPDATE hosts SET last_heartbeat = now() - interval '11 minutes' WHERE id = ${lost}`;
    await endSoleMountsOnLostHosts(10 * 60_000, sql`h.id = ${lost}`);
    expect((await pg`SELECT unmounted_at FROM volume_mounts WHERE id = ${a.mount}`)[0]!.unmounted_at).not.toBeNull();
    // B takes the volume and saves.
    const b = await workSandbox(v.id, v.head, hostB, { generation: 1 });
    const bSave = await submitCommit(commitArgs(v.id, v.head, { mountId: b.mount, hostId: hostB, generation: 1 }));
    expect(bSave.outcome).toBe('fast');
    // A's host comes back and sends what it held: kept aside, never merged, B's head stands.
    const late = await submitCommit(commitArgs(v.id, v.head, { mountId: a.mount, hostId: lost, generation: 2 }));
    expect(late.outcome).toBe('queued');
    expect(await headOf(v.id)).toBe(bSave.commitId);
    expect((await jobOf(late.mergeJobId!)).superseded_at).not.toBeNull();
  } finally {
    await pg`DELETE FROM volume_mounts WHERE host_id = ${lost}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE host_id = ${lost})`;
    await pg`DELETE FROM sandboxes WHERE host_id = ${lost}`;
    await pg`DELETE FROM hosts WHERE id = ${lost}`;
  }
});

dbTest('a drive sync never targets an exclusive mount', async () => {
  const { scheduleDriveSync } = await import('./driveSync');
  const v = await volume({ syncMode: 'drive' });
  const { mount } = await workSandbox(v.id, v.head, hostA, { state: 'mounted', sbxState: 'running' });
  await pg`UPDATE hosts SET vol_v = 11 WHERE id = ${hostA}`;
  // Head moved past what the mount shows (a restore while it ran would do that).
  const later = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, parent_id)
           VALUES (${later}, ${v.id}, ${orgId}, 2, true, 'restore', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true, ${v.head})`;
  await pg`UPDATE volumes SET head_commit_id = ${later}, commit_seq = 2 WHERE id = ${v.id}`;
  try {
    await scheduleDriveSync(v.id);
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.sync' AND payload->>'mountId' = ${mount}`;
    expect(n).toBe(0);
  } finally {
    await pg`UPDATE hosts SET vol_v = 1 WHERE id = ${hostA}`;
  }
});

// ── ptxp-v2 P1 component A/D hooks: an exclusive mount is a single writer ──

dbTest('an exclusive mount commits without its index as a fast-forward, like a root disk; a plain mount may not', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const { singleWriterMount } = await import('./mounts');
  expect(singleWriterMount({ mountPath: '/work', readOnly: false, subPath: '', exclusive: true }, 'drive')).toBe(true);
  expect(singleWriterMount({ mountPath: '/work', readOnly: false, subPath: '', exclusive: false }, 'git')).toBe(false);
  await pg`UPDATE hosts SET vol_v = 12 WHERE id = ${hostA}`;
  try {
    const send = (vid: string, mount: string, base: string) => hostSubmitCommit(hostA, {
      volumeId: vid, mountId: mount, commitId: newCommitId(), baseCommitId: base, generation: 1,
      imageSha: sha('e'), indexSha: '', indexPending: true, sizeBytes: 1073741824, logicalBytes: 5, fileCount: 2,
    });
    const v = await volume();
    const { mount } = await workSandbox(v.id, v.head, hostA);
    const r = await send(v.id, mount, v.head);
    expect([r.status, (r.body as any).outcome], JSON.stringify(r.body)).toEqual([200, 'fast']);
    const [c] = await pg`SELECT index_sha, on_head FROM volume_commits WHERE volume_id = ${v.id} AND id <> ${v.head}`;
    expect([c!.index_sha, c!.on_head]).toEqual([null, true]);

    const p = await volume();
    const plain = await workSandbox(p.id, p.head, hostA, { exclusive: false });
    const refused = await send(p.id, plain.mount, p.head);
    expect([refused.status, (refused.body as any).code]).toEqual([409, 'index_required']);
  } finally {
    await pg`UPDATE hosts SET vol_v = 1 WHERE id = ${hostA}`;
  }
});

// ── review fixes ──────────────────────────────────────────────────────────

/** A side commit and its merge job in `state`; superseded when asked. */
async function mergeJob(vid: string, state: string, o: { superseded?: boolean; commandId?: string } = {}) {
  const side = newCommitId();
  const job = 'vj_' + side.slice(3);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${vid}, ${orgId}, null, false, 'side', (SELECT head_commit_id FROM volumes WHERE id = ${vid}), 'system', ${sha('3')}, ${sha('4')}, 1073741824, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, superseded_at, command_id)
           VALUES (${job}, ${vid}, ${side}, '', ${state}, ${o.superseded ? new Date() : null}, ${o.commandId ?? null})`;
  return job;
}

dbTest('a mount without delete_with_sandbox takes the volume out of a deleted owner\'s hands; the reaper keeps it', async () => {
  const { assertSingleWriter, assertAttachBeside, reapRootVolumes } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const own = async (v: { id: string; name: string; head: string }) => {
    const a = await workSandbox(v.id, v.head, hostA, { sbxState: 'stopped', state: 'parked' });
    await db.transaction(async (tx: any) => assertSingleWriter(tx, [
      { vol: { id: v.id, name: v.name } as any, mountPath: '/work', readOnly: false, subPath: '', commit: {} as any, baseCommitId: v.head, exclusive: true, deleteWithSandbox: true },
    ], a.sbx));
    // A is deleted; its mount ends. The reaper has not run yet: the mount is
    // ended here, not through onSandboxState, which reaps the volume at once
    // in the background and would delete it before this test hands it on.
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${a.sbx}`;
    await pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE sandbox_id = ${a.sbx} AND unmounted_at IS NULL`;
    return a;
  };
  const deleted = async (id: string) => (await pg`SELECT deleted_at FROM volumes WHERE id = ${id}`)[0]!.deleted_at !== null;

  // A create in B mounts it plainly: ownership released under the lock.
  const v = await volume();
  await own(v);
  const b = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'stopped' });
  sandboxesMade.push(b);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${v.id}, ${orgId}, ${b}, ${hostA}, '/data', 1, ${v.head}, ${v.head}, 'parked')`;
  await db.transaction(async (tx: any) => assertSingleWriter(tx, [
    { vol: { id: v.id, name: v.name, deleteWithSandbox: true } as any, mountPath: '/data', readOnly: false, subPath: '', commit: {} as any, baseCommitId: v.head },
  ], b));
  const [o] = await pg`SELECT attached_to, delete_with_sandbox FROM volumes WHERE id = ${v.id}`;
  expect([o!.attached_to, o!.delete_with_sandbox]).toEqual([null, false]);
  // B's mount ends too; still never reaped.
  await pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE volume_id = ${v.id}`;
  await reapRootVolumes();
  expect(await deleted(v.id)).toBe(false);

  // A hot attach releases it the same way.
  const w = await volume();
  await own(w);
  await db.transaction(async (tx: any) => assertAttachBeside(tx, { id: w.id, name: w.name, deleteWithSandbox: true }));
  expect((await pg`SELECT delete_with_sandbox FROM volumes WHERE id = ${w.id}`)[0]!.delete_with_sandbox).toBe(false);

  // A mount that slipped past the release (still marked owned): the reaper re-checks under the lock and keeps it.
  const x = await volume();
  await own(x);
  const c = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'stopped' });
  sandboxesMade.push(c);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, unmounted_at, created_at)
           VALUES (${newMountId()}, ${x.id}, ${orgId}, ${c}, ${hostA}, '/data', 1, ${x.head}, ${x.head}, 'unmounted', now(), now() + interval '1 second')`;
  await reapRootVolumes();
  expect(await deleted(x.id)).toBe(false);

  // Nobody else ever mounted it: reaped with its owner.
  const y = await volume();
  await own(y);
  await reapRootVolumes();
  expect(await deleted(y.id)).toBe(true);
});

dbTest('an exclusive mount waits for parked merges, not for superseded ones', async () => {
  const { prepareMounts } = await import('./mounts');
  const opts = { subimageWaitMs: 1000, mayCreateSubdirs: false };
  const excl = (v: { id: string }) => code(prepareMounts(orgId, [{ mountPath: '/work', volume: v.id, readOnly: false, subdir: '', exclusive: true }], opts));
  const parked = await volume();
  await mergeJob(parked.id, 'failed');
  expect(await excl(parked)).toBe('volume_busy');
  const superseded = await volume();
  await mergeJob(superseded.id, 'failed', { superseded: true });
  expect(await excl(superseded)).toBe('ok');
});

dbTest('a merge never lands under an exclusive mount: no retry, dispatch parks it, a completion does not move the head', async () => {
  const { retryFailedMergeJob, dispatchMerge, completeMerge } = await import('./commits');
  const v = await volume();
  await workSandbox(v.id, v.head, hostA);
  const failed = await mergeJob(v.id, 'failed');
  expect(await retryFailedMergeJob(failed)).toBe('exclusive');
  expect((await pg`SELECT state FROM volume_merge_jobs WHERE id = ${failed}`)[0]!.state).toBe('failed');

  // A pending job (a race past the create): dispatch parks it instead of sending it.
  const pending = await mergeJob(v.id, 'pending');
  expect(await dispatchMerge(v.id)).toBeNull();
  const [p] = await pg`SELECT state, error FROM volume_merge_jobs WHERE id = ${pending}`;
  expect(p!.state).toBe('failed');
  expect(p!.error).toContain('exclusively');

  // A merge already running when the mount came: its completion is parked, head stays.
  const cmd = 'hc_' + newCommitId().slice(3);
  const running = await mergeJob(v.id, 'running', { commandId: cmd });
  const res = await completeMerge(hostA, {
    commandId: cmd, headCommitId: v.head, commitId: newCommitId(), imageSha: sha('8'), indexSha: sha('9'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, jobs: [{ jobId: running, overwritten: [], skipped: [] }], stats: {}, unchanged: false,
  } as any);
  expect(res.headCommitId).toBe(v.head);
  expect((await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`)[0]!.head_commit_id).toBe(v.head);
  expect((await pg`SELECT state FROM volume_merge_jobs WHERE id = ${running}`)[0]!.state).toBe('failed');

  // Without an exclusive mount the admin retry works as before.
  const plainV = await volume();
  const plainJob = await mergeJob(plainV.id, 'failed');
  expect(await retryFailedMergeJob(plainJob)).toBe('ok');
});

dbTest('an attach of a volume some sandbox boots from is refused under the lock; a read-only one pinned to a version is allowed', async () => {
  const { assertAttachBeside } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const v = await volume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'running' });
  sandboxesMade.push(sbx);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${v.id}, ${orgId}, ${sbx}, ${hostA}, '/', 1, ${v.head}, ${v.head}, 'mounted')`;
  const attached = (opts?: { pinned: boolean }) => code(db.transaction(async (tx: any) => assertAttachBeside(tx, { id: v.id, name: v.name, deleteWithSandbox: false }, opts)));
  expect([await attached(), await attached({ pinned: true })]).toEqual(['root_volume_in_use', 'ok']);
});
