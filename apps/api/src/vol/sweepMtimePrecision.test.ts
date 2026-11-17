// The block sweep over a store whose listing and HEAD disagree on precision:
// ListObjects gives LastModified in milliseconds, HEAD in whole seconds (an
// HTTP date). The sweep re-stats each candidate after copying it to trash and
// backs off when LastModified moved; compared exactly, every object not
// written on a whole second looked claimed, and nothing was ever reclaimed.
// Run through the real S3 calls (list, HEAD, server-side copy, delete) against
// an in-process store.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

type Obj = { body: Uint8Array; mtime: number; etag: string };
const store = new Map<string, Obj>();
const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      // Listed to the millisecond.
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"${store.get(k)!.etag}"</ETag><Size>${store.get(k)!.body.length}</Size></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    // HEAD answers in whole seconds.
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length), etag: `"${o.etag}"` } }) : new Response(null, { status: 404 });
    if (req.method === 'GET') return o ? new Response(o.body) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT' && req.headers.get('x-amz-copy-source')) {
      const src = store.get(req.headers.get('x-amz-copy-source')!.split('/').slice(2).map(decodeURIComponent).join('/'));
      if (!src) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      // A copy (a self-copy that replaces the metadata, too) stamps now and keeps the ETag.
      store.set(key, { body: src.body, mtime: Date.now(), etag: src.etag });
      return new Response(`<CopyObjectResult><ETag>"${src.etag}"</ETag></CopyObjectResult>`);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `mtime-precision-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { volS3, objKey, orgPrefix, trashKey, listObjects, statObject, copyObject, deleteObject } = await import('./s3');
const { sweepSharded } = await import('./sweep');
type SweepIO = import('./sweep').SweepIO;
type ObjKind = import('./s3').ObjKind;

afterAll(() => { server.stop(true); });

const H = 3_600_000;
const TRASH_MS = 48 * H;
const ORG = 'org_mtime';
const s3 = volS3()!;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** Keys a deduping writer claims (a metadata-replacing self-copy) after the listing, before the move. */
const claimed = new Set<string>();

function io(): SweepIO {
  return {
    async *volumes() {},
    async roots() { return []; },
    async readRoot() { return null; },
    async readMap() { return null; },
    async held() { return []; },
    async oldestIntentMs() { return null; },
    listObjects: (kind: ObjKind, shard: string) => listObjects(s3, `${orgPrefix(s3.cfg, ORG)}${kind}/${shard}`),
    listTrash: (kind: ObjKind, shard: string) => listObjects(s3, `${orgPrefix(s3.cfg, ORG)}trash/${kind}/${shard}`),
    objKey: (kind, s) => objKey(s3.cfg, ORG, kind, s),
    trashKey: (kind, s) => trashKey(s3.cfg, ORG, kind, s),
    stat: (key) => statObject(s3, key),
    copy: async (src, dst) => {
      if (claimed.has(src)) await copyObject(s3, src, src, { refresh: true });
      await copyObject(s3, src, dst);
    },
    del: (key) => deleteObject(s3, key),
    async loadProgress() { return null; },
    async saveProgress() {},
  };
}

/** Unreferenced blocks well past the trash window, none written on a whole second. */
function seed(n: number): string[] {
  const keys: string[] = [];
  const base = Math.floor((Date.now() - 100 * H) / 1000) * 1000;
  for (let i = 0; i < n; i++) {
    const body = new TextEncoder().encode(`block-${i}`);
    const k = objKey(s3.cfg, ORG, 'blocks', sha(`block-${i}`));
    store.set(k, { body, mtime: base + i * 1000 + 1 + (i * 137) % 999, etag: md5(body) });
    keys.push(k);
  }
  return keys;
}

beforeEach(() => { store.clear(); claimed.clear(); });

test('objects listed in milliseconds and stat-ed in seconds are reclaimed', async () => {
  const keys = seed(8);
  const out = await sweepSharded(io(), { now: Date.now(), trashMs: TRASH_MS, shards: 1 });
  expect(out.skippedRelive).toBe(0);
  expect(out.quarantined).toBe(keys.length);
  for (const k of keys) expect(store.has(k)).toBe(false);
  expect([...store.keys()].filter((k) => k.includes('/trash/blocks/')).length).toBe(keys.length);
});

test('a claim between the listing and the move is still seen, though it keeps the ETag', async () => {
  const keys = seed(6);
  const claimedKeys = keys.filter((_, i) => i % 2 === 0);
  for (const k of claimedKeys) claimed.add(k);
  const etags = new Map(claimedKeys.map((k) => [k, store.get(k)!.etag]));
  const out = await sweepSharded(io(), { now: Date.now(), trashMs: TRASH_MS, shards: 1 });
  expect(out.skippedRelive).toBe(claimedKeys.length);
  expect(out.quarantined).toBe(keys.length - claimedKeys.length);
  for (const k of keys) expect(store.has(k)).toBe(claimed.has(k));
  for (const k of claimedKeys) expect(store.get(k)!.etag).toBe(etags.get(k)!);
  // The withdrawn copies are gone from trash: only the reclaimed ones are there.
  expect([...store.keys()].filter((k) => k.includes('/trash/blocks/')).length).toBe(keys.length - claimedKeys.length);
});
