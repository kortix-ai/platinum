// Restoring, forking or tagging an expired commit of a chunked volume claims
// the objects that actually hold its blocks. A format 2 block stored as a
// recipe has no blocks/<sha>: it is its recipe plus every pack the recipe
// names. Claiming only blocks/<sha> answered 404 "data was reclaimed" for a
// commit whose recipes and packs were all still there (some in trash, inside
// the trash window).
//
// Real Postgres, the real volumes route and sweep IO, an in-process S3 that
// keeps each object's mtime (a copy is a new object, as S3 has it), to the
// second as Last-Modified carries it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const H = 3_600_000;
const store = new Map<string, { body: Uint8Array; mtime: number }>();
const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    const lm = o ? new Date(o.mtime).toUTCString() : '';
    if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': lm } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': lm, 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, { body: s.body, mtime: sec(Date.now()) });
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec(Date.now()) });
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `claim-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { K, loadConfig, setConfig } = await import('../config');
const pg = intPg();
const ACTOR = 'claim-chunked-int-test';
const CFG_KEYS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED] as const;
let snapshot: any[] = [];
/** The org of the volume seeded last: each seed is its own org (an org holds three volumes). */
let orgId = '';
const orgs: string[] = [];

const BLOCK = 1 << 20;
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const ok = (kind: string, s: string) => `it/vol/${orgId}/${kind}/${s.slice(0, 2)}/${s}`;
const tk = (kind: string, s: string) => `it/vol/${orgId}/trash/${kind}/${s}`;
const put = (key: string, body: Uint8Array, mtime: number) => store.set(key, { body, mtime: sec(mtime) });
const where = (kind: string, s: string) => (store.has(ok(kind, s)) ? 'org' : store.has(tk(kind, s)) ? 'trash' : 'gone');

const blockOf = (tag: string) => {
  const b = new Uint8Array(BLOCK);
  let x = sha(tag);
  for (let at = 0; at < BLOCK; at += 32) { x = sha(x); b.set(Buffer.from(x, 'hex').subarray(0, Math.min(32, BLOCK - at)), at); }
  return b;
};

type Chunk = { sha: string; pack: string; off: number; raw: number };
/** A version 1 recipe ("PTVR"): packs, chunks (each its own raw frame), spans. */
function encodeRecipe(chunks: Chunk[], spans: Array<{ off: number; len: number; chunk: number; chunkOff: number }>): Uint8Array {
  const packs = [...new Set(chunks.map((c) => c.pack))].sort();
  const b = Buffer.alloc(12 + packs.length * 32 + 4 + chunks.length * 60 + 4 + spans.length * 16);
  let o = 0;
  b.write('PTVR', o, 'latin1'); o += 4; b.writeUInt16LE(1, o); o += 2; b.writeUInt16LE(0, o); o += 2;
  b.writeUInt32LE(packs.length, o); o += 4;
  for (const p of packs) { b.write(p, o, 32, 'hex'); o += 32; }
  b.writeUInt32LE(chunks.length, o); o += 4;
  for (const c of chunks) {
    b.write(c.sha, o, 32, 'hex'); o += 32;
    b.writeUInt32LE(packs.indexOf(c.pack), o); o += 4;
    b.writeBigUInt64LE(BigInt(c.off), o); o += 8;
    b.writeUInt32LE(c.raw, o); o += 4; b.writeUInt32LE(c.raw, o); o += 4; b.writeUInt32LE(0, o); o += 4; b.writeUInt32LE(c.raw, o); o += 4;
  }
  b.writeUInt32LE(spans.length, o); o += 4;
  for (const s of spans) { b.writeUInt32LE(s.off, o); b.writeUInt32LE(s.len, o + 4); b.writeUInt32LE(s.chunk, o + 8); b.writeUInt32LE(s.chunkOff, o + 12); o += 16; }
  return new Uint8Array(b);
}

/** A block read back as a reader does: blocks/<sha>, else its recipe's chunks from the packs, verified. */
function readBlock(s: string): Uint8Array {
  const whole = store.get(ok('blocks', s));
  if (whole) return whole.body;
  const r = Buffer.from(store.get(ok('recipes', s))!.body);
  let o = 8;
  const np = r.readUInt32LE(o); o += 4;
  const packs = Array.from({ length: np }, (_, i) => r.toString('hex', o + i * 32, o + (i + 1) * 32)); o += np * 32;
  const nc = r.readUInt32LE(o); o += 4;
  const chunks = Array.from({ length: nc }, () => {
    const c = { sha: r.toString('hex', o, o + 32), pack: packs[r.readUInt32LE(o + 32)]!, off: Number(r.readBigUInt64LE(o + 36)), raw: r.readUInt32LE(o + 56) };
    o += 60;
    return c;
  });
  const ns = r.readUInt32LE(o); o += 4;
  const out = new Uint8Array(BLOCK);
  for (let i = 0; i < ns; i++, o += 16) {
    const [off, len, ci, coff] = [r.readUInt32LE(o), r.readUInt32LE(o + 4), r.readUInt32LE(o + 8), r.readUInt32LE(o + 12)];
    const c = chunks[ci]!;
    const data = store.get(ok('packs', c.pack))!.body.subarray(c.off, c.off + c.raw);
    expect(sha(data)).toBe(c.sha);
    out.set(data.subarray(coff, coff + len), off);
  }
  expect(sha(out)).toBe(s);
  return out;
}

type Seeded = { vol: string; head: string; expired: string; blocks: Map<string, Uint8Array>; recipes: string[]; packs: string[]; stray: string; seg: string };

/**
 * A format 2 volume whose head reaches one whole block, and an earlier commit
 * expired by retention (not purged) reaching three blocks: one stored whole,
 * two as recipes over three packs. The sweep has already quarantined some of
 * them (in trash/ for 30 h, inside the window); the rest are old in the org. An
 * old pack nothing names is garbage.
 */
async function seed(tag: string, opts: { packGone?: boolean } = {}): Promise<Seeded> {
  orgId = await makeOrg(pg);
  orgs.push(orgId);
  const now = Date.now();
  const old = now - 100 * H;
  const trashed = now - 30 * H;
  const vol = newVolumeId();
  const [head, expired] = [newCommitId(), newCommitId()];
  const blocks = new Map<string, Uint8Array>();
  const mk = (t: string) => { const b = blockOf(`${tag}-${t}`); blocks.set(sha(b), b); return [sha(b), b] as const; };
  const [wholeSha, whole] = mk('whole');
  const [bSha, b] = mk('recipe-b');
  const [cSha, c] = mk('recipe-c');
  const half = BLOCK / 2;
  // Packs: p1 holds b's first half, p2 b's second half and c's first, p3 c's second.
  const p1Body = b.subarray(0, half);
  const p2Body = new Uint8Array(BLOCK); p2Body.set(b.subarray(half), 0); p2Body.set(c.subarray(0, half), half);
  const p3Body = c.subarray(half);
  const [p1, p2, p3] = [sha(p1Body), sha(p2Body), sha(p3Body)];
  const recipeB = encodeRecipe(
    [{ sha: sha(b.subarray(0, half)), pack: p1, off: 0, raw: half }, { sha: sha(b.subarray(half)), pack: p2, off: 0, raw: half }],
    [{ off: 0, len: half, chunk: 0, chunkOff: 0 }, { off: half, len: half, chunk: 1, chunkOff: 0 }]);
  const recipeC = encodeRecipe(
    [{ sha: sha(c.subarray(0, half)), pack: p2, off: half, raw: half }, { sha: sha(c.subarray(half)), pack: p3, off: 0, raw: half }],
    [{ off: 0, len: half, chunk: 0, chunkOff: 0 }, { off: half, len: half, chunk: 1, chunkOff: 0 }]);
  // b's recipe and p1 are old in the org; c's recipe, p2 and p3 were quarantined.
  put(ok('recipes', bSha), recipeB, old);
  put(tk('recipes', cSha), recipeC, trashed);
  put(ok('packs', p1), new Uint8Array(p1Body), old);
  put(tk('packs', p2), p2Body, trashed);
  if (!opts.packGone) put(tk('packs', p3), new Uint8Array(p3Body), trashed);
  put(ok('blocks', wholeSha), whole, old);
  const stray = sha(`${tag}-stray-pack`);
  put(ok('packs', stray), new Uint8Array(4096), old);

  const map = (shas: string[]) => {
    const m = Buffer.alloc(12 + shas.length * 32);
    m.write('PTVM', 0, 'latin1'); m.writeUInt16LE(1, 4); m.writeUInt32LE(shas.length, 8);
    shas.forEach((s, i) => m.write(s, 12 + i * 32, 32, 'hex'));
    return new Uint8Array(m);
  };
  let seg = '';
  const commitFiles = (commit: string, shas: string[], t: string): string => {
    const m = map(shas);
    const mapSha = sha(m);
    const page = sha(`${tag}-page-${t}`);
    const idx = Buffer.alloc(20 + 39 + 4);
    idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
    idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(page, 23, 32, 'hex');
    const dir = `it/vol/${orgId}/${vol}/commits/${commit}/`;
    const img = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: BLOCK, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] }));
    put(`${dir}image.json`, img, old);
    put(`${dir}index.bin`, new Uint8Array(idx), old);
    put(ok('maps', mapSha), m, old);
    // The expired commit's segment has a format 3 locator, quarantined with the rest.
    if (t === 'expired') { seg = mapSha; put(tk('locs', mapSha), new TextEncoder().encode('PTVL'), trashed); }
    put(ok('idx', page), new Uint8Array(16), old);
    return sha(img);
  };
  const expiredImage = commitFiles(expired, [wholeSha, bSha, cSha], 'expired');
  const [headBlockSha, headBlock] = mk('head');
  put(ok('blocks', headBlockSha), headBlock, old);
  const headImage = commitFiles(head, [headBlockSha], 'head');

  const at = new Date(old);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, created_at)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 2, ${at})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, expired_at, created_at)
           VALUES (${expired}, ${vol}, ${orgId}, 1, NULL, true, 'fast', 'system', ${expiredImage}, ${sha('x1')}, 1073741824, true, ${new Date(now - 60 * H)}, ${at}),
                  (${head}, ${vol}, ${orgId}, 2, ${expired}, true, 'fast', 'system', ${headImage}, ${sha('x2')}, 1073741824, true, NULL, ${new Date(old + 1000)})`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  return { vol, head, expired, blocks, recipes: [bSha, cSha], packs: [p1, p2, p3], stray, seg };
}

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: 'usr_claim', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const post = (a: any, path: string, body: unknown, method = 'POST') =>
  a.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** Every object the expired commit reaches is back in the org namespace and reads byte for byte. */
