// A sandbox.delete whose host closed a mount unflushed: the overlay stays and
// keeps committing through the merge path. The delete's completion names such
// mounts (volUnflushed), so the row stays unflushed even when the host's
// one-shot unflushed report was lost; ended, it kept a stale dirty_bytes and
// nothing pinned the base its data still drains against.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from '../api/hosts';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostA = '';
let hostB = '';
let templateId = '';
const vols: string[] = [];
const sbxs: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, {});
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM host_events WHERE host_id IN (${hostA}, ${hostB})`;
  for (const s of sbxs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

async function mount(vid: string, base: string, sbx: string, o: { host?: string; generation?: number; state?: string; dirty?: number; endedAgo?: string } = {}) {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state, dirty_bytes, unmounted_at)
           VALUES (${id}, ${vid}, ${orgId}, ${sbx}, ${o.host ?? hostA}, ${'/m/' + id}, '', false, ${o.generation ?? 2}, ${base}, ${base},
             ${o.state ?? 'mounted'}, ${o.dirty ?? 0}, ${o.endedAgo ? pg`now() - ${o.endedAgo}::interval` : null})`;
  return id;
}

async function sandbox() {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state: 'deleting' });
  sbxs.push(sbx);
  return sbx;
}

async function deleteCompletes(sbx: string, result: unknown) {
  const { onVolCommandComplete } = await import('./hostApi');
  await onVolCommandComplete({ id: 'cmd_' + sbx, op: 'sandbox.delete', hostId: hostA, sandboxId: sbx, payload: { sandboxId: sbx } },
    { status: 'done', result }, { sandboxId: sbx, state: 'deleted' });
}

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: hostA, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);
const complete = (body: unknown) => app.request(`/${hostA}/commands/complete`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const row = async (id: string) => (await pg`SELECT state, dirty_bytes::int AS dirty, error, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0];

dbTest('a delete completion that names an unflushed mount leaves its row unflushed; the others end', async () => {
  const v = await volume();
  const sbx = await sandbox();
  // The host's unflushed report never landed: the row still says mounted.
  const dirty = await mount(v.id, v.head, sbx);
  const clean = await mount(v.id, v.head, sbx);
  await deleteCompletes(sbx, { volUnflushed: [{ mountId: dirty, generation: 2, sandboxId: sbx, dirtyBytes: 5 << 20, pendingJobs: 0, closed: true, error: 'final commit failed; retrying' }] });
  const d = await row(dirty);
  expect(d.state).toBe('unflushed');
  expect(d.dirty).toBe(5 << 20);
  expect(d.error).toBe('final commit failed; retrying');
  expect(d.unmounted_at).toBeNull();
  const c = await row(clean);
  expect(c.state).toBe('unmounted');
  expect(c.unmounted_at).not.toBeNull();
});

dbTest('an entry of another generation or host, or a completion without volUnflushed, changes nothing', async () => {
  const v = await volume();
  const sbx = await sandbox();
  const newerGen = await mount(v.id, v.head, sbx, { generation: 3 });
  const otherHost = await mount(v.id, v.head, sbx, { host: hostB });
  await deleteCompletes(sbx, { volUnflushed: [
    { mountId: newerGen, generation: 2, dirtyBytes: 1, closed: true },
    { mountId: otherHost, generation: 2, dirtyBytes: 1, closed: true },
  ] });
  for (const id of [newerGen, otherHost]) expect((await row(id)).state).toBe('unmounted');

  // A host that predates volUnflushed: the delete ends every row but an
  // unflushed one, exactly as before.
  const sbx2 = await sandbox();
  const plain = await mount(v.id, v.head, sbx2, { dirty: 7 });
  const reported = await mount(v.id, v.head, sbx2, { state: 'unflushed', dirty: 9 });
  await deleteCompletes(sbx2, null);
  expect(await row(plain)).toMatchObject({ state: 'unmounted', dirty: 7 });
  expect(await row(reported)).toMatchObject({ state: 'unflushed', dirty: 9, unmounted_at: null });
});

dbTest('retention pins the commits of a recently ended row that still counts dirty bytes', async () => {
  const { pinnedCommitIds } = await import('./gc');
  const v = await volume();
  const sbx = await sandbox();
  const fresh = newCommitId();
  const old = newCommitId();
  const clean = newCommitId();
  for (const c of [fresh, old, clean]) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${c}, ${v.id}, ${orgId}, null, false, 'side', 'system', ${sha('3')}, ${sha('4')}, 1, true)`;
  }
  await mount(v.id, fresh, sbx, { state: 'unmounted', dirty: 1 << 20, endedAgo: '1 day' });
  await mount(v.id, old, sbx, { state: 'unmounted', dirty: 1 << 20, endedAgo: '20 days' });
  await mount(v.id, clean, sbx, { state: 'unmounted', dirty: 0, endedAgo: '1 day' });
  const pins = await pinnedCommitIds(v.id);
  expect(pins.has(fresh)).toBe(true);
  expect(pins.has(old)).toBe(false);
  expect(pins.has(clean)).toBe(false);
});

