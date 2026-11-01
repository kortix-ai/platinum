// A detach that lands while its hot attach is still opening on the host. The
// host's attach goes slow (a daemon open of tens of seconds), the detach's
// unmount finds nothing to unmount there and ends the row, and only then does
// the attach finish and report done: the disk is in the guest, and the CP
// thinks the mount is detached. The late completion must take it out again.
//
// Drives the real attach and detach routes and the real host command
// endpoints against real Postgres; a stand-in host agent polls, claims and
// completes in the order above.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { sandboxVolumesRoute } from './volumes';
import { hostsRoute } from './hosts';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let ORG = '', HOST = '', TPL = '', VOL = '', VNAME = '', HEAD = '';
const sbxIds: string[] = [];
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/internal/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] }
    : { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/internal/hosts', hostsRoute);
const req = (method: string, path: string, body?: unknown) => app.request(path, {
  method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});
const complete = (commandId: string, result: unknown) =>
  req('POST', `/internal/hosts/${HOST}/commands/complete`, { commandId, status: 'done', errorMessage: '', result });

// The stand-in host: an attach is held (its open is slow); an unmount finds
// nothing of the mount yet and answers at once, as the agent does.
const held: any[] = [];
const unmounts: any[] = [];
let running = true;
const hostLoop = (async () => {
  while (running) {
    if (!DB_READY || !HOST) { await Bun.sleep(30); continue; }
    const cmds = (await (await req('POST', `/internal/hosts/${HOST}/commands/poll?max=4&wait_ms=200`)).json().catch(() => [])) as any[];
    for (const c of Array.isArray(cmds) ? cmds : []) {
      if (c.op === 'volume.mount') held.push(c);
      if (c.op === 'volume.unmount') {
        unmounts.push(c);
        await complete(c.id, { finalCommit: null });
      }
    }
  }
})();

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of FLAGS) await setConfig(k, true, 'volumes.lateAttach.int');
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  VOL = newVolumeId(); VNAME = VOL.toLowerCase(); HEAD = newCommitId();
  const host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${host}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VNAME}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${host}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${HEAD}, ${VOL}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${HEAD} WHERE id = ${VOL}`;
  HOST = host;
});

afterAll(async () => {
  running = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'volumes.lateAttach.int')`;
  await pg.end();
});

async function until<T>(what: string, f: () => T | undefined | null | Promise<T | undefined | null>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

dbTest('an attach that finishes after its detach ended the mount is unmounted again, its writes discarded', async () => {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  sbxIds.push(sbx);
  const attaching = req('POST', `/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`, { volume: VNAME });
  // 1. The host claims the attach and is still opening it.
  const mount = await until('the attach to reach the host', () => held.find((c) => c.sandboxId === sbx || c.payload?.sandboxId === sbx));
  const mountId = mount.payload.mount.mountId;
  // 2. The detach: the host finds nothing to unmount and the row ends.
  const detached = await req('DELETE', `/v1/sandboxes/${sbx}/volumes/${mountId}`);
  expect(detached.status).toBe(200);
  // (The unmount's completion ends the row just after the command itself.)
  const ended = await until('the detach to end the row', async () =>
    (await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${mountId} AND unmounted_at IS NOT NULL`)[0]);
  expect(ended.state).toBe('unmounted');
  const firstUnmounts = unmounts.filter((c) => c.payload.mountId === mountId).length;
  expect(firstUnmounts).toBe(1);
  // 3. The attach finishes anyway: the disk is in the guest.
  const m = mount.payload.mount;
  await complete(mount.id, { mountId, guestDevice: '/dev/vdb', generation: m.generation, mountedCommitId: m.commit.commitId, deviceId: `vol${m.generation}`, serial: 'pv-late' });
  await attaching;
  // The CP takes it out again, discarding what the guest wrote meanwhile,
  // and the row stays ended.
  const again = await until('an unmount of the late attach', () => unmounts.filter((c) => c.payload.mountId === mountId)[firstUnmounts]);
  expect(again.payload).toMatchObject({ sandboxId: sbx, mountId, commit: false });
  const [after] = await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${mountId}`;
  expect(after.state).toBe('unmounted');
  expect(after.unmounted_at).not.toBeNull();
}, 30_000);
