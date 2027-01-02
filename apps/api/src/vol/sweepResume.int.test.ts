// A big org's block sweep must finish however often the database fails it.
//
// Prod 2026-10-27..29: the sweep had not completed for 46 h. The big orgs'
// passes aborted every run on a statement timeout or on the connections a
// deploy closes, their saved progress never got past `done: []`, and every
// retry walked and listed the org from the start again. A failed statement
// cost the whole org pass, and a progress save that failed once stopped every
// later save of that pass.
//
// Real Postgres, real gc.ts IO, an in-process S3 that has the database drop
// this process's connections at a chosen request. Each faulted org is compared
// with an identical org swept without faults: the same bill, the same
// reclaim, and a stopped run resumes the shards it had left.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();
/** Runs before the S3 request `key` (a LIST's prefix for a listing) is served. */
let hook: ((method: string, key: string) => Promise<void>) | null = null;
const lists: string[] = [];

const killConnections = async () => {
  const r = await pg`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
                      WHERE application_name IN (${`platinum-cp-${process.pid}`}, ${`platinum-cp-ctl-vms-crons-${process.pid}`}, ${`platinum-cp-sweep-${process.pid}`})`;
  return r[0]!.n as number;
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const lm = new Date(OLD).toUTCString();
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      lists.push(prefix);
      if (hook) await hook('LIST', prefix);
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(OLD).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    if (hook) await hook(req.method, key);
    const o = store.get(key);
    if (req.method === 'GET') return o ? new Response(o, { headers: { 'last-modified': lm } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': lm, 'content-length': String(o.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, s);
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, new Uint8Array(await req.arrayBuffer()));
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

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const VOLS = 3;
/** Expired commit rows ahead of volume 0's one retained commit, all at its created_at: more than a roots() page. */
const EXPIRED = 2600;
const SHARDS = { shards: 16, shardsPerPass: 4 };
type Seeded = { org: string; vols: string[]; garbage: string[]; live: string[] };
const seeded: Seeded[] = [];
const ok = (org: string, kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;

/** An org of VOLS volumes, one retained commit each, sharing some blocks, plus old unreferenced blocks. */
async function seed(tag: string): Promise<Seeded> {
  const org = await makeOrg(pg);
  const vols: string[] = [];
  const live: string[] = [];
  const shared = Array.from({ length: 5 }, (_, i) => sha(`${tag}-shared-${i}`));
  for (let v = 0; v < VOLS; v++) {
    const vol = `vol_${tag}${v}`.padEnd(30, '0');
    const commit = `vc_${tag}${v}`.padEnd(29, '0');
    vols.push(vol);
    const blocks = [...shared, ...Array.from({ length: 40 }, (_, i) => sha(`${tag}-v${v}-b${i}`))];
    const map = Buffer.alloc(12 + blocks.length * 32);
    map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(blocks.length, 8);
    blocks.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
    const mapSha = sha(`${tag}-map-${v}`);
    const page = sha(`${tag}-page-${v}`);
    const idx = Buffer.alloc(20 + 39 + 4);
    idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
    idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(page, 23, 32, 'hex');
    const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
    store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] })));
    store.set(`${dir}index.bin`, new Uint8Array(idx));
    store.set(ok(org, 'maps', mapSha), new Uint8Array(map));
    store.set(ok(org, 'idx', page), new Uint8Array(10 + v));
    blocks.forEach((b, i) => { store.set(ok(org, 'blocks', b), new Uint8Array(100 + i)); live.push(b); });
    const at = new Date(OLD + v * 1000);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
             VALUES (${vol}, ${org}, ${'v' + v}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${at})`;
    if (v === 0) {
      // Expired history at the retained commit's own created_at: the root
      // read pages through all of it, ties included, to find the one kept.
      await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, expired_at, created_at)
               SELECT ${`vc_${tag}x`} || lpad(g::text, 8, '0'), ${vol}, ${org}, false, 'fast', 'system', ${sha('gone')}, ${sha('gone')}, 1073741824, true, ${at}, ${at}
                 FROM generate_series(1, ${EXPIRED}) g`;
    }
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
             VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${at})`;
  }
  const garbage = Array.from({ length: 24 }, (_, i) => sha(`${tag}-garbage-${i}`));
  for (const g of garbage) store.set(ok(org, 'blocks', g), new Uint8Array(100));
  const s = { org, vols, garbage, live: [...new Set(live)] };
  seeded.push(s);
  return s;
}

const bills = async (s: Seeded) => {
  const rows = await pg`SELECT id, unique_bytes::bigint AS b FROM volumes WHERE org_id = ${s.org}`;
  const by = new Map(rows.map((r: any) => [r.id, Number(r.b)]));
  return s.vols.map((v) => by.get(v));
};
const progress = async (org: string) => {
  const [r] = await pg`SELECT value FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  return (r?.value ?? null) as { done: number[] } | null;
};
const reclaimed = (s: Seeded) => {
  expect(s.garbage.filter((g) => store.has(ok(s.org, 'blocks', g)))).toEqual([]);
  expect(s.live.filter((b) => !store.has(ok(s.org, 'blocks', b)))).toEqual([]);
};