dbTest('through the completion endpoint: a delete in flight and one the CP already timed out', async () => {
  const v = await volume();
  const sbx = await sandbox();
  const m = await mount(v.id, v.head, sbx);
  const cmd = await makeHostCommand(pg, { hostId: hostA, sandboxId: sbx }, { op: 'sandbox.delete', status: 'in_progress' });
  const res = await complete({ commandId: cmd, status: 'done', result: { volUnflushed: [{ mountId: m, generation: 2, dirtyBytes: 4096, closed: true }] },
    sandboxStateUpdate: { sandboxId: sbx, state: 'deleted' } });
  expect(res.status).toBe(200);
  // The mount effects run after the response, off the request.
  for (let i = 0; i < 50 && (await row(m)).state === 'mounted'; i++) await Bun.sleep(20);
  expect(await row(m)).toMatchObject({ state: 'unflushed', dirty: 4096, unmounted_at: null });

  // Timed out by the CP before the host finished: the late completion is a
  // duplicate, but the mounts it left unflushed still are.
  const sbx2 = await sandbox();
  const m2 = await mount(v.id, v.head, sbx2);
  const late = await makeHostCommand(pg, { hostId: hostA, sandboxId: sbx2 }, {
    op: 'sandbox.delete', status: 'failed', finishedAt: new Date(Date.now() - 60_000) });
  const res2 = await complete({ commandId: late, status: 'done', result: { volUnflushed: [{ mountId: m2, generation: 2, dirtyBytes: 8192, closed: true }] },
    sandboxStateUpdate: { sandboxId: sbx2, state: 'deleted' } });
  expect(res2.status).toBe(200);
  expect(await row(m2)).toMatchObject({ state: 'unflushed', dirty: 8192, unmounted_at: null });
});

dbTest('the deleted-sandboxes reaper waits for a delete still queued or running', async () => {
  const { reapDeletedSandboxMounts } = await import('./gc');
  const v = await volume();
  const gone = async () => {
    const s = await sandbox();
    await pg`UPDATE sandboxes SET deleted_at = now() - interval '20 minutes' WHERE id = ${s}`;
    return s;
  };
  // Held behind a backup: the delete has not run yet, its completion will
  // name the mount it leaves unflushed.
  const held = await gone();
  const heldMount = await mount(v.id, v.head, held, { dirty: 3 });
  await makeHostCommand(pg, { hostId: hostA, sandboxId: held }, { op: 'sandbox.delete', status: 'in_progress' });
  // Nothing will complete these: a finished delete, and one queued to a host
  // that never polled again.
  const done = await gone();
  const doneMount = await mount(v.id, v.head, done);
  await makeHostCommand(pg, { hostId: hostA, sandboxId: done }, { op: 'sandbox.delete', status: 'failed', finishedAt: new Date() });
  const stale = await gone();
  const staleMount = await mount(v.id, v.head, stale);
  await makeHostCommand(pg, { hostId: hostA, sandboxId: stale }, { op: 'sandbox.delete', status: 'pending', createdAt: new Date(Date.now() - 2 * 3600_000) });

  await reapDeletedSandboxMounts();
  expect(await row(heldMount)).toMatchObject({ state: 'mounted', unmounted_at: null });
  for (const id of [doneMount, staleMount]) expect((await row(id)).state).toBe('unmounted');

  await deleteCompletes(held, { volUnflushed: [{ mountId: heldMount, generation: 2, dirtyBytes: 4096, closed: true }] });
  expect(await row(heldMount)).toMatchObject({ state: 'unflushed', dirty: 4096, unmounted_at: null });
});

dbTest('the deleted-sandboxes reaper reads recent deletes each minute and every delete in its hourly pass', async () => {
  const { reapDeletedSandboxMounts } = await import('./gc');
  const v = await volume();
  const deletedAgo = async (ago: string) => {
    const s = await sandbox();
    await pg`UPDATE sandboxes SET deleted_at = now() - ${ago}::interval WHERE id = ${s}`;
    return mount(v.id, v.head, s);
  };
  const recent = await deletedAgo('20 minutes');
  const old = await deletedAgo('5 hours');
  const fresh = await deletedAgo('2 minutes');
  await reapDeletedSandboxMounts({ full: false });
  expect((await row(recent)).state).toBe('unmounted');
  expect((await row(old)).unmounted_at).toBeNull();
  await reapDeletedSandboxMounts({ full: true });
  expect((await row(old)).state).toBe('unmounted');
  expect((await row(fresh)).unmounted_at).toBeNull();
});
