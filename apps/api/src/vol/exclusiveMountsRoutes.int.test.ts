// Exclusive mounts through the real create, start and fork handlers
// (docs/internal/ptxp-v2.md, the work volume): the create is off unless the
// org has the flag; a start of a root-volume box re-points its work volume at
// head (or waits for its last session's writes); a fork mounts a COPY of the
// work volume, never the source's. A sandbox that boots from its template may
// mount one too: its start resumes only at the head its stop saved, and no
// snapshot, restore, clone, fork or migrate of it is ever paired with the
// volume.
//
// The only stubs are the two S3 copies a fork makes (forkRootVolume and
// forkVolume), which hand back volumes made here.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const vols: string[] = [];

let forkResult: { id: string } | null = null;
const actualService = { ...(await import('./service')) };
mock.module('./service', () => ({
  ...actualService,
  // A fork of `src` at `at`: metadata only, as the real one makes it, minus S3.
  forkVolume: async (src: any, at: any, name: string) => {
    const v = await volume(false, name);
    await pg`UPDATE volumes SET forked_from_volume_id = ${src.id}, forked_from_commit_id = ${at.id} WHERE id = ${v.id}`;
    const { db } = await import('../db/client');
    const { volumes } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    const [row] = await db.select().from(volumes).where(eq(volumes.id, v.id)).limit(1);
    return row;
  },
}));
const actualRootVolume = { ...(await import('./rootVolume')) };
mock.module('./rootVolume', () => ({
  ...actualRootVolume,
  forkRootVolume: async () => {
    if (!forkResult) throw new Error('forkRootVolume stub: no volume prepared');
    return forkResult;
  },
}));

const { sandboxesRoute } = await import('../api/sandboxes');
const { sandboxVolumesRoute } = await import('../api/volumes');
const { retryHeldMounts } = await import('./optionalMounts');
const { __resetBucketsForTest } = await import('../rateLimit');
const { K, setConfig, resetConfig } = await import('../config');

let auth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/sandboxes', sandboxesRoute);
const keyAuth = (scopes: string[] | null) => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_exclmounts', userId: null, scopes });

async function volume(root: boolean, name?: string): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  const n = name ?? id.toLowerCase();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path, sync_mode)
           VALUES (${id}, ${ORG}, ${n}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1,
             ${root ? '/' : null}, ${root ? 'git' : 'drive'})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name: n, head };
}

async function mount(sandbox: string, v: { id: string; head: string }, path: string, o: { exclusive?: boolean; state?: string; error?: string | null } = {}) {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state, exclusive, error)
           VALUES (${id}, ${v.id}, ${ORG}, ${sandbox}, ${HOST}, ${path}, '', false, 1, ${v.head}, ${v.head},
             ${o.state ?? 'parked'}, ${o.exclusive ?? false}, ${o.error ?? null})`;
  return id;
}

/** A stopped box: a root volume, an exclusive work volume at /work, a shared home. */
async function box() {
  const root = await volume(true);
  const work = await volume(false);
  const home = await volume(false);
  const R = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await mount(R, root, '/');
  const workMount = await mount(R, work, '/work', { exclusive: true });
  await mount(R, home, '/home/dev');
  return { R, root, work, home, workMount };
}

const post = async (path: string, body?: unknown) => {
  const res = await app.request(path, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};

const liveMounts = (sandbox: string) => pg`
  SELECT id, volume_id, mount_path, exclusive, generation, state, host_id, mounted_commit_id
    FROM volume_mounts WHERE sandbox_id = ${sandbox} AND unmounted_at IS NULL ORDER BY mount_path`;

/** Until some backend waits for a lock that `pid` holds. */
async function blockedBy(pid: number, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pg`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).length) {
    if (Date.now() > until) throw new Error(`nothing waited for backend ${pid}`);
    await Bun.sleep(10);
  }
}

