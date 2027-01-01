// A pass of a drive's move onto a shared volume names a format 2 file's
// pieces (the gateway's pieces read, the file API's adopt) instead of
// copying its bytes; a file whose blocks are stored whole, a format 1 drive,
// an older gateway or file API without the routes, all copy the bytes.
// Stand-ins for the block gateway (TLS, as hosts serve it) and the file API
// record every call.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pt-d2s-adopt-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'd2s-adopt-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 51).toString('base64url');

// The drive: files of the one commit the test copies.
const files = new Map<string, string>([['a.bin', 'a'.repeat(3000)], ['d/whole.bin', 'w'.repeat(5000)], ['d/b.bin', 'b'.repeat(70_000)], ['empty', '']]);
const MTIME = 1_700_000_000_000;
/** How the stand-in gateway answers a pieces read: the adopt body, an error, or no such route (an older host). */
let piecesMode: 'ok' | 'old' = 'ok';
const wholeBlocks = new Set(['d/whole.bin']);
const calls: string[] = [];
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    const op = u.pathname.replace('/v1/vol-gw/', '');
    const p = (u.searchParams.get('path') ?? '/').replace(/^\//, '');
    calls.push(`gw ${op} ${p}`);
    if (op === 'ls') {
      const dirs = new Set<string>();
      const out: any[] = [];
      for (const [f, b] of files) {
        const segs = f.split('/');
        for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
        out.push({ path: `/${f}`, type: 'file', size: b.length, mtime: MTIME, mode: 0o100644, nlink: 1 });
      }
      for (const d of dirs) out.push({ path: `/${d}`, type: 'dir', size: 0, mtime: MTIME, mode: 0o40755 });
      return Response.json({ entries: out.sort((a, b) => a.path.localeCompare(b.path)), nextCursor: null });
    }
    const body = files.get(p);
    if (body === undefined) return Response.json({ code: 'path_not_found', error: 'no such file' }, { status: 404 });
    if (op === 'pieces') {
      if (piecesMode === 'old') return Response.json({ code: 'not_found', error: 'no such gateway route' }, { status: 404 });
      if (wholeBlocks.has(p)) return Response.json({ code: 'not_pieces', error: 'a block of the file is stored whole' }, { status: 409 });
      return Response.json({ size: body.length, refs: [{ sha: 'r'.repeat(64), pack: 'p'.repeat(64), off: 0, stored: 9, frame_raw: body.length, at: 0, raw: body.length }],
        spans: [{ off: 0, len: body.length, ref: 0, ref_off: 0 }], blocks: [''] });
    }
    if (op === 'read') {
      const b = Buffer.from(body);
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
      const part = m ? b.subarray(Number(m[1]), Number(m[2]) + 1) : b;
      return new Response(part, { status: m ? 206 : 200, headers: { 'content-length': String(part.length), ...(m ? { 'content-range': `bytes ${m[1]}-${m[2]}/${b.length}` } : {}) } });
    }
    return Response.json({ code: 'bad_request', error: `stand-in has no ${op}` }, { status: 400 });
  },
});

// The file API: what the shared volume was sent.
let adoptMode: 'ok' | 'old' = 'ok';
const adopted = new Map<string, any>();
const put = new Map<string, string>();
const entry = (path: string, size = 0) => ({ entry: { path, type: 'file', size, mtime: MTIME, mode: 0o644, ino: 1, ver: 1, fp: 'x' }, stamp: null });
const fileApi = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const op = u.pathname.split('/').pop()!;
    const p = (u.searchParams.get('path') ?? '/').replace(/^\//, '');
    calls.push(`sfs ${req.method} ${op} ${p}`);
    if (op === 'list') return Response.json({ stamp: null, entries: [entry('/a.bin', 3000).entry], next_cursor: null });
    if (op === 'mkdir' || op === 'symlink') return Response.json(entry(p), { status: 201 });
    if (op === 'adopt') {
      if (adoptMode === 'old') return new Response('404 page not found', { status: 404 });
      expect(u.searchParams.get('org')).toBe(orgId);
      expect(u.searchParams.get('mtime_ms')).toBe(String(MTIME));
      adopted.set(p, await req.json());
      return Response.json(entry(p), { status: 201 });
    }
    if (op === 'file' && req.method === 'PUT') {
      put.set(p, await req.text());
      return Response.json(entry(p), { status: 201 });
    }
    return Response.json({ code: 'bad_request', error: `stand-in has no ${op}` }, { status: 400 });
  },
});

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { newCommitId, newVolumeId } = await import('./paths');
const { __setSharedfsFilesForTests } = await import('./sharedfsFiles');
const { copyPass } = await import('./driveToShared');
const { gatewayVolumeSide } = await import('./source/volumeSide');

