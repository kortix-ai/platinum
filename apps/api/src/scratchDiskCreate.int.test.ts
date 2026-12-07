// Scratch disks through the real create and fork handlers: a create with
// scratch_gb writes the row on its host and its sandbox.create carries
// `scratch: {sizeGb}`; a fork of a box with one asks for the same size, copied
// from the source (`scratch.from`) and placed on the source's host. Refused
// without root_volume and while the flag is off.
//
// Real Postgres, the real handlers; the only stub is forkRootVolume's S3 copy.
// mock.module is process-global in bun; CI runs this file on its own.

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from './test/factories';
import { newCommitId, newVolumeId } from './vol/paths';
import { objectStorageForFile } from './test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let forkResult: { id: string } | null = null;
const actualRootVolume = { ...(await import('./vol/rootVolume')) };
mock.module('./vol/rootVolume', () => ({
  ...actualRootVolume,
  forkRootVolume: async () => {
    if (!forkResult) throw new Error('forkRootVolume stub: no volume prepared');
    return forkResult;
  },
}));

const { sandboxesRoute } = await import('./api/sandboxes');
const { K, setConfig, resetConfig, loadConfig } = await import('./config');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const vols: string[] = [];

let auth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const keyAuth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_scratchcreate', userId: null, scopes: null });

async function rootVolume(): Promise<{ id: string; name: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 2, 1, '/')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name: id.toLowerCase() };
}

async function create(body: Record<string, unknown>) {
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: TPL, ...body }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const createPayload = async (sandbox: string) => (await pg`
  SELECT host_id, payload FROM host_commands WHERE sandbox_id = ${sandbox} AND op = 'sandbox.create' ORDER BY created_at DESC LIMIT 1`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 2048, last_heartbeat = now(),
                            metadata = ${pg.json({ cpu_used_pct: 1, volChunkV: 1 })},
                            vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true } }, 'int-test');
  await loadConfig();
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await resetConfig(K.ORG_OVERRIDES, 'int-test');
    const sbx = (await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id);
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    }
    for (const s of sbx) {
      await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    }
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
    await pg`DELETE FROM sandbox_scratch_disks WHERE org_id = ${ORG}`;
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

dbTest('scratch_gb is refused while the flag is off and without root_volume, and creates nothing', async () => {
  auth = keyAuth();
  const before = Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
  const off = await create({ root_volume: { volume: (await rootVolume()).name }, scratch_gb: 20 });
  expect(off.status, JSON.stringify(off.body)).toBe(404);
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, scratchDisk: true } }, 'int-test');
  await loadConfig();
  const noRoot = await create({ scratch_gb: 20 });
  expect(noRoot.status, JSON.stringify(noRoot.body)).toBe(400);
  expect(noRoot.body.error).toContain('root_volume');
  expect(Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n)).toBe(before);
});

dbTest('a create with scratch_gb records the disk on its host and its sandbox.create carries it; a fork copies it from the source', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, scratchDisk: true } }, 'int-test');
  await loadConfig();
  auth = keyAuth();
  const r = await create({ root_volume: { volume: (await rootVolume()).name }, scratch_gb: 64 });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const id = r.body.id as string;
  const [row] = await pg`SELECT size_gb, host_id, state FROM sandbox_scratch_disks WHERE id = ${id}`;
  expect(row).toMatchObject({ size_gb: 64, host_id: HOST, state: 'pending' });
  const cmd = await createPayload(id);
  expect(cmd.host_id).toBe(HOST);
  expect(cmd.payload.scratch).toEqual({ sizeGb: 64 });

  // The GET shows it.
  const got = await app.request(`/v1/sandboxes/${id}`);
  const body = await got.json() as any;
  expect(body.scratch_disk).toMatchObject({ size_gb: 64, host_id: HOST, state: 'pending', allocated_bytes: 0 });

  // A fork: same size, copied from the source on the source's host.
  // region: the test host's 'test-dc' is no public region a create may name.
  await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now(), region = NULL WHERE id = ${id}`;
  const forkVol = await rootVolume();
  forkResult = { id: forkVol.id };
  try {
    const f = await app.request(`/v1/sandboxes/${id}/fork`, { method: 'POST' });
    const fb = await f.json() as any;
    expect(f.status, JSON.stringify(fb)).toBe(201);
    const fcmd = await createPayload(fb.id);
    expect(fcmd.host_id).toBe(HOST);
    expect(fcmd.payload.scratch).toEqual({ sizeGb: 64, from: id });
    const [frow] = await pg`SELECT size_gb, host_id, state FROM sandbox_scratch_disks WHERE id = ${fb.id}`;
    expect(frow).toMatchObject({ size_gb: 64, host_id: HOST, state: 'pending' });
  } finally {
    forkResult = null;
  }
});

dbTest('a sandbox without a scratch disk reads scratch_disk: null and its boot carries no scratch', async () => {
  auth = keyAuth();
  const r = await create({ root_volume: { volume: (await rootVolume()).name } });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  expect((await createPayload(r.body.id)).payload.scratch).toBeUndefined();
  const got = await (await app.request(`/v1/sandboxes/${r.body.id}`)).json() as any;
  expect(got.scratch_disk).toBeNull();
});
