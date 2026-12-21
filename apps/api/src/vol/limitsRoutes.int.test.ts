// The published volume limits and every write-time refusal of them, driven
// through the real /v1/volumes routes against a real schema and a stand-in
// gateway that answers over TLS like a host does:
//
//   - GET /v1/volumes/limits names every limit and the org's usage;
//   - GET /v1/volumes/:v carries the volume's limits, usage, mounted folders
//     and transfer counters;
//   - GET /v1/volumes/:v/files/usage sums a folder as a sub_path mount does;
//   - a write that would take a MOUNTED folder past the folder cap is refused
//     422 sub_path_too_large (prod 2026-11-01: such a folder was accepted, then
//     every sandbox that mounted it failed); an unmounted folder is not capped;
//   - an upload plan's file over the volume size is 413 file_too_large, and one
//     that cannot fit next to what the volume holds is 403 quota_exceeded;
//   - past the in-flight byte cap a write is 429 transfer_limit_exceeded with
//     Retry-After: 1.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-limits-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-limits-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 44).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { K, loadConfig, setConfig, patchOrgOverride } = await import('../config');

const MiB = 1024 * 1024;
const GIB = 1024 * MiB;
// The volume's tree at every commit: path -> size. /media is 990 MiB.
const TREE: Record<string, number> = { 'media/a.mov': 600 * MiB, 'media/clips/b.mov': 390 * MiB, 'docs/readme.md': 2000 };
const DIRS = ['media', 'media/clips', 'docs'];
const lsCalls: URLSearchParams[] = [];
let writes = 0;

const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    const q = u.searchParams;
    const p = (q.get('path') ?? '/').replace(/^\/+/, '');
    if (u.pathname === '/v1/vol-gw/ls') {
      lsCalls.push(q);
      if (TREE[p] !== undefined) return Response.json({ code: 'not_a_directory', error: 'a parent is not a directory', path: `/${p}` }, { status: 409 });
      if (p && !DIRS.includes(p)) return Response.json({ code: 'path_not_found', error: 'path not found', path: `/${p}` }, { status: 404 });
      // One entry a page, so the walk has to follow the cursor.
      const all = [...DIRS.map((d) => ({ path: `/${d}`, type: 'dir', size: 4096, mtime: 1 })), ...Object.entries(TREE).map(([f, size]) => ({ path: `/${f}`, type: 'file', size, mtime: 1 }))]
        .filter((e) => !p || e.path.startsWith(`/${p}/`)).sort((a, b) => a.path.localeCompare(b.path));
      const after = q.get('cursor');
      const rest = after ? all.filter((e) => e.path > after) : all;
      return Response.json({ entries: rest.slice(0, 1), nextCursor: rest.length > 1 ? rest[0]!.path : null, commitId: q.get('commit') });
    }
    if (u.pathname === '/v1/vol-gw/stat') {
      if (TREE[p] === undefined) return Response.json({ code: 'path_not_found', error: 'path not found', path: `/${p}` }, { status: 404 });
      return Response.json({ path: `/${p}`, type: 'file', size: TREE[p], mtime: 1, mode: 420, uid: 0, gid: 0, version: 'v1' });
    }
    if (u.pathname === '/v1/vol-gw/write' || u.pathname === '/v1/vol-gw/uploads' || u.pathname === '/v1/vol-gw/mutate') {
      writes++;
      await req.arrayBuffer().catch(() => null);
      return Response.json({ code: 'unavailable', error: 'stand-in gateway does not write' }, { status: 503 });
    }
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const ACTOR = 'vol-limits-int-test';
const CFG_KEYS = [K.VOL_TRANSFER_VOLUME_INFLIGHT, K.VOL_SUBDIR_MAX_BYTES, K.ORG_OVERRIDES] as const;
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
let snapshot: any[] = [];
let orgId = '';
let hostId = '';
let volId = '';
let c1 = '', c2 = '';

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  [c1, c2] = [newCommitId(), newCommitId()];
  // A free-tier volume: 10 GiB, 9 GiB of it used.
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, logical_bytes, file_count, sync_mode)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, ${FP}, ${hostId}, 1, 2, ${9 * GIB}, 3, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${c1}, ${volId}, ${orgId}, 1, NULL,  true, 'init', 'system', ${sha('1')}, ${sha('a')}, ${10 * GIB}, true, ''),
                  (${c2}, ${volId}, ${orgId}, 2, ${c1}, true, 'fast', 'system', ${sha('2')}, ${sha('b')}, ${10 * GIB}, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${c2} WHERE id = ${volId}`;
  // A sandbox mounted /media by sub_path at c1: its derived image counted 900 MiB.
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, content_bytes)
           VALUES (${volId}, ${c1}, 'media', ${sha('3')}, ${sha('c')}, ${10 * GIB}, ${900 * MiB})`;
}, 60_000);

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: 'usr_limits', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}