const overrides = (o: Record<string, unknown>) => setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, inflight: 30, ...o } }, 'int-test');

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 256, ram_total_mb = 131072, disk_total_gb = 2048, last_heartbeat = now(),
                            metadata = ${pg.json({ cpu_used_pct: 1 })},
                            vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
  await overrides({ exclusiveMounts: true });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await resetConfig(K.ORG_OVERRIDES, 'int-test');
    const sbx = (await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id);
    for (const v of vols) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    }
    for (const s of sbx) {
      await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    }
    await pg`UPDATE volumes SET attached_to = null WHERE org_id = ${ORG}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    for (const v of vols) {
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a create mounts a volume exclusively only with the flag', async () => {
  auth = keyAuth(null);
  const work = await volume(false);
  const root = await volume(true);
  const body = (extra: Record<string, unknown> = {}) => ({ template: TPL, volumes: { '/work': { volume: work.name, exclusive: true, delete_with_sandbox: true } }, ...extra });
  const count = async () => Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0]!.n);
  const before = await count();

  // Flag off for the org: as if the option did not exist, nothing made.
  await overrides({ exclusiveMounts: false });
  try {
    const off = await post('/v1/sandboxes', body({ root_volume: { volume: root.id } }));
    expect([off.status, off.body?.code]).toEqual([404, 'not_found']);
  } finally {
    await overrides({ exclusiveMounts: true });
  }
  expect(await count()).toBe(before);

  const r = await post('/v1/sandboxes', body({ root_volume: { volume: root.id } }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const mounts = await liveMounts(r.body.id);
  expect(mounts.map((m: any) => [m.mount_path, m.exclusive])).toEqual([['/', false], ['/work', true]]);
  const [v] = await pg`SELECT attached_to, delete_with_sandbox FROM volumes WHERE id = ${work.id}`;
  expect([v!.attached_to, v!.delete_with_sandbox]).toEqual([r.body.id, true]);
  // The create's boot payload carries the exclusive bit.
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${r.body.id} AND op = 'sandbox.create'`;
  const vm = (cmd!.payload.volMounts as any[]).find((m) => m.mountPath === '/work');
  expect(vm).toMatchObject({ exclusive: true });
  expect(vm.drive).toBeUndefined();

  // A second create mounting the same volume (plainly or exclusively) is refused while it lives.
  const root2 = await volume(true);
  for (const spec of [{ volume: work.name }, { volume: work.name, exclusive: true }]) {
    const again = await post('/v1/sandboxes', { template: TPL, root_volume: { volume: root2.id }, volumes: { '/w': spec } });
    expect([again.status, again.body?.code], JSON.stringify(spec)).toEqual([409, 'volume_in_use']);
  }
});

