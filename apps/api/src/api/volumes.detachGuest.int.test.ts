// A detach whose guest unmount the host could not run (the guest did not
// answer) changed nothing. The host now answers guest_unavailable
// (host-agent vol_attach.go volCmdUnmount): the mount goes back to mounted and
// the caller's retry sends a new detach, which goes through.
//
// Prod 2026-11-05, Kortix /drives/me: the host answered commit_failed for the
// same failure, the control plane parked the mount as unflushed, and every
// retry answered 503 commit_failed without sending anything: the detach could
// never finish while the disk stayed attached. The second test pins that
// contrast, so a change to either half shows here.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newVolumeId } from '../vol/paths';
import { onVolCommandComplete } from '../vol/hostApi';
import { sandboxVolumesRoute } from './volumes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);
let ORG = '', hostId = '', tpl = '', volId = '', volName = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);

const attach = (sbx: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const detach = (sbx: string, path: string) => app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(path)}`, { method: 'DELETE' });

// The stand-in host: completes every volume.mount; fails the next volume.unmount
// with `unmountFailure` (then clears it) and completes later ones. Each
// completion goes through onVolCommandComplete, as the real one does.
let hostRunning = true;
type Failure = { code: string; message: string };
let unmountFailure = null as Failure | null;
let completionLagMs = 0;
const hostLoop = (async () => {
  while (hostRunning) {
    if (DB_READY && hostId) {
      const mounts = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                              WHERE host_id = ${hostId} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
      for (const r of mounts) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id} AND state = 'pending'`;
      const unmounts = await pg`SELECT id, sandbox_id, payload FROM host_commands
                                 WHERE host_id = ${hostId} AND op = 'volume.unmount' AND status = 'pending'` as any[];
      for (const u of unmounts) {
        const fail: Failure | null = unmountFailure as Failure | null;
        unmountFailure = null;
        const body = fail
          ? { status: 'failed' as const, result: { code: fail.code, retryable: true }, errorMessage: fail.message }
          : { status: 'done' as const, result: { finalCommit: null } };
        await pg`UPDATE host_commands SET status = ${body.status}, result = ${pg.json(body.result)},
                   error_message = ${fail?.message ?? null}, finished_at = now() WHERE id = ${u.id}`;
        // Prod's order, made wide: the command reads finished well before its completion moves the
        // mount row (hosts.ts runs onVolCommandComplete after the commit, unawaited, for an unmount).
        await Bun.sleep(completionLagMs);
        await onVolCommandComplete({ id: u.id, op: 'volume.unmount', hostId, sandboxId: u.sandbox_id, payload: u.payload }, body, null);
      }
    }
    await Bun.sleep(30);
  }
})();

async function mountedSandbox(path: string): Promise<{ sbx: string; mountId: string }> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(sbx);
  const r = await attach(sbx, { mount_path: path, volume: volName });
  expect(r.status, await r.clone().text()).toBe(201);
  return { sbx, mountId: ((await r.json()) as any).id };
}
const mountRow = async (id: string) => (await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0] as { state: string; unmounted_at: Date | null };
const unmountsOf = async (sbx: string) => (await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.unmount'`)[0].n as number;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId(); volName = volId.toLowerCase();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${ORG}, ${volName}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volId}`;
});

