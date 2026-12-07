// The `share` attach option on a block volume: accepted and ignored. A "node"
// request makes exactly the private mount it always made, records why it runs
// private (block_private), counts toward the private cap, and takes part in
// attach replay. Drives the real route against real Postgres; a stand-in host
// agent completes each volume.mount command.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig, volLimits } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { sandboxVolumesRoute } from './volumes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);
let ORG = '', hostId = '', tpl = '', volId = '', volName = '', gitVolId = '';
const volIds: string[] = [];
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

let hostRunning = true;
const hostLoop = (async () => {
  while (hostRunning) {
    if (DB_READY && hostId) {
      const done = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                             WHERE host_id = ${hostId} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
      for (const r of done) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id} AND state = 'pending'`;
    }
    await Bun.sleep(30);
  }
})();

async function sandbox(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(id);
  return id;
}
const mountRow = (sbx: string) => pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
const mountPayloads = (sbx: string) => pg`SELECT payload FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.mount' ORDER BY created_at`;

async function makeVolume(syncMode: 'drive' | 'git'): Promise<string> {
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1, ${syncMode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  volIds.push(id);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  // unarchive_refs_v: int files run in parallel and the archive fleet gate reads
  // every ready host; a test host must not look like a lagging one.
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 5, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  volId = await makeVolume('drive'); volName = volId.toLowerCase();
  gitVolId = await makeVolume('git');
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  // Drop the test host so no ready host without the fleet's other
  // capabilities outlives this file.
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('share "node" on a block volume makes the mount it always made, private for block_private', async () => {
  const plain = await sandbox();
  const node = await sandbox();
  const a = await attach(plain, { mount_path: '/data', volume: volName });
  const b = await attach(node, { mount_path: '/data', volume: volName, share: 'node' });
  expect(a.status).toBe(201);
  expect(b.status).toBe(201);
  const ab = await a.json() as any;
  const bb = await b.json() as any;
  expect([ab.share, ab.share_effective, ab.share_fallback_reason]).toEqual(['private', 'private', null]);
  expect([bb.share, bb.share_effective, bb.share_fallback_reason]).toEqual(['node', 'private', 'block_private']);
  const [ra] = await mountRow(plain);
  const [rb] = await mountRow(node);
  // A mount that never asked writes no share column at all.
  expect([ra.share_requested, ra.share_effective, ra.share_fallback_reason, ra.replica_id]).toEqual([null, null, null, null]);
  expect([rb.share_requested, rb.share_effective, rb.share_fallback_reason, rb.replica_id]).toEqual(['node', 'private', 'block_private', null]);
  // The host is told exactly what it is told today: the payloads differ only by ids.
  const strip = (p: any) => JSON.stringify(p, (k, v) => (['mountId', 'sandboxId'].includes(k) ? undefined : v));
  const [pa] = await mountPayloads(plain);
  const [pb] = await mountPayloads(node);
  expect(strip(pb.payload)).toBe(strip(pa.payload));
  expect(JSON.stringify(pb.payload)).not.toContain('share');
  // The list and single-mount reads carry the fields too.
  const list = await (await app.request(`/v1/sandboxes/${node}/volumes`)).json() as any;
  expect(list.mounts[0].share_effective).toBe('private');
  expect(list.mounts[0].share_fallback_reason).toBe('block_private');
});

dbTest('an identical retry replays (200); a different share at the same path is 409 path_exists', async () => {
  const sbx = await sandbox();
  const first = await attach(sbx, { mount_path: '/data', volume: volName, share: 'node' });
  expect(first.status).toBe(201);
  const id = (await first.json() as any).id;
  const again = await attach(sbx, { mount_path: '/data', volume: volName, share: 'node' });
  expect(again.status).toBe(200);
  expect((await again.json() as any).id).toBe(id);
  for (const body of [
    { mount_path: '/data', volume: volName, share: 'private' },
    { mount_path: '/data', volume: volName },
  ]) {
    const r = await attach(sbx, body);
    expect(r.status).toBe(409);
    expect((await r.json() as any).code).toBe('path_exists');
  }
  // And the other way round: a mount that never asked is "private".
  const other = await sandbox();
  expect((await attach(other, { mount_path: '/p', volume: volName })).status).toBe(201);
  expect((await attach(other, { mount_path: '/p', volume: volName, share: 'private' })).status).toBe(200);
  const r = await attach(other, { mount_path: '/p', volume: volName, share: 'node' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('path_exists');
  expect((await mountRow(other)).length).toBe(1);
});

dbTest('a bad share is a 400 and makes nothing', async () => {
  const sbx = await sandbox();
  const r = await attach(sbx, { mount_path: '/data', volume: volName, share: 'shared' });
  expect(r.status).toBe(400);
  expect((await mountRow(sbx)).length).toBe(0);
});

dbTest('create-time volumes carry share into the mount rows', async () => {
  const { parseSandboxVolumes, prepareMounts, insertMountRows } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  const specs = parseSandboxVolumes({ '/a': { volume: volName, share: 'node' }, '/b': { volume: volName, share: 'private' }, '/c': { volume: volName } });
  const prepared = await prepareMounts(ORG, specs, { subimageWaitMs: 0, mayCreateSubdirs: false });
  expect(prepared.map((p) => p.share)).toEqual(['node', 'private', undefined]);
  const sandboxId = `sbx_share_${Date.now()}`;
  const rows = await db.transaction((tx: any) => insertMountRows(tx, sandboxId, ORG, hostId, prepared, tpl));
  expect(rows.map((r: any) => [r.mountPath, r.shareRequested, r.shareEffective, r.shareFallbackReason])).toEqual([
    ['/a', 'node', 'private', 'block_private'],
    ['/b', 'private', 'private', null],
    ['/c', null, null, null],
  ]);
});

dbTest('a retired volNodeShare org override changes nothing: share "node" still runs private', async () => {
  const [before] = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  await setConfig(K.ORG_OVERRIDES, { ...((before?.value as object) ?? {}), [ORG]: { volNodeShare: true, volNodeShareXnode: true } }, 'volumes.share.int');
  try {
    const sbx = await sandbox();
    const r = await attach(sbx, { mount_path: '/o', volume: volName, share: 'node', share_fallback: 'refuse' });
    expect(r.status).toBe(201);
    const b = await r.json() as any;
    expect([b.share_effective, b.share_fallback_reason]).toEqual(['private', 'block_private']);
  } finally {
    await setConfig(K.ORG_OVERRIDES, before?.value ?? {}, 'volumes.share.int');
    if (!before) await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  }
});

dbTest('share "node" counts toward the private cap: one past it is the 403 any private mount gets', async () => {
  const max = volLimits(ORG).volMaxMountsPerSandbox;
  const sbx = await sandbox();
  for (let i = 0; i < max; i++) {
    const r = await attach(sbx, { mount_path: `/n${i}`, volume: volName, share: 'node' });
    expect(r.status).toBe(201);
  }
  const over = await attach(sbx, { mount_path: '/over', volume: volName, share: 'node' });
  expect(over.status).toBe(403);
  const b = await over.json() as any;
  expect([b.code, b.limit, b.max]).toEqual(['quota_exceeded', 'mounts', max]);
  expect((await mountRow(sbx)).length).toBe(max);
});