function restorable(s: Seeded) {
  expect(s.recipes.map((r) => where('recipes', r))).toEqual(['org', 'org']);
  expect(s.packs.map((p) => where('packs', p))).toEqual(['org', 'org', 'org']);
  expect(where('locs', s.seg)).toBe('org');
  for (const [k, b] of s.blocks) expect(Buffer.compare(Buffer.from(readBlock(k)), Buffer.from(b))).toBe(0);
}

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, ACTOR);
  await setConfig(K.VOL_V1_ENABLED, true, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const org of orgs) {
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
    await pg`DELETE FROM volume_tags WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('format 2: restoring an expired commit claims its recipes and packs, and the next sweep keeps them', async () => {
  const a = await app();
  const s = await seed('restore');
  const r = await post(a, `/v1/volumes/${s.vol}/restore`, { to: s.expired });
  expect(r.status).toBe(200);
  const [row] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${s.expired}`;
  expect(row!.expired_at).toBeNull();
  restorable(s);
  // A sweep two trash windows on: what the claim copied back is old enough to
  // reclaim, so only the live set keeps it. The stray pack proves it swept.
  const { sweepOrgHoldingLease } = await import('./gc');
  const out = await sweepOrgHoldingLease(orgId, { now: Date.now() + 100 * H });
  expect(out?.reason).toBeUndefined();
  expect(where('packs', s.stray)).toBe('trash');
  expect(s.recipes.map((x) => where('recipes', x))).toEqual(['org', 'org']);
  expect(s.packs.map((p) => where('packs', p))).toEqual(['org', 'org', 'org']);
  expect(where('locs', s.seg)).toBe('org');
  restorable(s);
}, 60_000);

dbTest('format 2: tagging and forking an expired commit claim its recipes and packs', async () => {
  const a = await app();
  const t = await seed('tag');
  const r = await post(a, `/v1/volumes/${t.vol}/tags/keep`, { commit: t.expired }, 'PUT');
  expect(r.status).toBe(200);
  restorable(t);
  const f = await seed('fork');
  const r2 = await post(a, `/v1/volumes/${f.vol}/fork`, { at: f.expired, name: 'claimed-fork' });
  expect(r2.status).toBe(201);
  restorable(f);
}, 60_000);

dbTest('format 2: a pack gone from the org and its trash still answers 404, and nothing is marked retained', async () => {
  const a = await app();
  const s = await seed('gone', { packGone: true });
  const r = await post(a, `/v1/volumes/${s.vol}/restore`, { to: s.expired });
  expect(r.status).toBe(404);
  expect(JSON.stringify(await r.json())).toContain('data was reclaimed');
  const [row] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${s.expired}`;
  expect(row!.expired_at).not.toBeNull();
}, 60_000);
