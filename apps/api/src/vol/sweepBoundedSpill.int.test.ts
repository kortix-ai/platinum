// The org sweep with a spill budget far under the org's records (many walks),
// stopped part way and resumed, bills (volumes.unique_bytes) and reclaims
// exactly what one walk does. Real Postgres and gc.ts IO: two identical orgs,
// one swept with the default budget, one with a budget a few shards fit, then
// compared volume by volume and object by object.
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
process.env.PT_S3_BUCKET = `bounded-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const N = 12;
const crock = (n: number) => n.toString(32).toUpperCase().replace(/I/g, 'X').replace(/L/g, 'Y').replace(/O/g, 'Z').replace(/U/g, 'W').padStart(26, '0');

function mapSeg(blocks: string[]) {
  const b = Buffer.alloc(12 + blocks.length * 32);
  b.write('PTVM', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(blocks.length, 8);
  blocks.forEach((s, i) => b.write(s, 12 + i * 32, 32, 'hex'));
  return new Uint8Array(b);
}
function indexRoot(page: string) {
  const b = Buffer.alloc(20 + 39 + 4);
  b.write('PTVI', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(1, 16);
  b.writeUInt16LE(1, 20); b.write('k', 22); b.write(page, 23, 32, 'hex');
  return new Uint8Array(b);
}

/** One org of N volumes: shared base blocks, forks naming their source's map, 3 snapshots each, one expired, one deleted volume, garbage. */
class Org {
  id = '';
  constructor(private n: number) {}
  P = () => `it/vol/${this.id}/`;
  ok = (kind: string, s: string) => `${this.P()}${kind}/${s.slice(0, 2)}/${s}`;
  volId = (v: number) => `vol_${crock(v + 7_000_000 + this.n * 1000)}`;
  commitId = (v: number, c: number) => `vc_${crock(v * 100 + c + 9_000_000 + this.n * 100_000)}`;
  /** Snapshot c of volume v: shared base, kept blocks from earlier snapshots, two of its own. */
  blocks = (v: number, c: number) => [sha(`base-${v % 3}`), sha(`base-${(v + 1) % 4}`), ...Array.from({ length: c + 1 }, (_, k) => sha(`own-${v}-${k}`)), sha(`own-${v}-${c}-x`)];
  async build() {
    this.id = await makeOrg(pg);
    for (let v = 0; v < N; v++) {
      await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at, deleted_at)
               VALUES (${this.volId(v)}, ${this.id}, ${`v${v}`}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD + v * 1000)},
                       ${v === 7 ? new Date(Date.now() - 3_600_000) : null})`;
      for (let c = 0; c < 3; c++) {
        const segs = [sha(`map-${v}-${c}`)];
        // A fork's snapshots name its source's latest map: it shares every block of it.
        if (v % 3 === 2) segs.push(sha(`map-${v - 2}-2`));
        const page = sha(`page-${v}-${c}`);
        const dir = `${this.P()}${this.volId(v)}/commits/${this.commitId(v, c)}/`;
        store.set(`${dir}image.json`, { body: new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: segs })), mtime: OLD });
        store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
        store.set(this.ok('maps', segs[0]!), { body: mapSeg(this.blocks(v, c)), mtime: OLD });
        store.set(this.ok('idx', page), { body: new Uint8Array(10 + v), mtime: OLD });
        for (const b of this.blocks(v, c)) store.set(this.ok('blocks', b), { body: new Uint8Array(100 + (parseInt(b.slice(0, 2), 16) % 50)), mtime: OLD });
        await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, expired_at)
                 VALUES (${this.commitId(v, c)}, ${this.volId(v)}, ${this.id}, ${c + 1}, true, 'fast', 'system', ${sha(`i-${v}-${c}`)}, ${sha(`x-${v}-${c}`)}, 1073741824, true,
                         ${new Date(OLD + c * 1000)}, ${v === 1 && c === 0 ? new Date() : null})`;
      }
      store.set(this.ok('blocks', sha(`garbage-${v}`)), { body: new Uint8Array(100), mtime: OLD });
      store.set(this.ok('maps', sha(`garbage-map-${v}`)), { body: new Uint8Array(50), mtime: OLD });
    }
  }
  /** What the bucket holds under the org, as keys relative to it with sizes. */
  objects() {
    return [...store].filter(([k]) => k.startsWith(this.P()) && !k.endsWith('/sweep-reach.bin')).map(([k, o]) => `${k.slice(this.P().length).replace(/vol_[0-9A-Z]+/g, 'V').replace(/vc_[0-9A-Z]+/g, 'C')} ${o.body.length}`).sort();
  }
  async bills() {
    const rows = await pg`SELECT id, unique_bytes FROM volumes WHERE org_id = ${this.id}`;
    const by = new Map(rows.map((r: any) => [r.id, Number(r.unique_bytes ?? 0)]));
    return Array.from({ length: N }, (_, v) => by.get(this.volId(v)));
  }
  async progress() {
    const [r] = await pg`SELECT value FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + this.id}`;
    return r?.value as { done: number[]; spillPerShard?: number } | undefined;
  }
  async drop() {
    await pg`DELETE FROM volume_commits WHERE org_id = ${this.id}`;
    await pg`DELETE FROM volume_usage_intervals WHERE org_id = ${this.id}`.catch(() => {});
    await pg`DELETE FROM volumes WHERE org_id = ${this.id}`;
    await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.%' + this.id + '%'}`;
    await cleanupOrg(pg, this.id);
  }
}

