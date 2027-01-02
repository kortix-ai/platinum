// Root volumes, against a real schema: a root disk has one writer, fenced on
// its host and generation (a host that was cut off while the sandbox started
// elsewhere can never land a commit on the head the new host booted), and a
// root volume a sandbox owns goes with it without ever counting against the
// org's volume limit.
import { afterAll, beforeAll, expect } from 'bun:test';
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
const FP = 'b'.repeat(64);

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
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume with one init commit as its head; `root` makes it a root-volume marker row. */
async function volume(opts: { root?: boolean; attachedTo?: string | null; createdAgo?: string } = {}): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path, attached_to, created_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1,
             ${opts.root ? '/' : null}, ${opts.attachedTo ?? null}, now() - ${opts.createdAgo ?? '0 seconds'}::interval)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

/** A sandbox booting from volume `vid` on `host`, its root mount in `state` at `generation`. */
async function rootSandbox(vid: string, head: string, host: string, state = 'mounted', generation = 1, sbxState = 'running') {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: host }, { state: sbxState });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${vid}, ${orgId}, ${sbx}, ${host}, '/', '', false, ${generation}, ${head}, ${head}, ${state})`;
  return { sbx, mount };
}

// A distinct image per commit (a random one of nine repeated one run in nine: a noop).
let imageN = 0;
const commitArgs = (vid: string, base: string, extra: Record<string, unknown>) => ({
  volumeId: vid, commitId: newCommitId(), baseCommitId: base, imageSha: (++imageN).toString(16).padStart(64, 'c'),
  indexSha: sha('a'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, ...extra,
});

dbTest('only the root mount, on its host, in its generation, moving the head forward, may commit', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume({ root: true });
  const { mount } = await rootSandbox(v.id, v.head, hostA, 'mounted', 2);
  const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e?.code ?? String(e));

  // The writer itself.
  const first = await submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 2 }));
  expect(first.outcome).toBe('fast');
  // An older generation of the same mount, on the same host (restarted agent of a past session).
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA, generation: 1 })))).toBe('mount_fenced');
  // The right generation from another host (a commit routed by the host the sandbox left).
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostB, generation: 2 })))).toBe('mount_fenced');
  // No generation at all (a host build that predates the fence).
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: mount, hostId: hostA })))).toBe('mount_fenced');
  // A stale base: a root filesystem is never merged.
  expect(await code(submitCommit(commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 2 })))).toBe('mount_fenced');
  // Anyone else: the gateway (file API) or another mount.
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { hostId: hostA })))).toBe('root_volume_in_use');
  expect(await code(submitCommit(commitArgs(v.id, first.commitId, { mountId: newMountId(), hostId: hostA, generation: 2 })))).toBe('root_volume_in_use');
  const [{ head_commit_id }] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(head_commit_id).toBe(first.commitId);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id}`;
  expect(n).toBe(0);
});

dbTest('the host a root-volume sandbox left gets no authority over its mount', async () => {
  const { hostSubmitCommit, hostBeginIntent } = await import('./hostApi');
  const v = await volume({ root: true });
  const { sbx, mount } = await rootSandbox(v.id, v.head, hostB, 'pending', 2, 'provisioning');
  await pg`UPDATE sandboxes SET prev_host_id = ${hostA} WHERE id = ${sbx}`;
  const body = { volumeId: v.id, mountId: mount, commitId: newCommitId(), baseCommitId: v.head, imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1073741824, generation: 1 };
  // Fenced, not forbidden: a 403 would keep the old host retrying for good.
  for (const r of [await hostSubmitCommit(hostA, body), await hostBeginIntent(hostA, body)]) {
    expect([r.status, r.body.code]).toEqual([409, 'mount_fenced']);
  }
  // The new host with the old generation is fenced at the intent already.
  const r = await hostBeginIntent(hostB, body);
  expect([r.status, r.body.code]).toEqual([409, 'mount_fenced']);
  const ok = await hostBeginIntent(hostB, { ...body, generation: 2 });
  expect(ok.status).toBe(200);
});