const json = (r: Response) => r.json() as Promise<any>;
const put = (a: any, path: string, bytes: number, query = '') => a.request(`/v1/volumes/${volId}/files/content?path=${encodeURIComponent(path)}${query}`, {
  method: 'PUT', headers: { 'content-length': String(bytes) }, body: new Uint8Array(bytes),
});
const plan = (a: any, files: Array<{ path: string; size: number }>, overwrite = true) => a.request(`/v1/volumes/${volId}/files/upload`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ overwrite, files: files.map((f) => ({ ...f, blocks: Array.from({ length: Math.ceil(f.size / MiB) }, () => sha('f')) })) }),
});

dbTest('GET /v1/volumes/limits names every limit, the folder cap included, and an org override moves it', async () => {
  const a = await app();
  const l = await json(await a.request('/v1/volumes/limits'));
  expect(l).toMatchObject({
    max_volumes: 3, max_bytes_per_volume: 10 * GIB, max_file_bytes: 10 * GIB,
    sub_path_max_bytes: 10 * GIB, subdir_max_bytes: 10 * GIB, single_put_max_bytes: 64 * MiB,
    upload: { max_files: 10_000, max_blocks: 1_000_000, block_bytes: MiB, max_in_progress: 4, lease_seconds: 960 },
    file_requests_per_second: null, used_volumes: 1,
    transfer: { scope: 'process', max_inflight_bytes: null, max_inflight_bytes_per_volume: 256 * MiB, inflight_bytes: 0 },
  });
  expect(typeof l.used_stored_bytes).toBe('number');
  expect(l.max_request_body_bytes).toBeGreaterThan(l.single_put_max_bytes);

  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
  expect((await json(await a.request('/v1/volumes/limits'))).sub_path_max_bytes).toBe(GIB);
  // Never above the volume size: a folder cannot hold more than its volume.
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 500 } }, ACTOR);
  expect((await json(await a.request('/v1/volumes/limits'))).sub_path_max_bytes).toBe(10 * GIB);
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
});

dbTest('GET /v1/volumes/:v carries its limits, usage, mounted folders and transfer counters', async () => {
  const a = await app();
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
  const v = await json(await a.request(`/v1/volumes/${volId}`));
  expect(v.limits).toEqual({ size_bytes: 10 * GIB, stored_bytes: 40 * GIB, sub_path_max_bytes: GIB, max_file_bytes: 10 * GIB, single_put_max_bytes: 64 * MiB });
  expect(v.usage).toMatchObject({ logical_bytes: 9 * GIB, free_bytes: GIB, file_count: 3 });
  expect(v.folders).toEqual([{ path: '/media', bytes: 900 * MiB, commit_id: c1, measured_at: expect.any(String), max_bytes: GIB, mountable: true }]);
  expect(v.transfer).toMatchObject({ scope: 'process', max_inflight_bytes: 256 * MiB, inflight_bytes: 0 });
});

