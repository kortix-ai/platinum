// An org with a shared volume, swept by a process that cannot reach the
// shared volume service (the out-of-process sweep without
// PT_SHAREDFS_FILES_URL, or a file API that does not answer). The shared
// volume's chunks sit in the org's store and only that service can name
// them, so the sweep must delete nothing; the org's block volumes are still
// walked and billed. Before, the org's whole sweep aborted every day: no
// bill and no reclaim for any of its block volumes. Real Postgres, real
// gc.ts IO, an in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { __setSharedfsFilesForTests } from './sharedfsFiles';

type Obj = { body: Uint8Array; mtime: number };
const store = new Map<string, Obj>();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const sec = () => Math.floor(Date.now() / 1000) * 1000;
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': new Date(o.mtime).toUTCString() } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, { body: s.body, mtime: sec() });
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec() });
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `sweep-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';
delete process.env.PT_SHAREDFS_FILES_URL;
delete process.env.PT_SHAREDFS_FILES_TOKEN;

const pg = intPg();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
let org = '';
const P = () => `it/vol/${org}/`;
const ok = (kind: string, s: string) => `${P()}${kind}/${s.slice(0, 2)}/${s}`;
const crock = (n: number) => n.toString(32).toUpperCase().replace(/I/g, 'X').replace(/L/g, 'Y').replace(/O/g, 'Z').replace(/U/g, 'W').padStart(26, '0');
const BLOCK_VOL = `vol_${crock(7_100_001)}`;
const SHARED_VOL = `vol_${crock(7_100_002)}`;
const COMMIT = `vc_${crock(9_100_001)}`;
const blocks = [sha('b-0'), sha('b-1')];

function mapSeg(shas: string[]) {
  const b = Buffer.alloc(12 + shas.length * 32);
  b.write('PTVM', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(shas.length, 8);
  shas.forEach((s, i) => b.write(s, 12 + i * 32, 32, 'hex'));
  return new Uint8Array(b);
}
function indexRoot(page: string) {
  const b = Buffer.alloc(20 + 39 + 4);
  b.write('PTVI', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(1, 16);
  b.writeUInt16LE(1, 20); b.write('k', 22); b.write(page, 23, 32, 'hex');
  return new Uint8Array(b);
}
/** What only the shared volume reaches (a chunk's recipe and its pack), and a stray block nobody does. */
const sharedOnly = () => [ok('recipes', sha('shared-chunk')), ok('packs', sha('shared-pack'))];
const stray = () => ok('blocks', sha('garbage'));

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${BLOCK_VOL}, ${org}, 'block', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, fs_type, created_at)
           VALUES (${SHARED_VOL}, ${org}, 'shared', 'vol', 'vold', 'volume', 'available', 100, ${100 * 1073741824}, 'sharedfs', ${new Date(OLD - 1000)})`;
  const mapSha = sha('map-0');
  const page = sha('page-0');
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] }));
  const dir = `${P()}${BLOCK_VOL}/commits/${COMMIT}/`;
  store.set(`${dir}image.json`, { body: image, mtime: OLD });
  store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
  store.set(ok('maps', mapSha), { body: mapSeg(blocks), mtime: OLD });
  store.set(ok('idx', page), { body: new Uint8Array(10), mtime: OLD });
  for (const b of blocks) store.set(ok('blocks', b), { body: new Uint8Array(100), mtime: OLD });
  for (const k of [...sharedOnly(), stray()]) store.set(k, { body: new Uint8Array(100), mtime: OLD });
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${COMMIT}, ${BLOCK_VOL}, ${org}, 1, true, 'fast', 'system', ${sha('i-0')}, ${sha('x-0')}, 1073741824, true, ${new Date(OLD)})`;
});
afterAll(async () => {
  __setSharedfsFilesForTests(null);
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%' + org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a shared volume the sweep cannot reach: the org is billed, and nothing is deleted', async () => {
  const { sweepOrg } = await import('./gc');
  const before = new Set(store.keys());

  // Not configured in this process (the out-of-process unit's case).
  const r1 = await sweepOrg(org);
  expect(r1.reason).toBeUndefined();
  expect(r1.kept).toContain('not connected to the shared volume service');
  expect(r1.quarantined).toBe(0);
  expect(r1.trashDeleted).toBe(0);
  for (const k of before) expect(store.has(k), k).toBe(true);
  const [v] = await pg`SELECT unique_bytes FROM volumes WHERE id = ${BLOCK_VOL}` as any[];
  expect(Number(v.unique_bytes)).toBeGreaterThan(0); // the block volume is billed as usual

  // Configured, but its file API does not answer.
  __setSharedfsFilesForTests({ url: 'http://127.0.0.1:1', token: 'x' });
  const r2 = await sweepOrg(org, { now: Date.now() + 1000 });
  expect(r2.reason).toBeUndefined();
  expect(r2.kept).toContain('does not answer');
  for (const k of before) expect(store.has(k), k).toBe(true);
  __setSharedfsFilesForTests(null);
}, 60_000);