dbTest('a commit racing the start that re-points the root mount is either booted or fenced, never lost or merged', async () => {
  const { submitCommit } = await import('./commits');
  const { repointRootMount } = await import('./rootVolume');
  const { db } = await import('../db/client');
  for (let i = 0; i < 12; i++) {
    const v = await volume({ root: true });
    // The last session's device is closed (parked); its host still sends one late commit.
    const { sbx, mount } = await rootSandbox(v.id, v.head, hostA, 'parked', 1, 'starting');
    const late = commitArgs(v.id, v.head, { mountId: mount, hostId: hostA, generation: 1 });
    const [c, s] = await Promise.allSettled([
      submitCommit(late),
      db.transaction(async (tx: any) => repointRootMount(tx, sbx, hostB)),
    ]);
    expect(s.status).toBe('fulfilled');
    const [m] = await pg`SELECT generation, host_id, base_commit_id, mounted_commit_id FROM volume_mounts WHERE id = ${mount}`;
    const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
    expect([m!.generation, m!.host_id]).toEqual([2, hostB]);
    if (c.status === 'fulfilled') {
      // Landed first: the new generation boots it.
      expect(vol!.head_commit_id).toBe(late.commitId);
      expect(m!.mounted_commit_id).toBe(late.commitId);
    } else {
      expect((c.reason as any).code).toBe('mount_fenced');
      expect(vol!.head_commit_id).toBe(v.head);
      expect(m!.mounted_commit_id).toBe(v.head);
    }
  }
});

dbTest('a start does not re-point a root disk that is still held or still draining', async () => {
  const { repointRootMount } = await import('./rootVolume');
  const { db } = await import('../db/client');
  for (const [state, code] of [['mounted', 'root_volume_busy'], ['unflushed', 'root_volume_flushing'], ['unmounting', 'root_volume_busy']] as const) {
    const v = await volume({ root: true });
    const { sbx } = await rootSandbox(v.id, v.head, hostA, state, 1, 'starting');
    const r = await db.transaction(async (tx: any) => repointRootMount(tx, sbx, hostB)).then(() => 'ok', (e: any) => e.code);
    expect(r).toBe(code);
  }
  // A host that was declared lost: its mount is lost, and the start may go elsewhere.
  const v = await volume({ root: true });
  const { sbx } = await rootSandbox(v.id, v.head, hostA, 'lost', 1, 'failed-start');
  await db.transaction(async (tx: any) => repointRootMount(tx, sbx, hostB));
  const [m] = await pg`SELECT generation, host_id, state FROM volume_mounts WHERE sandbox_id = ${sbx}`;
  expect([m!.generation, m!.host_id, m!.state]).toEqual([2, hostB, 'pending']);
});