dbTest('a create whose volume was restored since it read the head: its one writer is refused, retryable, and the next one opens the new head; a shared mount opens as prepared', async () => {
  auth = keyAuth(null);
  const { db } = await import('../db/client');
  const { volumes, volumeCommits } = await import('../db/schema');
  const { eq, sql } = await import('drizzle-orm');
  const { submitCommit } = await import('./commits');
  const work = await volume(false), root = await volume(true), shared = await volume(false);
  for (const [v, mounts] of [
    [work, { volumes: { '/work': { volume: work.name, exclusive: true } } }],
    [root, { root_volume: { volume: root.id } }],
    [shared, { volumes: { '/data': { volume: shared.name } } }],
  ] as const) {
    // A restore holds the volume's row while it moves the head: the create has read the old head
    // when the insert of its mount waits for that row.
    let create!: ReturnType<typeof post>;
    const head = await db.transaction(async (tx: any) => {
      const [locked] = await tx.select().from(volumes).where(eq(volumes.id, v.id)).for('update');
      const [to] = await tx.select().from(volumeCommits).where(eq(volumeCommits.id, v.head));
      const [{ pid }] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      create = post('/v1/sandboxes', { template: TPL, ...mounts });
      await blockedBy(Number(pid));
      return (await actualService.appendRestore(tx, locked, to, newCommitId(), { kind: 'system', id: null })).id;
    });
    const r = await create;
    if (v === shared) {
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      expect((await liveMounts(r.body.id))[0]!.mounted_commit_id).toBe(v.head);
      continue;
    }
    expect([r.status, r.body?.code, r.body?.retryable, r.body?.retry_after], JSON.stringify(r.body)).toEqual([409, 'base_changed', true, 1]);
    expect(await pg`SELECT 1 FROM volume_mounts WHERE volume_id = ${v.id}`).toHaveLength(0);

    // Sent again: the host is told to open the new head, and the sandbox's first save lands on it.
    const again = await post('/v1/sandboxes', { template: TPL, ...mounts });
    expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
    const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${again.body.id} AND op = 'sandbox.create'`;
    expect((cmd!.payload.volMounts as any[])[0]).toMatchObject({ volumeId: v.id, commit: { commitId: head } });
    const [m] = await liveMounts(again.body.id);
    const save = newCommitId();
    expect(await submitCommit({
      volumeId: v.id, commitId: save, baseCommitId: m!.mounted_commit_id, mountId: m!.id, hostId: HOST, generation: Number(m!.generation),
      imageSha: sha('7'), indexSha: sha('8'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox',
    })).toMatchObject({ outcome: 'fast', headCommitId: save });
  }
});

dbTest('a start re-points the work volume at head on the new boot, or waits for its last session\'s writes', async () => {
  auth = keyAuth(null);
  const { R, work, workMount } = await box();
  // Unsaved on its old host (the save is failing): refused with what and where.
  await pg`UPDATE volume_mounts SET state = 'unflushed', error = 'tree_too_large: walk budget', dirty_bytes = 3000000000, updated_at = now() WHERE id = ${workMount}`;
  const refused = await post(`/v1/sandboxes/${R}/start`);
  expect([refused.status, refused.body?.code], JSON.stringify(refused.body)).toEqual([409, 'exclusive_volume_unsaved']);
  expect(refused.body.mount_id).toBe(workMount);
  const [still] = await pg`SELECT state FROM sandboxes WHERE id = ${R}`;
  expect(still!.state).toBe('stopped');
  // The root disk was not re-pointed either (one transaction).
  const [rootRow] = await pg`SELECT generation FROM volume_mounts WHERE sandbox_id = ${R} AND mount_path = '/'`;
  expect(rootRow!.generation).toBe(1);

  // Saved: the start goes, both disks on the next generation at head.
  await pg`UPDATE volume_mounts SET state = 'parked', error = null, dirty_bytes = 0 WHERE id = ${workMount}`;
  const ok = await post(`/v1/sandboxes/${R}/start`);
  expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
  const mounts = await liveMounts(R);
  const w = mounts.find((m: any) => m.mount_path === '/work');
  expect(w).toMatchObject({ exclusive: true, generation: 2, state: 'pending', mounted_commit_id: work.head });
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${R} AND op = 'sandbox.create' ORDER BY created_at DESC LIMIT 1`;
  const vm = (cmd!.payload.volMounts as any[]).find((m) => m.mountPath === '/work');
  expect(vm).toMatchObject({ exclusive: true, generation: 2, commit: { commitId: work.head } });
});

// It is archived at once, without a word to or from its host: a close that got lost stays lost.
dbTest('an archived sandbox whose disks read held although its host holds nothing starts', async () => {
  auth = keyAuth(null);
  const { R } = await box();
  await pg`UPDATE sandboxes SET state = 'archived', archived_at = now() WHERE id = ${R}`;
  await pg`UPDATE volume_mounts SET state = 'mounted', updated_at = now() - interval '10 minutes' WHERE sandbox_id = ${R} AND (mount_path = '/' OR exclusive)`;
  const answers = setInterval(() => void pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = '{"known": false, "onDisk": []}'
    WHERE host_id = ${HOST} AND op = 'volume.status' AND status = 'pending'`.catch(() => {}), 50);
  try {
    const r = await post(`/v1/sandboxes/${R}/start`);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect((await liveMounts(R)).filter((m: any) => m.mount_path !== '/home/dev').map((m: any) => [m.mount_path, m.generation, m.state]))
      .toEqual([['/', 2, 'pending'], ['/work', 2, 'pending']]);
  } finally {
    clearInterval(answers);
  }
}, 30_000);

dbTest('a fork mounts a copy of the work volume the copy owns; the source keeps its own', async () => {
  auth = keyAuth(null);
  const { R, work, home } = await box();
  const forkRoot = await volume(true);
  forkResult = { id: forkRoot.id };
  try {
    const r = await post(`/v1/sandboxes/${R}/fork`, { name: 'box-fork-excl' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const mounts = await liveMounts(r.body.id);
    expect(mounts.map((m: any) => m.mount_path)).toEqual(['/', '/home/dev', '/work']);
    const w = mounts.find((m: any) => m.mount_path === '/work') as any;
    expect(w.exclusive).toBe(true);
    expect(w.volume_id).not.toBe(work.id);
    expect(r.body.exclusive_volume_ids).toEqual({ '/work': w.volume_id });
    // The copy: a fork of the source's head, owned by the new box.
    const [copy] = await pg`SELECT name, forked_from_volume_id, forked_from_commit_id, attached_to, delete_with_sandbox FROM volumes WHERE id = ${w.volume_id}`;
    expect(copy).toMatchObject({ forked_from_volume_id: work.id, forked_from_commit_id: work.head, attached_to: r.body.id, delete_with_sandbox: true });
    expect(copy!.name.startsWith('work-')).toBe(true);
    // The shared home is still shared by reference.
    expect((mounts.find((m: any) => m.mount_path === '/home/dev') as any).volume_id).toBe(home.id);
    // The source still holds its own work volume, exclusively.
    const src = (await liveMounts(R)).find((m: any) => m.mount_path === '/work') as any;
    expect([src.volume_id, src.exclusive]).toEqual([work.id, true]);
  } finally {
    forkResult = null;
  }
});

dbTest('a key scoped to the sandbox may fork it: the work volume copy is the box\'s own disk', async () => {
  const { R } = await box();
  const forkRoot = await volume(true);
  forkResult = { id: forkRoot.id };
  try {
    auth = keyAuth([`sandbox:${R}`]);
    // Without the shared home (it needs volumes:write as before); the copied work volume does not.
    const r = await post(`/v1/sandboxes/${R}/fork`);
    expect(r.status).toBe(403);
    expect(r.body.mounts).toEqual(['/home/dev']);
  } finally {
    forkResult = null;
  }
});

dbTest('a running sandbox cannot attach a volume mounted exclusively, nor attach one exclusively', async () => {
  auth = keyAuth(null);
  const { work } = await box();
  const S = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  const asked = await post(`/v1/sandboxes/${S}/volumes/%2Fw`, { volume: (await volume(false)).name, exclusive: true });
  expect([asked.status, asked.body?.code], JSON.stringify(asked.body)).toEqual([400, 'bad_request']);
  for (const read_only of [false, true]) {
    const r = await post(`/v1/sandboxes/${S}/volumes/%2Fw`, { volume: work.name, read_only });
    expect([r.status, r.body?.code], JSON.stringify(r.body)).toEqual([409, 'volume_in_use']);
  }
  expect((await liveMounts(S)).length).toBe(0);
});

dbTest('an exclusive mount is never detached or pulled', async () => {
  auth = keyAuth(null);
  const { R, workMount } = await box();
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${R}`;
  await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${workMount}`;
  const pull = await post(`/v1/sandboxes/${R}/volumes/%2Fwork/pull`);
  expect([pull.status, pull.body?.code], JSON.stringify(pull.body)).toEqual([409, 'exclusive_volume']);
  const res = await app.request(`/v1/sandboxes/${R}/volumes/%2Fwork`, { method: 'DELETE' });
  const body = await res.json() as any;
  expect([res.status, body?.code], JSON.stringify(body)).toEqual([409, 'exclusive_volume']);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${R}`;
});

dbTest('with the flag turned off, a fork still carries a copy of the box\'s existing work volume; a new exclusive mount is refused', async () => {
  auth = keyAuth(null);
  const { R, work } = await box();
  const forkRoot = await volume(true);
  forkResult = { id: forkRoot.id };
  await overrides({ exclusiveMounts: false });
  try {
    const r = await post(`/v1/sandboxes/${R}/fork`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const w = (await liveMounts(r.body.id)).find((m: any) => m.mount_path === '/work') as any;
    expect([w.exclusive, w.volume_id === work.id]).toEqual([true, false]);
    // Naming the copy (or any volume) as a new exclusive mount is still gated.
    const root2 = await volume(true);
    const fresh = await post('/v1/sandboxes', { template: TPL, root_volume: { volume: root2.id }, volumes: { '/w': { volume: (await volume(false)).name, exclusive: true } } });
    expect([fresh.status, fresh.body?.code]).toEqual([404, 'not_found']);
  } finally {
    forkResult = null;
    await overrides({ exclusiveMounts: true });
  }
});

// ── a sandbox that boots from its template ────────────────────────────────

/** A sandbox with no root volume, in `state`, with a volume mounted exclusively at /workspace. */
async function templateBox(state: string, mountState: string) {
  const work = await volume(false);
  await pg`UPDATE volumes SET sync_mode = 'git' WHERE id = ${work.id}`;
  const T = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  const workMount = await mount(T, work, '/workspace', { exclusive: true, state: mountState });
  return { T, work, workMount };
}

dbTest('a sandbox that boots from its template mounts a volume exclusively; the next create is told who holds it, and to retry once it is deleted', async () => {
  auth = keyAuth(null);
  const work = await volume(false);
  await pg`UPDATE volumes SET sync_mode = 'git' WHERE id = ${work.id}`;
  const spec = { '/workspace': { volume: work.name, exclusive: true, share: 'private' } };
  const a = await post('/v1/sandboxes', { template: TPL, volumes: spec });
  expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
  expect((await liveMounts(a.body.id)).map((m: any) => [m.mount_path, m.exclusive])).toEqual([['/workspace', true]]);
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${a.body.id} AND op = 'sandbox.create'`;
  expect((cmd!.payload.volMounts as any[]).find((m) => m.mountPath === '/workspace')).toMatchObject({ exclusive: true });

  // While A lives (running or stopped): refused, no retry_after; deleting A releases it.
  let b = await post('/v1/sandboxes', { template: TPL, volumes: spec });
  expect([b.status, b.body?.code, b.body?.sandbox_id, b.body?.holder_deleted, b.body?.retry_after]).toEqual([409, 'volume_in_use', a.body.id, false, undefined]);
  // A stopped, then deleted; its host has not closed the mount yet: retryable.
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE sandbox_id = ${a.body.id}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.body.id}`;
  b = await post('/v1/sandboxes', { template: TPL, volumes: spec });
  expect([b.status, b.body?.code, b.body?.holder_deleted, b.body?.retry_after]).toEqual([409, 'volume_in_use', true, 10]);
  // The close lands (the row ends): B gets the volume, at its head.
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE sandbox_id = ${a.body.id}`;
  b = await post('/v1/sandboxes', { template: TPL, volumes: spec });
  expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
  expect((await liveMounts(b.body.id)).map((m: any) => [m.mount_path, m.exclusive, m.mounted_commit_id])).toEqual([['/workspace', true, work.head]]);
});

dbTest('a mount that only waits for a volume keeps no one-writer mount out, and is tried again once that one has been gone for a minute', async () => {
  auth = keyAuth(null);
  const ended = async (id: string, ago = '0 seconds', q: any = pg) => {
    await q`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id}`;
    await q`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() - ${ago}::interval WHERE sandbox_id = ${id}`;
  };
  for (const [inUse, mountOf] of [
    ['volume_in_use', (volume: string) => ({ volumes: { '/data': { volume, exclusive: true } } })],
    ['root_volume_in_use', (volume: string) => ({ root_volume: { volume } })],
  ] as const) {
    __resetBucketsForTest(); // more creates than the route takes from one address at once
    const work = await volume(false);
    const oneWriter = { template: TPL, ...mountOf(work.name) };
    const a = await post('/v1/sandboxes', oneWriter);
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    // B can do without the volume (required: false): it is made, and its mount waits.
    const b = await post('/v1/sandboxes', { template: TPL, volumes: { '/data': { volume: work.name, required: false } } });
    expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
    await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE id = ${b.body.id}`;
    const waiting = async () => (await pg`SELECT state, error_code, retry_at IS NOT NULL AS waits FROM volume_mounts WHERE sandbox_id = ${b.body.id} AND unmounted_at IS NULL`)[0];
    const due = async () => { await pg`UPDATE volume_mounts SET retry_at = now() WHERE sandbox_id = ${b.body.id}`; return retryHeldMounts(); };
    expect(await waiting()).toEqual({ state: 'pending', error_code: inUse, waits: true });

    // A was replaced: its successor gets the volume, and B neither before it nor beside it. Not even
    // when A closes just after B's turn came: the retry reads its host before it looks at the volume, and waits there.
    let retry!: Promise<unknown>;
    await pg.begin(async (t: any) => {
      await t`LOCK TABLE hosts IN ACCESS EXCLUSIVE MODE`;
      const [{ pid }] = await t`SELECT pg_backend_pid() AS pid`;
      retry = due();
      await blockedBy(Number(pid));
      await ended(a.body.id, '0 seconds', t);
    });
    expect(await retry, inUse).toEqual({ claimed: 1, attached: 0 });
    expect(await due(), inUse).toEqual({ claimed: 0, attached: 0 });
    const c = await post('/v1/sandboxes', oneWriter);
    expect(c.status, JSON.stringify(c.body)).toBeLessThan(300);
    await ended(a.body.id, '2 minutes');
    expect(await due(), inUse).toEqual({ claimed: 1, attached: 0 });
    expect(await waiting()).toEqual({ state: 'pending', error_code: inUse, waits: true });

    // Nobody has replaced C for a minute: B gets the volume, and now keeps a one-writer mount out.
    await ended(c.body.id, '2 minutes');
    expect(await due(), inUse).toEqual({ claimed: 1, attached: 1 });
    expect(await waiting()).toEqual({ state: 'pending', error_code: null, waits: false });
    const d = await post('/v1/sandboxes', oneWriter);
    expect([d.status, d.body?.code]).toEqual([409, inUse]);
    // An exclusive mount is told by whom.
    if (inUse === 'volume_in_use') {
      expect([d.body.mounts, d.body.sandbox_id]).toEqual([1, b.body.id]);
      expect(d.body.error).toContain(b.body.id);
    }
  }
});

dbTest('a mount that failed for good keeps no one-writer mount out, and the next start of its sandbox does not open the volume beside that one', async () => {
  auth = keyAuth(null);
  const { db } = await import('../db/client');
  const { onSandboxState, volMountsForCommand } = await import('./mounts');
  const { holdAfterHostFailure } = await import('./optionalMounts');
  for (const mountOf of [
    (volume: string) => ({ volumes: { '/data': { volume, exclusive: true } } }),
    (volume: string) => ({ root_volume: { volume } }),
  ]) {
    __resetBucketsForTest();
    const work = await volume(false);
    const b = await post('/v1/sandboxes', { template: TPL, volumes: { '/data': { volume: work.name, required: false } } });
    expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
    await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE id = ${b.body.id}`;
    const [m] = await liveMounts(b.body.id);
    // It has the volume until its host says that the guest cannot take one.
    expect((await post('/v1/sandboxes', { template: TPL, ...mountOf(work.name) })).status).toBe(409);
    expect(await holdAfterHostFailure(m!.id, { code: 'template_lacks_volume_support' })).toBe(true);
    const c = await post('/v1/sandboxes', { template: TPL, ...mountOf(work.name) });
    expect(c.status, JSON.stringify(c.body)).toBeLessThan(300);

    await onSandboxState(b.body.id, 'stopped');
    const boot = await db.transaction((tx: any) => volMountsForCommand(tx, b.body.id, HOST, 'sandbox.start', true));
    expect(boot.volMounts ?? []).toEqual([]);
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${b.body.id}`;
    await pg`UPDATE volume_mounts SET retry_at = now() WHERE id = ${m!.id}`;
    await retryHeldMounts();
    const [w] = await pg`SELECT state, generation, retry_at IS NOT NULL AS waits FROM volume_mounts WHERE id = ${m!.id}`;
    expect(w).toEqual({ state: 'pending', generation: m!.generation, waits: true });
  }
});

dbTest('a sandbox created with the volume as its root disk while a waiting mount is tried again is its one writer: that mount goes on waiting', async () => {
  auth = keyAuth(null);
  const { sql } = await import('drizzle-orm');
  const { db } = await import('../db/client');
  const { writeCreateMounts } = await import('./createMounts');
  const { holdAfterHostFailure } = await import('./optionalMounts');
  const { prepareRootMount } = await import('./rootVolume');
  const work = await volume(false);
  // The create looks at the volume while nobody has it. Only then B asks for it, its host fails that, and it waits.
  const root = await prepareRootMount(ORG, { volume: work.name } as any, {} as any, 1, { kind: 'system', id: null } as any);
  const b = await post('/v1/sandboxes', { template: TPL, volumes: { '/data': { volume: work.name, required: false } } });
  expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
  await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE id = ${b.body.id}`;
  const [m] = await liveMounts(b.body.id);
  expect(await holdAfterHostFailure(m!.id, { code: 'attach_failed' })).toBe(true);
  await pg`UPDATE volume_mounts SET retry_at = now() WHERE id = ${m!.id}`;

  // The create's own transaction: its lock, its row and its checks. The retry prepares beside it, sees no root disk yet, and waits for the lock.
  const boots = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  let retry!: Promise<unknown>;
  await db.transaction(async (tx: any) => {
    const [{ pid }] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
    await writeCreateMounts(tx, boots, ORG, HOST, [root], TPL, [], false);
    retry = retryHeldMounts();
    await blockedBy(Number(pid));
  });
  await retry;
  expect((await liveMounts(boots)).map((r: any) => [r.mount_path, r.volume_id])).toEqual([['/', work.id]]);
  const [w] = await pg`SELECT state, error_code, retry_at IS NOT NULL AS waits, mounted_commit_id, generation FROM volume_mounts WHERE id = ${m!.id}`;
  expect(w).toEqual({ state: 'pending', error_code: 'root_volume_in_use', waits: true, mounted_commit_id: work.head, generation: m!.generation });
});

// A has the volume as its one writer, W asks for it with required: false and waits, and A's host is lost.
// What A had not saved comes when that host is back: it lands only when nobody has had the volume since.
dbTest('what a lost host still sends lands only when nobody has had the volume since: a mount that waited counts from when it got it', async () => {
  auth = keyAuth(null);
  const { sql } = await import('drizzle-orm');
  const { endSoleMountsOnLostHosts } = await import('./mounts');
  const { holdAfterHostFailure } = await import('./optionalMounts');
  const { submitCommit } = await import('./commits');
  const { runRetention } = await import('./gc');
  const lost = await makeHost(pg, { state: 'lost', lastHeartbeat: new Date(Date.now() - 11 * 60_000) });
  let images = 0;
  const run = async (steps: string[]) => {
    const work = await volume(false);
    const row = async (sandbox: string) => (await pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sandbox} ORDER BY created_at LIMIT 1`)[0] as any;
    const pass = (time: string) => pg`UPDATE volume_mounts SET created_at = created_at - ${time}::interval, unmounted_at = unmounted_at - ${time}::interval, last_commit_at = last_commit_at - ${time}::interval WHERE volume_id = ${work.id}`;
    const gone = (sandbox: string) => pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandbox}`;
    const made = async (mount: Record<string, unknown>) => {
      const r = await post('/v1/sandboxes', { template: TPL, volumes: { '/data': { volume: work.name, ...mount } } });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE id = ${r.body.id}`;
      return r.body.id as string;
    };
    const save = async (sandbox: string) => {
      const m = await row(sandbox);
      const r = await submitCommit({ volumeId: work.id, commitId: newCommitId(), baseCommitId: work.head, imageSha: (++images).toString(16).padStart(64, 'e'), indexSha: sha('a'),
        sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox', mountId: m.id, hostId: m.host_id, generation: Number(m.generation) });
      const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${work.id}`;
      return v!.head_commit_id === r.commitId ? 'landed' : v!.head_commit_id === work.head ? 'kept' : 'lost';
    };
    const left = async (sandbox: string) => {
      await gone(sandbox);
      await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE sandbox_id = ${sandbox}`;
    };
    let a = '', w = '';
    for (const step of steps) {
      if (step === 'A') a = await made({ exclusive: true });
      else if (step === 'W waits') {
        const before = a ? '' : await made({ exclusive: true });
        w = await made({ required: false });
        expect((await row(w)).retry_at, step).not.toBeNull();
        if (before) { await left(before); await pass('2 minutes'); }
      } else if (step === 'W has it') {
        w = await made({ required: false });
        expect((await row(w)).retry_at, step).toBeNull();
      } else if (step === 'W asked before A') await pg`UPDATE volume_mounts SET created_at = ${(await row(a)).created_at}::timestamptz - interval '1 second' WHERE sandbox_id = ${w}`;
      else if (step === 'and had it then') await pg`UPDATE volume_mounts SET mounted_commit_id = ${work.head} WHERE sandbox_id = ${w}`;
      else if (step === 'A is lost') {
        await gone(a);
        await pg`UPDATE volume_mounts SET host_id = ${lost}, state = 'mounted' WHERE sandbox_id = ${a}`;
        expect(await endSoleMountsOnLostHosts(10 * 60_000, sql`h.id = ${lost}`), step).toBe(1);
        await pass('2 minutes');
      } else if (step === 'W gets it') {
        await pg`UPDATE volume_mounts SET retry_at = now() WHERE sandbox_id = ${w}`;
        await retryHeldMounts(); // another test's mount may be due as well
        expect((await row(w)).retry_at, step).toBeNull();
      } else if (step === 'its host fails W') {
        expect(await holdAfterHostFailure((await row(w)).id, { code: 'attach_failed' }), step).toBe(true);
      } else if (step === 'W leaves') await left(w);
      else if (step === 'A saves') await save(a);
      else if (step === 'W\'s row goes') {
        await pass('31 days');
        await pg`UPDATE volume_mounts SET last_commit_at = now() - interval '1 day' WHERE sandbox_id = ${a}`;
        await runRetention(Date.now(), async () => 0);
        expect([await row(w), !!(await row(a))], step).toEqual([undefined, true]);
      } else if (step === 'the volume becomes a shared one') { // as driveToShared.ts flips it
        await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${work.id}`;
        await pg`UPDATE volume_mounts SET share_requested = 'node', share_effective = 'node' WHERE volume_id = ${work.id} AND unmounted_at IS NULL`;
      }
    }
    return save(a);
  };
  try {
    await pg`UPDATE hosts SET metadata = metadata || '{"sharedfsV": 2}'::jsonb WHERE id = ${HOST}`;
    const got: Record<string, string> = {}, want: Record<string, string> = {};
    for (const [steps, how] of [
      [['A', 'A is lost'], 'landed'],
      [['A', 'W waits', 'A is lost'], 'landed'],
      [['A', 'W waits', 'A is lost', 'W leaves'], 'landed'],
      [['A', 'W waits', 'A is lost', 'W gets it'], 'kept'],
      [['A', 'W waits', 'A is lost', 'W gets it', 'W leaves'], 'kept'],
      [['A', 'W waits', 'A is lost', 'W gets it', 'its host fails W'], 'kept'],
      [['A', 'W waits', 'A is lost', 'W gets it', 'W leaves', 'A saves', 'W\'s row goes'], 'kept'],
      [['A', 'W waits', 'W asked before A', 'A is lost'], 'landed'],
      [['A', 'W waits', 'W asked before A', 'and had it then', 'A is lost'], 'landed'],
      [['A', 'W waits', 'W asked before A', 'A is lost', 'W gets it', 'W leaves'], 'kept'],
      [['A', 'W waits', 'A is lost', 'W gets it', 'W asked before A'], 'kept'],
      [['A', 'A is lost', 'the volume becomes a shared one'], 'kept'],
      [['W waits', 'A', 'A is lost'], 'landed'],
      [['W waits', 'A', 'A is lost', 'W gets it'], 'kept'],
      [['W waits', 'A', 'A is lost', 'W gets it', 'W leaves'], 'kept'],
      [['W waits', 'A', 'A is lost', 'W gets it', 'its host fails W'], 'kept'],
      [['W waits', 'A', 'A is lost', 'W gets it', 'W leaves', 'A saves', 'W\'s row goes'], 'kept'],
      [['W has it', 'its host fails W', 'A', 'A is lost'], 'landed'],
      [['A', 'W waits', 'A is lost', 'the volume becomes a shared one', 'W gets it', 'W leaves'], 'kept'],
      [['A', 'W waits', 'A is lost', 'the volume becomes a shared one', 'W gets it', 'its host fails W'], 'kept'],
    ] as Array<[string[], string]>) {
      const story = steps.join(', ');
      __resetBucketsForTest(); // more creates than the route takes from one address at once
      got[story] = await run(steps);
      want[story] = how;
    }
    expect(got).toEqual(want);
  } finally {
    await pg`UPDATE hosts SET metadata = metadata - 'sharedfsV' WHERE id = ${HOST}`;
    await pg`UPDATE volume_mounts SET host_id = ${HOST} WHERE host_id = ${lost}`;
    await pg`DELETE FROM hosts WHERE id = ${lost}`;
  }
}, 60_000);

dbTest('no copy of a template sandbox\'s session is paired with its exclusive volume: snapshot, restores, clone, fork and migrate refuse', async () => {
  const { T } = await templateBox('running', 'mounted');
  auth = keyAuth(null);
  for (const path of ['snapshot', 'restore', 'restore-from-backup', 'clone', 'fork']) {
    const r = await post(`/v1/sandboxes/${T}/${path}`, {});
    expect([r.status, r.body?.code], `${path}: ${JSON.stringify(r.body)}`).toEqual([409, 'exclusive_volume']);
  }
  auth = { role: 'admin', orgId: ORG, userId: null, scopes: null };
  try {
    const r = await post(`/v1/sandboxes/${T}/migrate`, { target_host_id: HOST });
    expect([r.status, r.body?.code], JSON.stringify(r.body)).toEqual([409, 'exclusive_volume']);
  } finally {
    auth = keyAuth(null);
  }
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${T}`)[0]!.state).toBe('running');
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${T}`)[0]!.n).toBe(0);
});

dbTest('a start of a template sandbox refuses while its last writes are unsaved, or when its volume moved, and gives the claim back', async () => {
  auth = keyAuth(null);
  const unsaved = await templateBox('stopped', 'unflushed');
  await pg`UPDATE volume_mounts SET error = 'tree_too_large: walk budget', dirty_bytes = 3000000000 WHERE id = ${unsaved.workMount}`;
  let r = await post(`/v1/sandboxes/${unsaved.T}/start`);
  expect([r.status, r.body?.code, r.body?.retry_after, r.body?.mount_id], JSON.stringify(r.body)).toEqual([409, 'exclusive_volume_unsaved', 60, unsaved.workMount]);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${unsaved.T}`)[0]!.state).toBe('stopped');

  const moved = await templateBox('stopped', 'parked');
  const c = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, parent_id)
           VALUES (${c}, ${moved.work.id}, ${ORG}, 2, true, 'restore', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true, ${moved.work.head})`;
  await pg`UPDATE volumes SET head_commit_id = ${c}, commit_seq = 2 WHERE id = ${moved.work.id}`;
  for (const path of ['start', 'resume']) {
    r = await post(`/v1/sandboxes/${moved.T}/${path}`);
    expect([r.status, r.body?.code, r.body?.head_commit_id], `${path}: ${JSON.stringify(r.body)}`).toEqual([409, 'exclusive_volume_moved', c]);
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${moved.T}`)[0]!.state).toBe('stopped');
  }
  const [m] = await pg`SELECT generation, state FROM volume_mounts WHERE id = ${moved.workMount}`;
  expect([m!.generation, m!.state]).toEqual([1, 'parked']);
});
