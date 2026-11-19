// The block sweep converges however often the control plane is redeployed.
//
// Prod 2026-10-30: the CP restarted ~12 times a day. Each restart killed the
// in-process run, its lease stayed until it expired (15 min), the next run
// waited out the hour's retry, and a big org made a pass or two between
// restarts: the sweep had not completed for 3 days. A shutdown now stops the
// run at its next progress check, saves its shards, lets its lease go and
// records the run interrupted, so the next control plane resumes at once.
//
// Real Postgres, real gc.ts IO, an in-process S3 that triggers the shutdown
// while a chosen shard is listed.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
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
process.env.PT_S3_BUCKET = `sweepstop-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let org = '';
const vol = 'vol_000000000000000000000STOP1';
const commit = 'vc_000000000000000000000STOP1';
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
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await cleanupOrg(pg, org);
  await pg.end();
});

/** One control plane's run, shut down once `stopAfter` more block shards have started listing. */
async function runUntilShutdown(stopAfter: number) {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  let seen = 0;
  // Assigned only inside the onList callback, which control-flow analysis
  // cannot see: a plain `= null` narrows `stopped` below to `null` for tsc.
  let stopping = null as Promise<boolean> | null;
  onList = (p) => {
    if (!p.startsWith(`it/vol/${org}/blocks/`) || stopping) return;
    if (++seen >= stopAfter) stopping = gc.stopBlockSweep(10_000);
  };
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  try {
    const out = await gc.runBlockSweep();
    return { out, stopped: stopping ? await stopping : null, errors };
  } finally {
    console.error = orig;
    onList = null;
  }
}

dbTest('a shutdown mid-org saves its shards, lets the lease go, and the next control plane resumes at once', async () => {
  const gc = await import('./gc');
  gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  lists.length = 0;
  const first = await runUntilShutdown(70);
  expect(first.stopped).toBe(true);
  // Stopped, not aborted: no page for the org and no lease alert.
  expect(first.out.find((r) => r.org === org)).toBeUndefined();
  expect(first.errors.filter((l) => /ALERT/.test(l))).toEqual([]);
  // The lease is gone, the run recorded interrupted and due again now.
  expect(await lease()).toBeNull();
  const st = await gc.readLoop(gc.SWEEP_STATE);
  expect(st.lastSuccessAt).toBeUndefined();
  expect(st.interruptedAt).toBeGreaterThanOrEqual(st.lastRunAt!);
  expect(gc.sweepRetryMs(st)).toBe(0);
  expect(gc.loopDue(st, Date.now(), 24 * 3_600_000, gc.sweepRetryMs(st))).toBe(true);
  // What finished is saved: the passes before the stop, at least.
  const kept = (await progress())!;
  expect(kept.done.length).toBeGreaterThanOrEqual(64);
  expect(kept.done.length).toBeLessThan(256);

  // The next control plane takes the lease at once and lists only what was left.
  const firstListed = new Set(blockLists());
  lists.length = 0;
  gc.resetBlockSweepStopForTests();
  const second = await gc.runBlockSweep();
  const mine = second.find((r) => r.org === org);
  expect(mine?.reason).toBeUndefined();
  expect(mine?.resumed).toBe(true);
  const relisted = blockLists().map((h) => parseInt(h, 16));
  expect(relisted.filter((i) => kept.done.includes(i))).toEqual([]);
  expect(relisted.length + kept.done.length).toBe(256);
  expect(firstListed.size).toBeGreaterThanOrEqual(64);
  for (const b of GARBAGE) expect(store.has(ok('blocks', b))).toBe(false);
  for (const b of LIVE) expect(store.has(ok('blocks', b))).toBe(true);
  const done = await gc.readLoop(gc.SWEEP_STATE);
  expect(done.lastSuccessAt).toBeGreaterThan(st.interruptedAt!);
  expect(gc.sweepRetryMs(done)).toBe(3_600_000);
  expect(await progress()).toBeNull();
  expect(await lease()).toBeNull();
}, 120_000);

dbTest('repeated shutdowns still converge to a recorded success', async () => {
  const gc = await import('./gc');
  for (const b of GARBAGE) store.set(ok('blocks', b), new Uint8Array(100));
  await pg`DELETE FROM region_state WHERE key = 'vol.gc.block_sweep'`;
  const before = Date.now();
  let runs = 0;
  for (; runs < 40; runs++) {
    const st = await gc.readLoop(gc.SWEEP_STATE);
    if (st.lastSuccessAt !== undefined) break;
    // Every restart is due at once: the interrupted run left no wait.
    expect(gc.loopDue(st, Date.now(), 24 * 3_600_000, gc.sweepRetryMs(st))).toBe(true);
    const r = await runUntilShutdown(24);
    expect(r.errors.filter((l) => /ALERT/.test(l))).toEqual([]);
    expect(await lease()).toBeNull();
  }
  // Each run kept what it finished: about 256 / 24 runs, not one restart-length pass forever.
  expect(runs).toBeGreaterThan(2);
  expect(runs).toBeLessThan(20);
  const st = await gc.readLoop(gc.SWEEP_STATE);
  expect(st.lastSuccessAt).toBeGreaterThanOrEqual(before);
  for (const b of GARBAGE) expect(store.has(ok('blocks', b))).toBe(false);
  for (const b of LIVE) expect(store.has(ok('blocks', b))).toBe(true);
  expect(await progress()).toBeNull();
}, 180_000);

dbTest('a completed run records its success through failed writes, and keeps the heartbeat beside it', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  for (const b of GARBAGE) store.set(ok('blocks', b), new Uint8Array(100));
  // The heartbeat a running sweep writes, already there when the run ends.
  await pg`INSERT INTO region_state (key, value, updated_by) VALUES ('vol.gc.block_sweep', ${pg.json({ progressAt: 12345 })}, 'test')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  // The database refuses the first two writes of the run's success (a
  // sequence: it counts across the failed statements' rollbacks).
  await pg.unsafe(`DROP SEQUENCE IF EXISTS sweep_success_faults`);
  await pg.unsafe(`CREATE SEQUENCE sweep_success_faults`);
  await pg.unsafe(`
    CREATE OR REPLACE FUNCTION sweep_success_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.key = 'vol.gc.block_sweep' AND NEW.value ? 'lastSuccessAt' AND nextval('sweep_success_faults') <= 2 THEN
        RAISE EXCEPTION 'injected: the database refused the write';
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE OR REPLACE TRIGGER sweep_success_fault BEFORE INSERT OR UPDATE ON region_state FOR EACH ROW EXECUTE FUNCTION sweep_success_fault()`);
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
  try {
    const out = await gc.runBlockSweep();
    expect(out.find((r) => r.org === org)?.reason).toBeUndefined();
  } finally {
    console.warn = orig;
    await pg.unsafe(`DROP TRIGGER IF EXISTS sweep_success_fault ON region_state`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS sweep_success_fault()`);
    await pg.unsafe(`DROP SEQUENCE IF EXISTS sweep_success_faults`);
  }
  expect(warns.filter((l) => l.includes('sweep state (completed)') && l.includes('retrying')).length).toBe(2);
  const st = await gc.readLoop(gc.SWEEP_STATE);
  expect(st.lastSuccessAt).toBeGreaterThan(st.lastRunAt!);
  expect(st.progressAt).toBe(12345);
  expect(st.orgs).toBeGreaterThanOrEqual(1);
}, 120_000);