const one = new Org(1);
const many = new Org(2);

beforeAll(async () => {
  if (!DB_READY) return;
  await one.build();
  await many.build();
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await one.drop().catch((e) => console.warn(`cleanup: ${e?.message ?? e}`));
  await many.drop().catch((e) => console.warn(`cleanup: ${e?.message ?? e}`));
  await pg.end();
});

dbTest('walks of a small budget, stopped and resumed, bill and reclaim what one walk does', async () => {
  const { sweepOrg } = await import('./gc');
  const now = Date.now();
  expect(one.objects()).toEqual(many.objects());

  const r1 = await sweepOrg(one.id, { now });
  expect(r1.reason).toBeUndefined();
  expect(r1.quarantined).toBeGreaterThan(0);

  // A budget a few shards fit, and a stop part way through its walks: the
  // first progress check once walk 3 is done (two walks' shards finished).
  // Counted in walks, not alive() calls: how many calls a walk makes varies
  // from one machine to another.
  let stop = false;
  const log = console.log;
  console.log = (...a: unknown[]) => { if (typeof a[0] === 'string' && / walk 3 done,/.test(a[0])) stop = true; log(...a); };
  let r2;
  try {
    r2 = await sweepOrg(many.id, { now, spillBudget: 300, alive: () => { if (stop) throw new Error('stopped for a deploy'); } });
  } finally {
    console.log = log;
  }
  expect(r2.reason).toMatch(/^aborted, nothing deleted in this pass: stopped for a deploy/);
  const saved = await many.progress();
  expect(saved!.done.length).toBeGreaterThan(0);
  expect(saved!.done.length).toBeLessThan(256);
  expect(saved!.spillPerShard).toBeGreaterThan(0);
  // Not billed while shards are left.
  expect((await many.bills()).every((b) => !b)).toBe(true);

  const r3 = await sweepOrg(many.id, { now, spillBudget: 300 });
  expect(r3.reason).toBeUndefined();
  expect(r3.resumed).toBe(true);
  expect(await many.progress()).toBeUndefined();

  const [b1, b2] = [await one.bills(), await many.bills()];
  expect(b2).toEqual(b1);
  // The deleted volume aside, every volume owns something.
  expect(b1.filter((b) => (b ?? 0) > 0).length).toBeGreaterThanOrEqual(N - 1);
  expect(many.objects()).toEqual(one.objects());
}, 180_000);
