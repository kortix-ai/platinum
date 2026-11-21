// POST /internal/admin/vol/mounts/:id/discard (vol/discardMount.ts): an
// operator drops an unflushed or lost mount generation's local state on its
// host. Real Postgres; owns its fixtures; cleaned after.
//
// Refused without confirm_data_loss=true and a reason, for an attached mount,
// and for one that is not live; queued as one volume.discard to the row's
// host with its generation, audited with what it drops; and once the host ran
// it the row ends as a lost mount does (a live sandbox's row stays lost for
// its next start to remount at head, a deleted sandbox's row ends), fenced to
// that host and generation. A failed run changes nothing.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from '../vol/paths';
import { adminRoute } from './admin';

const pg = intPg();
let orgId = '', hostId = '', otherHost = '', templateId = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId, apiKeyId: null, userId: null });
  await next();
});
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'draining' });
  otherHost = await makeHost(pg, { state: 'draining' });
  templateId = await makeTemplate(pg, {});
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHost})`;
  for (const s of sandboxesMade) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume, a sandbox (deleted when asked) and its mount of it in state on hostId at generation 2. */
async function mount(state: string, opts: { sandboxDeleted?: boolean } = {}) {
  const vid = newVolumeId();
  const head = newCommitId();
  vols.push(vid);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${vid}, ${orgId}, ${vid.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vid}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vid}`;
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  sandboxesMade.push(sbx);
  if (opts.sandboxDeleted) await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sbx}`;
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, last_commit_id, state, dirty_bytes, error)
           VALUES (${id}, ${vid}, ${orgId}, ${sbx}, ${hostId}, '/data', 2, ${head}, ${head}, ${head}, ${state}, 651000000000,
                   'open epoch 2: host disk full')`;
  return { id, vid, head, sbx };
}

const post = (id: string, body: unknown) => app.request(`/a/vol/mounts/${id}/discard`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const row = async (id: string) => (await pg`SELECT state, error, unmounted_at, generation FROM volume_mounts WHERE id = ${id}`)[0]!;

dbTest('a discard is refused without confirm_data_loss and a reason, for an attached mount, and for no live mount', async () => {
  const m = await mount('unflushed');
  for (const body of [{}, { reason: 'host disk full' }, { confirm_data_loss: false, reason: 'host disk full' }, { confirm_data_loss: true }, { confirm_data_loss: true, reason: ' x ' }]) {
    const r = await post(m.id, body);
    expect(r.status).toBe(400);
    expect((await r.json() as any).code).toBe('bad_request');
  }
  const attached = await mount('mounted');
  const r = await post(attached.id, { confirm_data_loss: true, reason: 'host disk full' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('not_discardable');
  expect((await post('vm_nosuchmount', { confirm_data_loss: true, reason: 'host disk full' })).status).toBe(404);
  // Nothing was sent for any of them.
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.discard' AND payload->>'mountId' IN (${m.id}, ${attached.id})`)[0]!.n).toBe(0);
  expect((await row(m.id)).state).toBe('unflushed');
});

dbTest('an unflushed mount is sent to its host to discard, audited with what it drops, and ends lost once the host ran it', async () => {
  const m = await mount('unflushed');
  const r = await post(m.id, { confirm_data_loss: true, reason: 'host disk full; 10 PiB class epoch', wait: false });
  expect(r.status).toBe(202);
  const b = await r.json() as any;
  expect(b).toMatchObject({ mount_id: m.id, volume_id: m.vid, host_id: hostId, generation: 2, state: 'queued' });
  expect(b.data_lost).toContain(`since commit ${m.head}`);
  expect(b.data_lost).toContain('can not be recovered');
  const [cmd] = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands WHERE id = ${b.command_id}`;
  expect(cmd).toMatchObject({ op: 'volume.discard', host_id: hostId, sandbox_id: m.sbx });
  expect(cmd!.payload).toMatchObject({ mountId: m.id, generation: 2, sandboxId: m.sbx, reason: 'host disk full; 10 PiB class epoch' });
  const [audit] = await pg`SELECT action, resource_id, metadata FROM audit_events WHERE org_id = ${orgId} AND action = 'volume.mount.discard' AND resource_id = ${m.id}`;
  expect(audit).toBeDefined();
  expect(audit!.metadata).toMatchObject({ command_id: b.command_id, generation: 2, state: 'unflushed', dirty_bytes: 651000000000, data_lost: b.data_lost });
  // The row is left alone until the host has dropped the state.
  expect((await row(m.id)).state).toBe('unflushed');

  const { onVolCommandComplete } = await import('../vol/hostApi');
  const asCmd = { id: cmd!.id, op: cmd!.op, hostId, sandboxId: m.sbx, payload: cmd!.payload };
  // A failed run (the host refused, e.g. the mount is attached) changes nothing.
  await onVolCommandComplete(asCmd, { status: 'failed', errorMessage: 'mount_attached: detach it', result: { code: 'mount_attached' } }, null);
  expect((await row(m.id)).state).toBe('unflushed');
  await onVolCommandComplete(asCmd, { status: 'done', result: { found: true, loaded: true, generation: 2, droppedBytes: 12288, droppedBlocks: 1, lastCommitId: m.head } }, null);
  const after = await row(m.id);
  // The sandbox lives on: lost, for its next start to remount the volume at head.
  expect(after.state).toBe('lost');
  expect(after.unmounted_at).toBeNull();
  expect(after.error).toContain('discarded by an operator');
  expect(after.error).toContain('12288 unsaved bytes');
});

dbTest('a lost mount of a deleted sandbox ends once discarded; a completion from another host or an older generation is ignored', async () => {
  const m = await mount('lost', { sandboxDeleted: true });
  const r = await post(m.id, { confirm_data_loss: true, reason: 'state could not be loaded', wait: false });
  expect(r.status).toBe(202);
  const b = await r.json() as any;
  const { onVolCommandComplete } = await import('../vol/hostApi');
  const done = { status: 'done' as const, result: { found: false, generation: 2, droppedBytes: 0 } };
  await onVolCommandComplete({ id: b.command_id, op: 'volume.discard', hostId: otherHost, sandboxId: m.sbx, payload: { mountId: m.id, generation: 2 } }, done, null);
  await onVolCommandComplete({ id: b.command_id, op: 'volume.discard', hostId, sandboxId: m.sbx, payload: { mountId: m.id, generation: 1 } }, done, null);
  expect((await row(m.id)).state).toBe('lost');
  expect((await row(m.id)).unmounted_at).toBeNull();
  await onVolCommandComplete({ id: b.command_id, op: 'volume.discard', hostId, sandboxId: m.sbx, payload: { mountId: m.id, generation: 2 } }, done, null);
  const after = await row(m.id);
  expect(after.state).toBe('unmounted');
  expect(after.unmounted_at).not.toBeNull();
  expect(after.error).toContain('the host held nothing of this generation');
});