const pg = intPg();
let orgId = '';
let hostId = '';
const FP = 'e'.repeat(64);
const sha = (s: string) => Buffer.from(s.padEnd(32, '0')).toString('hex').slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('volChunkV', 1), state = 'ready', vol_v = 14, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${fileApi.port}`, token: 't' });
}, 60_000);

afterAll(async () => {
  __setSharedfsFilesForTests(null);
  gateway.stop(true);
  fileApi.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
}, 60_000);

beforeEach(() => {
  calls.length = 0;
  adopted.clear();
  put.clear();
  piecesMode = 'ok';
  adoptMode = 'ok';
});

async function drive(format: number): Promise<{ id: string; head: string }> {
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, gateway_host_id)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${format}, 1, 'drive', ${hostId})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

const pass = (v: { id: string; head: string }, n = 4) => copyPass(v.id, gatewayVolumeSide(v.id, orgId, { kind: 'system', id: 'drive-to-shared' }), v.head, null, n);

dbTest('a format 2 drive adopts each file by its pieces; a file stored whole, and an empty one, copy their bytes', async () => {
  const v = await drive(2);
  const s = await pass(v);
  expect(s.files).toBe(4);
  expect(s.adopted).toBe(2);
  expect([...adopted.keys()].sort()).toEqual(['a.bin', 'd/b.bin']);
  expect(adopted.get('d/b.bin')).toMatchObject({ size: 70_000, spans: [{ off: 0, len: 70_000, ref: 0, ref_off: 0 }], blocks: [''] });
  expect([...put.keys()].sort()).toEqual(['d/whole.bin', 'empty']);
  expect(put.get('d/whole.bin')).toBe(files.get('d/whole.bin')!);
  // no byte of an adopted file was read from the drive
  expect(calls.filter((c) => c.startsWith('gw read'))).toEqual(['gw read d/whole.bin']);
  expect(s.bytes).toBe(3000 + 5000 + 70_000);
}, 60_000);

dbTest('a format 1 drive copies bytes and never asks for pieces', async () => {
  const v = await drive(1);
  const s = await pass(v);
  expect(s.adopted).toBe(0);
  expect(put.size).toBe(4);
  expect(calls.some((c) => c.startsWith('gw pieces'))).toBe(false);
}, 60_000);

dbTest('a gateway without the pieces read turns the path off at once; a file API without adopt after three failures', async () => {
  piecesMode = 'old';
  let s = await pass(await drive(2), 1);
  expect(s.adopted).toBe(0);
  expect(put.size).toBe(4);
  expect(calls.filter((c) => c.startsWith('gw pieces')).length).toBe(1);

  calls.length = 0; put.clear(); piecesMode = 'ok'; adoptMode = 'old';
  s = await pass(await drive(2));
  expect(s.adopted).toBe(0);
  expect([...put.keys()].sort()).toEqual([...files.keys()].sort());
  expect(put.get('d/b.bin')).toBe(files.get('d/b.bin')!);
  expect(calls.filter((c) => c.startsWith('sfs POST adopt')).length).toBeLessThanOrEqual(3);
}, 60_000);