dbTest('a root volume a sandbox owns is outside the volume limit, cannot be deleted under it, and goes with it', async () => {
  const { assertCountQuota, deleteVolume } = await import('./service');
  const { reapRootVolumes } = await import('./rootVolume');
  const { db } = await import('../db/client');
  // Plenty of owned root volumes do not count.
  const owned: Array<{ id: string; head: string; sbx: string }> = [];
  for (let i = 0; i < 4; i++) {
    const v = await volume({ root: true });
    const { sbx } = await rootSandbox(v.id, v.head, hostA, 'parked', 1, 'stopped');
    await pg`UPDATE volumes SET attached_to = ${sbx} WHERE id = ${v.id}`;
    owned.push({ ...v, sbx });
  }
  // Four of them in an org whose tier allows 3 volumes: the limit does not see them.
  const [{ n: userVols }] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId} AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'`;
  expect(userVols).toBe(0);
  await db.transaction(async (tx: any) => assertCountQuota(tx, orgId));

  // A user delete of a volume a sandbox boots from is refused, owned or not.
  const [vol0] = await pg`SELECT * FROM volumes WHERE id = ${owned[0]!.id}`;
  const refused = await deleteVolume({ ...(vol0 as any), id: owned[0]!.id, orgId, name: vol0!.name }).then(() => 'ok', (e: any) => e.code);
  expect(refused).toBe('root_volume_in_use');

  // The sandbox is deleted: its mount ends (onSandboxState) and the reaper removes the volume.
  const { onSandboxState } = await import('./mounts');
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${owned[0]!.sbx}`;
  await onSandboxState(owned[0]!.sbx, 'deleted');
  // An orphan a failed create left (never handed to a sandbox), and a fresh one that may still be.
  const orphan = await volume({ root: true, createdAgo: '20 minutes' });
  const fresh = await volume({ root: true });
  // A plain user volume nobody mounts is never touched.
  const plain = await volume();
  await reapRootVolumes();
  const rows = await pg`SELECT id, deleted_at FROM volumes WHERE id IN (${owned[0]!.id}, ${owned[1]!.id}, ${orphan.id}, ${fresh.id}, ${plain.id})`;
  const del = new Map(rows.map((r: any) => [r.id, r.deleted_at !== null]));
  expect(del.get(owned[0]!.id)).toBe(true);
  expect(del.get(orphan.id)).toBe(true);
  expect(del.get(owned[1]!.id)).toBe(false);
  expect(del.get(fresh.id)).toBe(false);
  expect(del.get(plain.id)).toBe(false);
});

dbTest('a root volume restore waits for its sandbox to stop', async () => {
  const { assertRootRestorable } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const run = await volume({ root: true });
  await rootSandbox(run.id, run.head, hostA, 'mounted', 1, 'running');
  const stopped = await volume({ root: true });
  await rootSandbox(stopped.id, stopped.head, hostA, 'parked', 1, 'stopped');
  const r1 = await db.transaction(async (tx: any) => assertRootRestorable(tx, run.id)).then(() => 'ok', (e: any) => e.code);
  const r2 = await db.transaction(async (tx: any) => assertRootRestorable(tx, stopped.id)).then(() => 'ok', (e: any) => e.code);
  expect([r1, r2]).toEqual(['root_volume_in_use', 'ok']);
});

dbTest('a root disk mount gets the root commit policy', async () => {
  const { mountPolicy, ROOT_POLICY } = await import('./mounts');
  const p = mountPolicy(orgId, 4, true);
  expect(p.backgroundMs).toBeGreaterThanOrEqual(ROOT_POLICY.backgroundMs);
  expect(p.minIntervalMs).toBeGreaterThanOrEqual(ROOT_POLICY.minIntervalMs);
  expect([p.flushDebounceMs, p.syncBudgetMs, p.maxDeferMs]).toEqual([ROOT_POLICY.flushDebounceMs, ROOT_POLICY.syncBudgetMs, ROOT_POLICY.maxDeferMs]);
  expect(mountPolicy(orgId, 4, false).syncBudgetMs).toBeUndefined();
});

// A stop whose final commit could not index the tree (2026-10-27: a 4.2M-file
// dev box) leaves the root mount degraded. The start says why and what is
// unsaved, instead of "retry shortly" for good.
dbTest('a root disk whose last session could not be saved refuses the start with what is unsaved', async () => {
  const { repointRootMount } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const v = await volume({ root: true });
  const { sbx, mount } = await rootSandbox(v.id, v.head, hostA, 'unflushed', 3, 'stopped');
  const why = 'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover): index: delta: volimg: over 256 MiB of paths';
  await pg`UPDATE volume_mounts SET dirty_bytes = 14600000000, last_commit_at = '2026-10-27T00:43:18Z', last_commit_id = ${v.head},
             error = ${`${why}: open /var/platinum/data/vol/mounts/${mount}/g3/paths: no space left on device`}
           WHERE id = ${mount}`;
  const e: any = await db.transaction(async (tx: any) => repointRootMount(tx, sbx, hostB)).catch((x) => x);
  expect(e?.code).toBe('root_volume_unsaved');
  expect(e.message).toContain('14.6 GB');
  expect(e.extra).toMatchObject({ host_id: hostA, detail: why });
  const [m] = await pg`SELECT state, generation, host_id FROM volume_mounts WHERE id = ${mount}`;
  expect([m.state, m.generation, m.host_id]).toEqual(['unflushed', 3, hostA]);
});

// The incident's wedge: the stop's close never reached the control plane, so
// the stopped sandbox's root mount read `mounted` for good and every start
// answered root_volume_busy. Its host is asked; only a host that holds
// nothing of the mount lets it go.
dbTest('a stopped sandbox whose root mount reads busy long after the stop is settled with its host', async () => {
  const { settleStrandedRootMount, repointRootMount, STRANDED_ROOT_GRACE_MS } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const later = Date.now() + STRANDED_ROOT_GRACE_MS + 60_000;
  const asked: string[] = [];
  const answer = (st: any) => async (h: string, id: string) => { asked.push(`${h}/${id}`); return st; };

  // Too soon after the last report: nobody is asked.
  let v = await volume({ root: true });
  let r = await rootSandbox(v.id, v.head, hostA, 'mounted', 2, 'stopped');
  expect(await settleStrandedRootMount(r.sbx, { ask: answer({ known: false, onDisk: [] }) })).toBe('skipped');
  expect(asked).toEqual([]);
  // A running sandbox's mount is never settled.
  const running = await rootSandbox((await volume({ root: true })).id, v.head, hostA, 'mounted', 2, 'running');
  expect(await settleStrandedRootMount(running.sbx, { now: later, ask: answer({ known: false, onDisk: [] }) })).toBe('skipped');

  // The host still holds the closed generation with writes: it stays held, and reads unflushed.
  expect(await settleStrandedRootMount(r.sbx, { now: later, ask: answer({ known: true, closed: true, clean: false, dirtyBytes: 42, lastError: 'tree_too_large: x' }) })).toBe('held');
  let [m] = await pg`SELECT state, dirty_bytes FROM volume_mounts WHERE id = ${r.mount}`;
  expect([m.state, Number(m.dirty_bytes)]).toEqual(['unflushed', 42]);

  // Nothing in memory but a generation on disk (a daemon still recovering): held.
  v = await volume({ root: true });
  r = await rootSandbox(v.id, v.head, hostA, 'mounted', 2, 'stopped');
  expect(await settleStrandedRootMount(r.sbx, { now: later, ask: answer({ known: false, onDisk: ['g2'] }) })).toBe('held');
  // No answer: nothing changes.
  expect(await settleStrandedRootMount(r.sbx, { now: later, ask: answer(null) })).toBe('unknown');
  [m] = await pg`SELECT state FROM volume_mounts WHERE id = ${r.mount}`;
  expect(m.state).toBe('mounted');

  // The start itself asks with the sandbox already claimed ('starting'):
  // that is the path production takes (2026-10-27: a stopped-only check
  // skipped it, and the start kept answering root_volume_unsaved).
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${r.sbx}`;

  // The host holds nothing of it: released, and the next start boots the head.
  await pg`UPDATE volume_mounts SET error = 'tree_too_large: degraded: x', last_commit_id = ${v.head} WHERE id = ${r.mount}`;
  expect(await settleStrandedRootMount(r.sbx, { now: later, ask: answer({ known: false, onDisk: [] }) })).toBe('released');
  [m] = await pg`SELECT state, error, dirty_bytes FROM volume_mounts WHERE id = ${r.mount}`;
  expect(m.state).toBe('parked');
  expect(m.error).toContain('no longer holds this mount');
  expect(Number(m.dirty_bytes)).toBe(0);
  await db.transaction(async (tx: any) => repointRootMount(tx, r.sbx, hostB));
  [m] = await pg`SELECT state, generation, host_id FROM volume_mounts WHERE id = ${r.mount}`;
  expect([m.state, m.generation, m.host_id]).toEqual(['pending', 3, hostB]);
});