let control: Seeded;
let controlBill: Array<number | undefined> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const gc = await import('./gc');
  (gc as any).setSweepDbRetryWaits?.([100, 300, 1000]);
  control = await seed('ctl');
  const r = await gc.sweepOrg(control.org, SHARDS);
  expect(r.reason).toBeUndefined();
  controlBill = await bills(control);
  expect(controlBill.every((b) => (b ?? 0) > 0)).toBe(true);
  reclaimed(control);
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const s of seeded) {
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${s.org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${s.org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${s.org}`;
    await pg`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + s.org}`;
    await cleanupOrg(pg, s.org);
  }
  await pg.end();
});

dbTest('connections dropped while the org is walked: the statement is retried and the pass finishes', async () => {
  const { sweepOrg } = await import('./gc');
  const s = await seed('wlk');
  let killed = 0;
  hook = async (method, key) => {
    if (method === 'GET' && key.endsWith(`${s.vols[1]}/commits/${`vc_wlk1`.padEnd(29, '0')}/image.json`) && !killed) killed = await killConnections();
  };
  try {
    const r = await sweepOrg(s.org, SHARDS);
    expect(killed).toBeGreaterThan(0);
    expect(r.reason).toBeUndefined();
    expect(r.ran).toBe(true);
    expect(r.paused).toBeUndefined();
  } finally { hook = null; }
  reclaimed(s);
  expect(await bills(s)).toEqual(controlBill);
  expect(await progress(s.org)).toBeNull();
}, 60_000);

dbTest('connections dropped after the first shard: its progress and every later shard\'s are kept, and the pass finishes', async () => {
  const { sweepOrg } = await import('./gc');
  const s = await seed('shd');
  let killed = 0;
  // The first shard of the second pass: four shards are done and saved, and
  // the next save, the next pass's reads, both meet a dropped connection.
  hook = async (method, key) => {
    if (method === 'LIST' && key === `it/vol/${s.org}/blocks/4` && !killed) killed = await killConnections();
  };
  try {
    const r = await sweepOrg(s.org, SHARDS);
    expect(killed).toBeGreaterThan(0);
    expect(r.reason).toBeUndefined();
    expect(r.ran).toBe(true);
  } finally { hook = null; }
  reclaimed(s);
  expect(await bills(s)).toEqual(controlBill);
  expect(await progress(s.org)).toBeNull();
}, 60_000);

dbTest('a run stopped mid-pass (a deploy) resumes the shards it had left and bills each shard once', async () => {
  const { sweepOrg } = await import('./gc');
  const { SweepAbort } = await import('./sweep');
  const s = await seed('dep');
  // Stop the process's sweep once the third pass starts listing: what the
  // first two passes finished is all the next run may skip.
  let stop = false;
  hook = async (method, key) => { if (method === 'LIST' && key === `it/vol/${s.org}/blocks/8`) stop = true; };
  const first = await sweepOrg(s.org, { ...SHARDS, alive: () => { if (stop) throw new SweepAbort('the control plane is shutting down'); } });
  hook = null;
  // The stop, not anything else: the earlier tests ended this process's
  // connections, and a fault they left behind aborts the run before its first
  // shard (CI 2026-10-30, `done: []`).
  expect(first.reason).toMatch(/aborted.*shutting down/);
  const kept = (await progress(s.org))!;
  expect(kept.done).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  // Nothing billed for an unfinished pass.
  expect((await bills(s)).every((b) => !b)).toBe(true);

  lists.length = 0;
  const second = await sweepOrg(s.org, SHARDS);
  expect(second.reason).toBeUndefined();
  expect(second.resumed).toBe(true);
  const listed = new Set(lists.filter((p) => p.startsWith(`it/vol/${s.org}/blocks/`)).map((p) => p.slice(-1)));
  expect([...listed].sort()).toEqual(['8', '9', 'a', 'b', 'c', 'd', 'e', 'f']);
  reclaimed(s);
  // The shards of both runs, each counted once.
  expect(await bills(s)).toEqual(controlBill);
  expect(await progress(s.org)).toBeNull();

  // A later run with nothing changed measures the same and bills no growth.
  const intervals = await pg`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id = ${s.org}`;
  const again = await sweepOrg(s.org, SHARDS);
  expect(again.reason).toBeUndefined();
  expect(await bills(s)).toEqual(controlBill);
  const after = await pg`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id = ${s.org}`;
  expect(after[0]!.n).toBe(intervals[0]!.n);
}, 60_000);

// Format 2: blocks in the shards the first run finished name packs in a shard
// it left. The resumed run resolves those blocks again (a done shard's blocks
// are not in its pass spill): the packs stay, a stray old pack goes, and the
// bill is the uninterrupted run's.
const recipe = (packs: string[]) => {
  const b = Buffer.alloc(12 + packs.length * 32 + 8);
  b.write('PTVR', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(packs.length, 8);
  packs.forEach((p, i) => b.write(p, 12 + i * 32, 32, 'hex'));
  return new Uint8Array(b);
};
const packIn = (lead: string, tag: string) => { for (let i = 0; ; i++) { const s = sha(`${tag}:${i}`); if (s.startsWith(lead)) return s; } };
async function seedChunked(tag: string): Promise<Seeded & { packs: string[]; stray: string }> {
  const s = await seed(tag);
  await pg`UPDATE volumes SET vol_format = 2 WHERE org_id = ${s.org}`;
  // Every live block in shards 0-7 is a recipe over one pack in shard f.
  const early = s.live.filter((b) => b[0]! < '8');
  const packs = early.map((b, i) => packIn('f', `${tag}-pack-${i % 3}`));
  early.forEach((b, i) => {
    store.delete(ok(s.org, 'blocks', b));
    store.set(ok(s.org, 'recipes', b), recipe([packs[i]!]));
  });
  for (const p of new Set(packs)) store.set(ok(s.org, 'packs', p), new Uint8Array(5000));
  const stray = packIn('f', `${tag}-stray`);
  store.set(ok(s.org, 'packs', stray), new Uint8Array(5000));
  return { ...s, packs: [...new Set(packs)], stray };
}
const reclaimedChunked = (s: Seeded & { packs: string[]; stray: string }) => {
  expect(s.packs.filter((p) => !store.has(ok(s.org, 'packs', p)))).toEqual([]);
  expect(store.has(ok(s.org, 'packs', s.stray))).toBe(false);
  expect(s.garbage.filter((g) => store.has(ok(s.org, 'blocks', g)))).toEqual([]);
  expect(s.live.filter((b) => !store.has(ok(s.org, 'blocks', b)) && !store.has(ok(s.org, 'recipes', b)))).toEqual([]);
};

dbTest('format 2: a run stopped after the shards of its blocks resumes and keeps the packs they name', async () => {
  const { sweepOrg } = await import('./gc');
  const { SweepAbort } = await import('./sweep');
  const s = await seedChunked('cdp');
  let stop = false;
  hook = async (method, key) => { if (method === 'LIST' && key === `it/vol/${s.org}/blocks/8`) stop = true; };
  const first = await sweepOrg(s.org, { ...SHARDS, alive: () => { if (stop) throw new SweepAbort('the control plane is shutting down'); } });
  hook = null;
  expect(first.reason).toMatch(/aborted.*shutting down/);
  // The blocks' shards are done; the packs' shard (f) is not.
  const kept = (await progress(s.org))!.done;
  expect(kept.slice(0, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(kept).not.toContain(15);
  const second = await sweepOrg(s.org, SHARDS);
  expect(second.reason).toBeUndefined();
  expect(second.resumed).toBe(true);
  reclaimedChunked(s);
  expect(second.walk!.recipeReads).toBe(s.live.filter((b) => b[0]! < '8').length);
  const got = await bills(s);
  expect(got.every((b) => (b ?? 0) > 0)).toBe(true);
  // An uninterrupted run over the same org measures what the two calls billed.
  const again = await sweepOrg(s.org, SHARDS);
  expect(again.reason).toBeUndefined();
  expect(again.resumed).toBeUndefined();
  reclaimedChunked(s);
  expect(await bills(s)).toEqual(got);
}, 60_000);