dbTest('GET /:v/files/usage sums a folder across pages, against the folder cap', async () => {
  const a = await app();
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
  lsCalls.length = 0;
  const r = await a.request(`/v1/volumes/${volId}/files/usage?path=/media`);
  expect(r.status).toBe(200);
  expect(await json(r)).toEqual({
    path: '/media', commit_id: c2, type: 'dir', bytes: 990 * MiB, files: 2, dirs: 1, complete: true, stopped: null,
    sub_path_max_bytes: GIB, mountable: true,
  });
  expect(lsCalls.length).toBe(3); // one entry a page: clips/, a.mov, clips/b.mov
  expect(lsCalls[0]!.get('recursive')).toBe('1');
  // The same commit again is answered from the measurement: commits never change.
  await a.request(`/v1/volumes/${volId}/files/usage?path=/media`);
  expect(lsCalls.length).toBe(3);

  expect(await json(await a.request(`/v1/volumes/${volId}/files/usage?path=/nothing-here`))).toMatchObject({ type: null, bytes: 0, mountable: true });
  expect(await json(await a.request(`/v1/volumes/${volId}/files/usage?path=/docs/readme.md`))).toMatchObject({ type: 'file', bytes: 2000, mountable: false });
  // files/stat?include=usage carries the same measurement, beside the stat (vol/publicApi.ts).
  // (this file's stand-in gateway stats files only)
  for (const path of ['/docs/readme.md']) {
    const stat = await a.request(`/v1/volumes/${volId}/files/stat?path=${encodeURIComponent(path)}&include=usage`);
    const body = await json(stat);
    expect(stat.status).toBe(200);
    expect(body.usage).toEqual(await json(await a.request(`/v1/volumes/${volId}/files/usage?path=${encodeURIComponent(path)}`)));
    expect(body.path ?? body.name).toBeDefined();
  }
  expect((await a.request(`/v1/volumes/${volId}/files/stat?path=/media&include=size`)).status).toBe(400);
  // Over the cap (the setting, with no org override): still mountable.
  await patchOrgOverride(orgId, { unset: ['volSubPathMaxGiB'] }, ACTOR);
  await setConfig(K.VOL_SUBDIR_MAX_BYTES, 512 * MiB, ACTOR);
  await loadConfig();
  expect(await json(await a.request(`/v1/volumes/${volId}/files/usage?path=/media&at=${c2}`))).toMatchObject({ bytes: 990 * MiB, sub_path_max_bytes: 512 * MiB, mountable: true });
  await setConfig(K.VOL_SUBDIR_MAX_BYTES, 10 * GIB, ACTOR);
  await loadConfig();
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
});

dbTest('a write that would take a mounted folder past the cap is refused 422 with its numbers; elsewhere it is not', async () => {
  const a = await app();
  await patchOrgOverride(orgId, { set: { volSubPathMaxGiB: 1 } }, ACTOR);
  writes = 0;
  // 990 MiB + 64 MiB > 1 GiB, and nothing is replaced.
  const r = await put(a, '/media/new.mov', 64 * MiB);
  expect(r.status).toBe(422);
  expect(await json(r)).toMatchObject({
    code: 'sub_path_too_large', limit: 'sub_path_bytes', path: '/media', max: GIB, used: 990 * MiB, requested: 64 * MiB,
  });
  expect(writes).toBe(0);
  // An overwrite of the 600 MiB file frees what it adds: it reaches the gateway.
  expect((await put(a, '/media/a.mov', 64 * MiB)).status).toBe(503);
  // A folder no sandbox mounts is not capped at write time.
  expect((await put(a, '/docs/big.bin', 64 * MiB)).status).toBe(503);
  expect(writes).toBe(2);

  // The same through an upload plan and a copy into the folder.
  const p = await plan(a, [{ path: '/media/c.mov', size: 40 * MiB }, { path: '/docs/d.bin', size: 300 * MiB }]);
  expect(p.status).toBe(422);
  expect(await json(p)).toMatchObject({ code: 'sub_path_too_large', path: '/media', used: 990 * MiB, requested: 40 * MiB });
  const cp = await a.request(`/v1/volumes/${volId}/files/copy`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ src: '/docs/readme.md', dst: '/media/' }),
  });
  expect(cp.status).toBe(503); // 2000 bytes fit
  const mv = await a.request(`/v1/volumes/${volId}/files/move`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ src: '/media/a.mov', dst: '/media/clips/' }),
  });
  expect(mv.status).toBe(503); // within the folder: adds nothing
});

dbTest('an upload plan with a file over the volume, or that cannot fit next to what it holds, is refused before any block', async () => {
  const a = await app();
  const big = await plan(a, [{ path: '/x/huge.bin', size: 11 * GIB }]);
  expect(big.status).toBe(413);
  expect(await json(big)).toMatchObject({ code: 'file_too_large', limit: 'file_bytes', max: 10 * GIB, requested: 11 * GIB, path: '/x/huge.bin' });
  // 9 GiB held + 2 GiB new, nothing replaced (overwrite false): it cannot commit.
  const full = await plan(a, [{ path: '/x/two.bin', size: 2 * GIB }], false);
  expect(full.status).toBe(403);
  expect(await json(full)).toMatchObject({ code: 'quota_exceeded', limit: 'bytes', max: 10 * GIB, used: 9 * GIB, requested: 2 * GIB });
});