/** Poll until the volume is soft-deleted, or give up after `ms`. */
async function deletedWithin(id: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    const [v] = await pg`SELECT deleted_at FROM volumes WHERE id = ${id}`;
    if (v?.deleted_at) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A fork booted with delete_with_sandbox stayed listed for a reaper pass or
// more after its sandbox was deleted (minutes). It goes when its last mount
// ends, whichever way that end arrives.
dbTest('a deleted sandbox\'s own root volume goes when its mount ends, not at the next reaper pass', async () => {
  const { onSandboxState, reportMount } = await import('./mounts');
  // The host's sandbox.delete completion ends the mount.
  const a = await volume({ root: true });
  const ra = await rootSandbox(a.id, a.head, hostA, 'mounted', 1, 'stopping');
  await pg`UPDATE volumes SET attached_to = ${ra.sbx} WHERE id = ${a.id}`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${ra.sbx}`;
  await onSandboxState(ra.sbx, 'deleted');
  expect(await deletedWithin(a.id, 3000)).toBe(true);

  // The host's close report ends it first (the sandbox is already marked
  // deleted by the DELETE), before the completion lands.
  const b = await volume({ root: true });
  const rb = await rootSandbox(b.id, b.head, hostA, 'unmounting', 1, 'stopping');
  await pg`UPDATE volumes SET attached_to = ${rb.sbx} WHERE id = ${b.id}`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${rb.sbx}`;
  expect(await reportMount(hostA, rb.mount, { state: 'unmounted', generation: 1 })).toBe(true);
  expect(await deletedWithin(b.id, 3000)).toBe(true);

  // A volume the deleted sandbox only mounted (not its own) stays.
  const shared = await volume();
  const sm = newMountId();
  const rc = await rootSandbox((await volume({ root: true })).id, a.head, hostA, 'mounted', 1, 'stopping');
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${sm}, ${shared.id}, ${orgId}, ${rc.sbx}, ${hostA}, '/data', '', false, 1, ${shared.head}, ${shared.head}, 'unmounting')`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${rc.sbx}`;
  expect(await reportMount(hostA, sm, { state: 'unmounted', generation: 1 })).toBe(true);
  expect(await deletedWithin(shared.id, 500)).toBe(false);
});

