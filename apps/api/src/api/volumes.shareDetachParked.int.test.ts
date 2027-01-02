// A detach of a shared-volume attachment while its row is still parked from
// the sandbox's last stop. The start hands the share to the guest without
// re-pointing the row (vol/mounts.ts sharedfsBootEntry), so the row stays
// parked until the host reports it mounted, a few seconds after the start.
//
// Prod 2026-11-24, Kortix /drives/me on node-1: the client detached 1 s into a
// memory resume. The detach took the parked row for one no guest had and
// ended it without a host command. The guest kept the share, refused every
// new attach at the path (15 failed), and the host's client, which the
// control plane no longer vouched for, lost its credential 10 minutes later:
// the mount was dead in a running sandbox. The first test is that sequence.
// The other two pin the parked rows a detach still ends at once: a stopped
// sandbox's, and one its host was never handed.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newVolumeId } from '../vol/paths';
import { onVolCommandComplete } from '../vol/hostApi';
import { reportMount } from '../vol/mounts';
import { sandboxVolumesRoute } from './volumes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
let ORG = '', sfsHost = '', plainHost = '', tpl = '', volId = '';
const sbxIds: string[] = [];
const hostIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
const detach = (sbx: string, path: string) => app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(path)}`, { method: 'DELETE' });

// The stand-in host: before it runs a share detach it reports the share
// mounted (the post-resume report that lands after the detach was sent), then
// completes the detach through onVolCommandComplete, as the real one does.
let hostRunning = true;
const hostLoop = (async () => {
  while (hostRunning) {
    if (DB_READY && sfsHost) {
      const cmds = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb, finished_at = now()
                            WHERE host_id = ANY(${hostIds}::text[]) AND op = 'volume.share.detach' AND status = 'pending'
                            RETURNING id, host_id, sandbox_id, payload` as any[];
      for (const c of cmds) {
        await reportMount(c.host_id, c.payload.attachmentId, { state: 'mounted' });
        await onVolCommandComplete({ id: c.id, op: 'volume.share.detach', hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, { status: 'done', result: {} }, null);
      }
    }
    await Bun.sleep(30);
  }
})();

/** A sandbox on host in state, with a parked share of the shared volume at path (what a stop leaves). */
async function parkedShare(host: string, state: string, path: string, required = true): Promise<{ sbx: string; mountId: string }> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state });
  sbxIds.push(sbx);
  const mountId = `vm_${crypto.randomUUID().replace(/-/g, '').slice(0, 26)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state,
             share_requested, share_effective, required)
           VALUES (${mountId}, ${volId}, ${ORG}, ${sbx}, ${host}, ${path}, '', false, 1, 'parked', 'node', 'node', ${required})`;
  return { sbx, mountId };
}
const mountRow = async (id: string) => (await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0] as { state: string; unmounted_at: Date | null };
const shareDetaches = async (sbx: string) => await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.share.detach'` as Array<{ payload: any }>;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  sfsHost = await makeHost(pg, { state: 'ready' });
  plainHost = await makeHost(pg, { state: 'ready' });
  hostIds.push(sfsHost, plainHost);
  // the host runs the shared-volume client (hostSharedfsV); the other does not
  await pg`UPDATE hosts SET metadata = coalesce(metadata, '{}'::jsonb) || '{"sharedfsV": 1}'::jsonb WHERE id = ${sfsHost}`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, type, driver, org_id, size_gb, state, name, fs_type)
           VALUES (${volId}, 'vol', 'vold', ${ORG}, 1, 'available', ${volId.toLowerCase()}, 'sharedfs')`;
});

afterAll(async () => {
  hostRunning = false;
  await hostLoop;
  if (!DB_READY) return;
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds}::text[])`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a detach of a running sandbox\'s parked share sends the host its share detach, and a late mounted report does not keep the row', async () => {
  const { sbx, mountId } = await parkedShare(sfsHost, 'running', '/drives/me');
  const res = await detach(sbx, '/drives/me');
  expect(res.status, await res.clone().text()).toBe(200);
  const cmds = await shareDetaches(sbx);
  expect(cmds).toHaveLength(1);
  expect(cmds[0]!.payload).toMatchObject({ sandboxId: sbx, attachmentId: mountId, mountPath: '/drives/me' });
  // The guest agent opened the folder as it took the share off.
  expect(await res.json()).toEqual({ commit: null });
  const row = await mountRow(mountId);
  expect(row.state).toBe('unmounted');
  expect(row.unmounted_at).not.toBeNull();
}, 30_000);