afterAll(async () => {
  hostRunning = false;
  await hostLoop;
  if (!DB_READY) return;
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

// A conversion closes the folder under every running mount
// (vol/driveToShared.ts seal), and nobody opens it when a Disk comes off.
dbTest('a Disk that was mounted during a conversion comes off with the command that opens its folder', async () => {
  const boxes: Record<string, string> = {};
  const mount = async (path: string) => { boxes[path] = (await mountedSandbox(path)).sbx; };
  const note = async (path: string) => {
    const r = await detach(boxes[path]!, path);
    expect(r.status, await r.clone().text()).toBe(200);
    return ((await r.json()) as any).note;
  };
  for (const path of ['/drives/before', '/drives/during', '/drives/running', '/drives/stopped']) await mount(path);
  expect(await note('/drives/before')).toBeUndefined();
  await pg`INSERT INTO volume_convert_runs (volume_id, id, org_id, target, state) VALUES (${volId}, ${`vcr_${volId}`}, ${ORG}, 'shared', 'running')`;
  expect(await note('/drives/during')).toContain('chattr -i /drives/during');
  await pg`UPDATE volume_convert_runs SET state = 'done', result = 'busy', finished_at = now() WHERE volume_id = ${volId}`;
  expect(await note('/drives/running')).toContain('chattr -i /drives/running');
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${boxes['/drives/stopped']!}`;
  expect(await note('/drives/stopped')).toContain('chattr -i /drives/stopped');
  // As one word of a shell, whatever the path holds.
  const odd = "/drives/it's;$(id)";
  boxes[odd] = (await mountedSandbox(odd)).sbx;
  await pg`UPDATE volume_mounts SET created_at = now() - interval '1 hour' WHERE mount_path = ${odd}`;
  expect(await note(odd)).toContain(`chattr -i '/drives/it'\\''s;$(id)' (package`);
  await mount('/drives/after');
  expect(await note('/drives/after')).toBeUndefined();
}, 30_000);

dbTest('a detach still running after 20 s names the command too: nothing else does once the mount is gone', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/slow');
  await pg`INSERT INTO volume_convert_runs (volume_id, id, org_id, target, state) VALUES (${volId}, ${`vcr_${volId}`}, ${ORG}, 'shared', 'running')
           ON CONFLICT (volume_id) DO UPDATE SET state = 'running', finished_at = NULL`;
  const silent = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE sandboxes SET host_id = ${silent} WHERE id = ${sbx}`;
  await pg`UPDATE volume_mounts SET host_id = ${silent} WHERE id = ${mountId}`;
  try {
    const r = await detach(sbx, '/drives/slow');
    expect(r.status).toBe(202);
    expect(((await r.json()) as any).note).toContain('chattr -i /drives/slow');
  } finally {
    await pg`UPDATE sandboxes SET host_id = ${hostId} WHERE id = ${sbx}`;
    await pg`UPDATE volume_mounts SET host_id = ${hostId}, state = 'unmounted', unmounted_at = now() WHERE id = ${mountId}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${silent}`;
    await pg`DELETE FROM hosts WHERE id = ${silent}`;
  }
}, 40_000);

dbTest('a detach the guest did not answer stays mounted, and the retry sends it again and goes through', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/me');
  unmountFailure = { code: 'guest_unavailable', message: 'guest unmount: guest vsock unreachable after 3s: EOF; the detach changed nothing' };
  const first = await detach(sbx, '/drives/me');
  expect(first.status).toBe(503);
  expect(((await first.json()) as any).code).toBe('guest_unavailable');
  expect((await mountRow(mountId)).state).toBe('mounted');

  const again = await detach(sbx, '/drives/me');
  expect(again.status, await again.clone().text()).toBe(200);
  expect(await unmountsOf(sbx)).toBe(2);
  const row = await mountRow(mountId);
  expect(row.state).toBe('unmounted');
  expect(row.unmounted_at).not.toBeNull();
}, 30_000);

dbTest('the same failure answered as commit_failed parks the mount, and the retry sends nothing', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/parked');
  unmountFailure = { code: 'commit_failed', message: 'guest vsock unreachable after 3s: EOF' };
  completionLagMs = 300;   // the 503 must wait for the parking, not race it
  try {
    expect((await detach(sbx, '/drives/parked')).status).toBe(503);
  } finally {
    completionLagMs = 0;
  }
  expect((await mountRow(mountId)).state).toBe('unflushed');
  const again = await detach(sbx, '/drives/parked');
  expect(again.status).toBe(503);
  expect(((await again.json()) as any).code).toBe('commit_failed');
  expect(await unmountsOf(sbx)).toBe(1);
}, 30_000);