// The create's single-writer checks are pipelined as one batch. A drizzle
// query runs again on every .then(), so a check that was sent with .catch()
// and then awaited went out a second (and third) time, alone, inside the
// create's transaction while it held the org's spawn lock.
dbTest('the single-writer checks send each statement once', async () => {
  const { assertSingleWriter } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const root = await volume({ root: true });
  const ro = await volume();
  const rw = await volume();
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'provisioning' });
  sandboxesMade.push(sbx);
  const rows: Array<[string, string, boolean]> = [[root.id, '/', false], [ro.id, '/data', true], [rw.id, '/work', false]];
  for (const [vid, path, readOnly] of rows) {
    const head = vid === root.id ? root.head : vid === ro.id ? ro.head : rw.head;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${newMountId()}, ${vid}, ${orgId}, ${sbx}, ${hostA}, ${path}, '', ${readOnly}, 1, ${head}, ${head}, 'pending')`;
  }
  const prepared = rows.map(([id, mountPath, readOnly]) => ({
    vol: { id, name: id.toLowerCase(), deleteWithSandbox: false }, mountPath, readOnly, subPath: '',
    commit: { commitId: '' }, baseCommitId: id === root.id ? root.head : '', ...(mountPath === '/' ? { ownedRoot: false } : {}),
  })) as any[];
  let runs = 0;
  await db.transaction(async (tx: any) => {
    const counted = new Proxy(tx, {
      get(t, p, r) {
        if (p !== 'execute') return Reflect.get(t, p, r);
        return (q: unknown) => {
          const raw = t.execute(q);
          const run = raw.execute;
          raw.execute = (...args: unknown[]) => { runs++; return run.apply(raw, args); };
          return raw;
        };
      },
    });
    await assertSingleWriter(counted, prepared, sbx);
  });
  // Three advisory locks, the root volume's row lock, and per volume its
  // deleted_at and its live mounts: ten statements, each run once.
  expect(runs).toBe(10);
});