dbTest('a second detach of a share waits for the one that runs, whatever it says about its changes: a share saves none', async () => {
  const { sbx, mountId } = await parkedShare(sfsHost, 'running', '/drives/twice');
  let all!: Promise<Response[]>;
  await pg.begin(async (tx: any) => {
    await tx`SELECT 1 FROM volume_mounts WHERE id = ${mountId} FOR UPDATE`;
    all = Promise.all(['', '?commit=false', '?commit=false'].map((q) => app.request(`/v1/sandboxes/${sbx}/volumes/${mountId}${q}`, { method: 'DELETE' })));
    while ((await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%volume_mounts%'`).length < 3) await Bun.sleep(10);
  });
  expect((await all).map((r) => r.status)).toEqual([200, 200, 200]);
  expect(await shareDetaches(sbx)).toHaveLength(1);
  expect((await mountRow(mountId)).state).toBe('unmounted');

  // One that is over, on a mount that was not told (the control plane ended in between), ends it.
  const over = await parkedShare(sfsHost, 'running', '/drives/over');
  const cmd = `cmd_over_${over.mountId}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at)
           VALUES (${cmd}, ${sfsHost}, ${over.sbx}, 'volume.share.detach', ${pg.json({ sandboxId: over.sbx, attachmentId: over.mountId, mountPath: '/drives/over' })}, 'done', now())`;
  await pg`UPDATE volume_mounts SET state = 'unmounting', command_id = ${cmd} WHERE id = ${over.mountId}`;
  expect((await detach(over.sbx, '/drives/over')).status).toBe(200);
  expect([(await mountRow(over.mountId)).state, (await shareDetaches(over.sbx)).length]).toEqual(['unmounted', 1]);
}, 30_000);

dbTest('a stopped sandbox\'s parked share ends at once: no guest has it', async () => {
  const { sbx, mountId } = await parkedShare(sfsHost, 'stopped', '/drives/stopped');
  const res = await detach(sbx, '/drives/stopped');
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await shareDetaches(sbx)).toHaveLength(0);
  expect((await mountRow(mountId)).state).toBe('unmounted');
  // No guest agent opened its folder either.
  expect(((await res.json()) as any).note).toContain('chattr -i /drives/stopped');
}, 30_000);

dbTest('a share that waits for its first mount never closed a folder', async () => {
  const { sbx, mountId } = await parkedShare(sfsHost, 'running', '/drives/waiting', false);
  await pg`UPDATE volume_mounts SET state = 'pending', retry_at = now() + interval '1 hour' WHERE id = ${mountId}`;
  expect(await (await detach(sbx, '/drives/waiting')).json()).toEqual({ commit: null });
}, 30_000);

dbTest('a parked share a host without the shared-volume client was never handed ends at once', async () => {
  // an optional share its boot left out (vol/mounts.ts: no sharedfsV on the host)
  const { sbx, mountId } = await parkedShare(plainHost, 'running', '/drives/optional', false);
  const res = await detach(sbx, '/drives/optional');
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await shareDetaches(sbx)).toHaveLength(0);
  expect((await mountRow(mountId)).state).toBe('unmounted');
}, 30_000);

dbTest('a mount that waits two minutes for its host is given back only once its own detach or pull has ended', async () => {
  const { runReapers } = await import('../vol/gc');
  const { sbx, mountId: leaving } = await parkedShare(sfsHost, 'running', '/drives/slow');
  const { mountId: pulled } = await parkedShare(sfsHost, 'running', '/drives/pulled');
  const detachCmd = `cmd_d_${leaving}`, pullCmd = `cmd_p_${pulled}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status) VALUES
    (${detachCmd}, ${sfsHost}, ${sbx}, 'volume.share.detach', ${pg.json({ sandboxId: sbx, attachmentId: leaving, mountPath: '/drives/slow' })}, 'in_progress'),
    (${pullCmd}, ${sfsHost}, ${sbx}, 'volume.pull', ${pg.json({ sandboxId: sbx, mountId: pulled })}, 'in_progress')`;
  await pg`UPDATE volume_mounts SET state = 'unmounting', command_id = ${detachCmd}, updated_at = now() - interval '3 minutes' WHERE id = ${leaving}`;
  await pg`UPDATE volume_mounts SET state = 'pulling', sandbox_id = ${sbx}, updated_at = now() - interval '3 minutes' WHERE id = ${pulled}`;
  const after = async (ended: string) => {
    await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${ended}`;
    await runReapers();
    return [(await mountRow(leaving)).state, (await mountRow(pulled)).state];
  };
  expect(await after('none')).toEqual(['unmounting', 'pulling']);
  expect(await after(detachCmd)).toEqual(['mounted', 'pulling']);
  expect(await after(pullCmd)).toEqual(['mounted', 'mounted']);
}, 30_000);
