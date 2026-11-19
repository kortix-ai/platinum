// vol.gc.block_sweep_paused stops a running sweep the way a shutdown does, and
// starts none while it is set; clearing it lets the sweep resume where it was.
//
// Prod 2026-10-30: the sweep had not completed in 3 days, every new control
// plane picked it up within minutes, and its S3 listing streams held ~1.9 GB of
// buffers in the process (heap snapshot) while it degraded. There was no way
// to stop it short of a deploy, which only handed it to the next process.
//
// Real Postgres, real gc.ts IO, an in-process S3 that flips the pause while a
// chosen shard is listed.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { K, loadConfig, setConfig, resetConfig } from '../config';
import { cleanupOrg, makeOrg } from '../test/factories';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();
/** Runs before a LIST of `prefix` is served. */
let onList: ((prefix: string) => void) | null = null;
const lists: string[] = [];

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
      onList?.(prefix);
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(OLD).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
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
process.env.PT_S3_BUCKET = `sweeppause-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let org = '';
const vol = 'vol_00000000000000000000PAUSE1';
const commit = 'vc_00000000000000000000PAUSE1';
const ok = (kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;
const LIVE = Array.from({ length: 40 }, (_, i) => sha(`live${i}`));
const GARBAGE = Array.from({ length: 200 }, (_, i) => sha(`garbage${i}`));
const blockLists = () => lists.filter((p) => p.startsWith(`it/vol/${org}/blocks/`)).map((p) => p.slice(-2));
const progress = async () => {
  const [r] = await pg`SELECT value FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  return (r?.value ?? null) as { done: number[] } | null;
};
const lease = async () => (await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`)[0]?.holder ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  const map = Buffer.alloc(12 + LIVE.length * 32);
  map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(LIVE.length, 8);
  LIVE.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
  const idx = Buffer.alloc(20 + 39 + 4);
  idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
  idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(sha('page'), 23, 32, 'hex');
  const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
  store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [sha('map')] })));
  store.set(`${dir}index.bin`, new Uint8Array(idx));
  store.set(ok('maps', sha('map')), new Uint8Array(map));
  store.set(ok('idx', sha('page')), new Uint8Array(10));
  for (const b of LIVE) store.set(ok('blocks', b), new Uint8Array(100));
  for (const b of GARBAGE) store.set(ok('blocks', b), new Uint8Array(100));
  await pg`DELETE FROM region_state WHERE key = 'vol.gc.block_sweep'`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${vol}, ${org}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${new Date(OLD)})`;
});
afterAll(async () => {
  server.stop(true);
  await resetConfig(K.VOL_BLOCK_SWEEP_PAUSED, 'sweepPause.int.test').catch(() => {});
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await cleanupOrg(pg, org);
  await pg.end();
});


dbTest('paused before a run: no sweep starts and nothing is listed', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  await loadConfig();
  await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, true, 'sweepPause.int.test');
  lists.length = 0;
  expect(await gc.runBlockSweep()).toEqual([]);
  expect(lists).toEqual([]);
  expect(await lease()).toBeNull();
  await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, false, 'sweepPause.int.test');
});

dbTest('the out-of-process unit says it is paused, by whom, and how to undo it, on every tick', async () => {
  await loadConfig();
  await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, true, 'sweepPause.int.test');
  try {
    const p = Bun.spawn([process.execPath, 'scripts/vol-sweep.ts'], {
      cwd: join(import.meta.dir, '../..'),
      env: { ...process.env, PT_SENTRY_DSN: '' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
    expect(code).toBe(0);
    expect(out).toContain('[vol-gc] block sweep paused by vol.gc.block_sweep_paused (set by sweepPause.int.test at ');
    expect(out).toContain('Undo: DELETE /internal/admin/config/vol.gc.block_sweep_paused');
    expect(await lease()).toBeNull();
  } finally {
    await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, false, 'sweepPause.int.test');
  }
}, 60_000);

dbTest('a pause mid-org stops like a shutdown; clearing it resumes the saved shards', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, false, 'sweepPause.int.test');
  lists.length = 0;
  let seen = 0;
  let pausing: Promise<unknown> | null = null;
  onList = (p) => {
    if (!p.startsWith(`it/vol/${org}/blocks/`) || pausing) return;
    if (++seen >= 70) pausing = setConfig(K.VOL_BLOCK_SWEEP_PAUSED, true, 'sweepPause.int.test');
  };
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  let out;
  try { out = await gc.runBlockSweep(); } finally { console.error = orig; onList = null; }
  await pausing;
  // Stopped, not aborted: no org result, no page, no lease alert.
  expect(out.find((r) => r.org === org)).toBeUndefined();
  expect(errors.filter((l) => /ALERT/.test(l))).toEqual([]);
  expect(await lease()).toBeNull();
  const st = await gc.readLoop(gc.SWEEP_STATE);
  expect(st.lastSuccessAt).toBeUndefined();
  expect(st.interruptedAt).toBeGreaterThanOrEqual(st.lastRunAt!);
  const kept = (await progress())!;
  expect(kept.done.length).toBeGreaterThanOrEqual(64);
  expect(kept.done.length).toBeLessThan(256);

  // Still paused: a new run does nothing.
  lists.length = 0;
  expect(await gc.runBlockSweep()).toEqual([]);
  expect(lists).toEqual([]);

  // Cleared: the next run lists only the shards that were left, and completes.
  await setConfig(K.VOL_BLOCK_SWEEP_PAUSED, false, 'sweepPause.int.test');
  const second = await gc.runBlockSweep();
  const mine = second.find((r) => r.org === org);
  expect(mine?.reason).toBeUndefined();
  expect(mine?.resumed).toBe(true);
  const relisted = blockLists().map((h) => parseInt(h, 16));
  expect(relisted.filter((i) => kept.done.includes(i))).toEqual([]);
  expect(relisted.length + kept.done.length).toBe(256);
  for (const b of GARBAGE) expect(store.has(ok('blocks', b))).toBe(false);
  for (const b of LIVE) expect(store.has(ok('blocks', b))).toBe(true);
  expect((await gc.readLoop(gc.SWEEP_STATE)).lastSuccessAt).toBeGreaterThan(st.interruptedAt!);
}, 60_000);
