// One live volume of an org whose head names a map segment the object store
// lost (an acknowledged write that vanished), next to a whole one. Before,
// that one volume aborted the org's whole sweep every run: no volume of the
// org was measured, so every volume's stored-bytes estimate added raw uploads
// until it refused writes (prod 2026-12-01..15). Now the org is walked and
// billed, nothing of it is deleted, and the broken volume keeps its last
// measurement until it is repaired. Real Postgres, real gc.ts IO, an
// in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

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
/** BROKEN's head names a map segment the store lost; GOOD is whole. */
const BROKEN = `vol_${crock(7_200_001)}`;
const GOOD = `vol_${crock(7_200_002)}`;
const C_BROKEN = `vc_${crock(9_200_001)}`;
const C_GOOD = `vc_${crock(9_200_002)}`;
const lostMap = sha('lost-map');
let lostBody: Obj | undefined;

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
const stray = () => ok('blocks', sha('garbage'));

async function volume(id: string, commit: string, tag: string, mapSha: string, created: number) {
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${id}, ${org}, ${tag}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(created)})`;
  const page = sha(`page-${tag}`);
  const blocks = [sha(`b-${tag}-0`), sha(`b-${tag}-1`)];
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] }));
  const dir = `${P()}${id}/commits/${commit}/`;
  store.set(`${dir}image.json`, { body: image, mtime: OLD });
  store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
  store.set(ok('maps', mapSha), { body: mapSeg(blocks), mtime: OLD });
  store.set(ok('idx', page), { body: new Uint8Array(10), mtime: OLD });
  for (const b of blocks) store.set(ok('blocks', b), { body: new Uint8Array(100), mtime: OLD });
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commit}, ${id}, ${org}, 1, true, 'fast', 'system', ${sha(`i-${tag}`)}, ${sha(`x-${tag}`)}, 1073741824, true, ${new Date(OLD)})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await volume(BROKEN, C_BROKEN, 'broken', lostMap, OLD - 1000);
  await volume(GOOD, C_GOOD, 'good', sha('good-map'), OLD);
  // Lost by the store after it acknowledged the write.
  lostBody = store.get(ok('maps', lostMap));
  store.delete(ok('maps', lostMap));
  store.set(stray(), { body: new Uint8Array(100), mtime: OLD });
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.%' + org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a live volume whose head names a lost map: the rest of the org is measured and billed, nothing is deleted, and repaired it sweeps as before', async () => {
  const { sweepOrg } = await import('./gc');
  const before = new Set(store.keys());

  const r1 = await sweepOrg(org);
  // Not an abort: before, this stopped the org's whole sweep every run.
  expect(r1.reason).toBeUndefined();
  expect(r1.kept).toContain(`held: volume ${BROKEN}`);
  expect(r1.kept).toContain(`maps/${lostMap} is referenced but missing`);
  expect(r1.brokenRoots).toEqual([{ volumeId: BROKEN, commitId: C_BROKEN, segment: lostMap, held: true }]);
  expect(r1.quarantined).toBe(0);
  expect(r1.trashDeleted).toBe(0);
  for (const k of before) expect(store.has(k), k).toBe(true);
  const rows = async () => Object.fromEntries((await pg`SELECT id, unique_bytes, swept_at FROM volumes WHERE org_id = ${org}` as any[]).map((v) => [v.id, v]));
  let v = await rows();
  // The whole volume is measured; the broken one keeps its last measurement (none) rather than a partial one.
  expect(Number(v[GOOD].unique_bytes)).toBeGreaterThan(0);
  expect(v[GOOD].swept_at).not.toBeNull();
  expect(v[BROKEN].swept_at).toBeNull();

  // Repaired (the segment back, as a restore or a re-upload makes it): deletes and bills as before.
  store.set(ok('maps', lostMap), lostBody!);
  const r2 = await sweepOrg(org, { now: Date.now() + 1000 });
  expect(r2.reason).toBeUndefined();
  expect(r2.kept).toBeUndefined();
  expect(r2.quarantined).toBeGreaterThan(0);
  expect(store.has(stray())).toBe(false);
  v = await rows();
  expect(Number(v[BROKEN].unique_bytes)).toBeGreaterThan(0);
}, 60_000);