dbTest('past the in-flight byte cap a write is 429 transfer_limit_exceeded with Retry-After, and nothing is read', async () => {
  const a = await app();
  const { admitTransfer } = await import('./transfer');
  await setConfig(K.VOL_TRANSFER_VOLUME_INFLIGHT, MiB, ACTOR);
  await loadConfig();
  const held = admitTransfer(orgId, volId, MiB);
  try {
    const r = await put(a, '/docs/small.txt', 10);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('1');
    expect(await json(r)).toMatchObject({ code: 'transfer_limit_exceeded', limit: 'transfer_bytes', scope: 'volume', max: MiB, used: MiB, requested: 10, retry_after: 1 });
    const b = await a.request(`/v1/volumes/${volId}/files/upload/vu_x/blocks/${sha('f')}`, { method: 'PUT', headers: { 'content-length': '5' }, body: new Uint8Array(5) });
    expect(b.status).toBe(429);
    const v = await json(await a.request(`/v1/volumes/${volId}`));
    expect(v.transfer).toMatchObject({ max_inflight_bytes: MiB, inflight_bytes: MiB, inflight_requests: 1 });
    expect(v.transfer.refused).toBeGreaterThanOrEqual(2);
  } finally {
    held.release(0);
    await setConfig(K.VOL_TRANSFER_VOLUME_INFLIGHT, 256 * MiB, ACTOR);
    await loadConfig();
  }
  // Released: the next write is admitted (and reaches the stand-in gateway).
  expect((await put(a, '/docs/small.txt', 10)).status).toBe(503);
});

// A body with no Content-Length (chunked) is read no further than the bytes its
// write was admitted at: 1 MiB for an upload block, the single-PUT cap for a
// PUT. Both used to buffer the WHOLE body (up to Bun's 128 MiB request cap)
// before refusing, so a block counted as 1 MiB in flight could hold 128 MiB of
// CP memory. The stand-in client here breaks its stream one chunk past the cap:
// only a read that stops at the cap can answer 413 (buffering to the end meets
// the break and fails instead).
dbTest('a chunked body past the block or single-PUT cap is 413 at the cap, not after the whole body, and its transfer is released', async () => {
  const a = await app();
  const chunked = (cap: number, breakPastCap: boolean) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (breakPastCap && sent > cap) { ctl.error(new Error('client stream broke past the cap')); return; }
        if (!breakPastCap && sent >= cap) { ctl.close(); return; }
        const n = Math.min(256 * 1024, breakPastCap ? 256 * 1024 : cap - sent);
        sent += n;
        ctl.enqueue(new Uint8Array(n));
      },
    });
  };
  const send = (url: string, cap: number, breakPastCap = true) => a.request(url, { method: 'PUT', body: chunked(cap, breakPastCap), duplex: 'half' } as any);
  writes = 0;
  const b = await send(`/v1/volumes/${volId}/files/upload/vu_x/blocks/${sha('f')}`, MiB);
  expect(b.status).toBe(413);
  expect(await json(b)).toMatchObject({ code: 'payload_too_large', limit: 'file_bytes', max: MiB, max_bytes: MiB });
  const p = await send(`/v1/volumes/${volId}/files/content?path=${encodeURIComponent('/docs/chunked.bin')}`, 64 * MiB);
  expect(p.status).toBe(413);
  expect(await json(p)).toMatchObject({ code: 'payload_too_large', limit: 'file_bytes', max: 64 * MiB, max_bytes: 64 * MiB });
  expect(writes).toBe(0);
  const v = await json(await a.request(`/v1/volumes/${volId}`));
  expect(v.transfer).toMatchObject({ inflight_bytes: 0, inflight_requests: 0 });
  // Within the cap a chunked PUT still reaches the (stand-in) gateway.
  expect((await send(`/v1/volumes/${volId}/files/content?path=${encodeURIComponent('/docs/chunked.bin')}`, 1000, false)).status).toBe(503);
  expect(writes).toBe(1);
});
