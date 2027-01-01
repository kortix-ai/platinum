// POST /internal/hosts/:id/vol/commits through the real route: a zstd body and
// a plain one each land a commit, and a corrupt one is a 400 that lands nothing.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { constants, zstdCompressSync } from 'node:zlib';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { hostsRoute } from '../api/hosts';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }); await next(); });
app.route('/', hostsRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 2, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`.catch(() => {});
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function mounted() {
  const vol = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  vols.push(vol);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${vol}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return { vol, head, mount };
}

// The padding in stats stands for a save's large inline arrays.
const body = (m: { vol: string; head: string; mount: string }, commitId: string) => JSON.stringify({
  volumeId: m.vol, mountId: m.mount, commitId, baseCommitId: m.head, generation: 1,
  imageSha: sha('3'), indexSha: sha('4'), sizeBytes: 1073741824, stats: { pad: 'x'.repeat(300_000) },
});
// The host's encoder writes a content checksum.
const zstd = (s: string) => zstdCompressSync(Buffer.from(s), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const post = (raw: Uint8Array | string, encoding?: string) => app.request(`/${hostId}/vol/commits`, {
  method: 'POST', body: raw, headers: { 'content-type': 'application/json', ...(encoding ? { 'content-encoding': encoding } : {}) },
});
const head = async (vol: string) => (await pg`SELECT head_commit_id FROM volumes WHERE id = ${vol}`)[0]!.head_commit_id;

dbTest('a zstd body lands a commit', async () => {
  const m = await mounted();
  const id = newCommitId();
  const wire = zstd(body(m, id));
  expect(wire.byteLength).toBeLessThan(2000);
  const r = await post(wire, 'zstd');
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ headCommitId: id });
  expect(await head(m.vol)).toBe(id);
});

dbTest('a plain body (a host that predates the encoding) lands a commit', async () => {
  const m = await mounted();
  const id = newCommitId();
  const r = await post(body(m, id));
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ headCommitId: id });
  expect(await head(m.vol)).toBe(id);
});

dbTest('a corrupt zstd body is a 400 and lands nothing', async () => {
  const m = await mounted();
  const id = newCommitId();
  const wire = Buffer.from(zstd(body(m, id)));
  wire[wire.length >> 1] ^= 0xff;
  const r = await post(wire, 'zstd');
  expect(r.status).toBe(400);
  expect(await head(m.vol)).toBe(m.head);
  expect((await post(body(m, id), 'gzip')).status).toBe(415);
});
