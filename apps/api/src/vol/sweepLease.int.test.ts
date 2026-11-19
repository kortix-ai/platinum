// The block sweep holds its lease through a long stretch of work, and a run
// that loses it says so.
//
// Prod 2026-10-27 to 30: the sweep's lease was renewed only while the sweep
// had reported progress in the last half lease. A volume walk longer than that
// stopped the renewals, the next progress check threw 'sweep lease could not
// be renewed', and the run ended there without a line logged or a run
// recorded: every hour the same org, the same walk, the same silent stop, and
// no org after it swept for three days. Real Postgres, real gc.ts IO, and an
// in-process S3 whose commit roots are slow to read.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { Hono } from 'hono';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();
const LEASE_S = 2;
/** A commit root read this slow outlasts the whole lease (2 s) with no progress reported. */
const SLOW_ROOT_MS = 3_000;
let slowRoot = false;
let stealOnList = false;
let slowList = false;
/** While set, a LIST of blocks waits on it: a request that never answers. */
let hangList: Promise<void> | null = null;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const lm = new Date(OLD).toUTCString();
    if (req.method === 'GET' && slowRoot && key.endsWith('/image.json')) await Bun.sleep(SLOW_ROOT_MS);
    if (req.method === 'GET' && !key) {
      if (stealOnList) {
        // Another control plane takes the lease while this one lists.
        stealOnList = false;
        await pg`UPDATE leader_lease SET holder = 'another-control-plane', expires_at = now() + interval '1 hour' WHERE scope = 'vol-block-sweep'`;
      }
      if (slowList) await Bun.sleep(300);
      const prefix = u.searchParams.get('prefix') ?? '';
      if (hangList && prefix.includes('/blocks/')) await hangList;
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
process.env.PT_S3_BUCKET = `sweeplease-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let org = '';
const vol = 'vol_0000000000000000000LEASE1';
const commit = 'vc_00000000000000000000LEASE1';
const ok = (kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  const blocks = [sha('b0'), sha('b1')];
  const map = Buffer.alloc(12 + blocks.length * 32);
  map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(blocks.length, 8);
  blocks.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
  const idx = Buffer.alloc(20 + 39 + 4);
  idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
  idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(sha('page'), 23, 32, 'hex');
  const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
  store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [sha('map')] })));
  store.set(`${dir}index.bin`, new Uint8Array(idx));
  store.set(ok('maps', sha('map')), new Uint8Array(map));
  store.set(ok('idx', sha('page')), new Uint8Array(10));
  for (const b of blocks) store.set(ok('blocks', b), new Uint8Array(100));
  store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${vol}, ${org}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${new Date(OLD)})`;
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a volume walk longer than the lease keeps the lease, and the run completes and is recorded', async () => {
  const { runBlockSweep, readLoop, SWEEP_STATE, setSweepLeaseForTests } = await import('./gc');
  setSweepLeaseForTests({ leaseS: LEASE_S, tickMs: 100 });
  slowRoot = true;
  const startedAt = Date.now();
  try {
    const out = await runBlockSweep();
    const mine = out.find((r) => r.org === org);
    expect(mine?.reason).toBeUndefined();
    expect(mine?.ran).toBe(true);
  } finally { slowRoot = false; }
  expect(store.has(ok('blocks', sha('garbage')))).toBe(false);
  expect(store.has(ok('blocks', sha('b0')))).toBe(true);
  const st = await readLoop(SWEEP_STATE);
  expect(st.lastSuccessAt ?? 0).toBeGreaterThanOrEqual(startedAt);
}, 60_000);

dbTest('a run whose lease another control plane takes stops before deleting, and says so', async () => {
  const { runBlockSweep, readLoop, SWEEP_STATE, setSweepLeaseForTests } = await import('./gc');
  setSweepLeaseForTests({ leaseS: LEASE_S, tickMs: 100 });
  store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
  const before = (await readLoop(SWEEP_STATE)).lastSuccessAt;
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  slowList = true;
  stealOnList = true;
  try {
    const out = await runBlockSweep();
    expect(out.find((r) => r.org === org && r.ran)).toBeUndefined();
  } finally {
    console.error = orig;
    slowList = false;
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  }
  // Nothing deleted under a lease it no longer holds, no success recorded,
  // and a line that names the lease.
  expect(store.has(ok('blocks', sha('garbage')))).toBe(true);
  expect((await readLoop(SWEEP_STATE)).lastSuccessAt).toBe(before);
  expect(errors.some((l) => /\[vol-gc\] ALERT sweep/.test(l) && /lease/.test(l))).toBe(true);
}, 60_000);

// A run hung in one await (an S3 request that never answers) reports no
// progress. In process its lease lapsed; in the out-of-process unit nothing
// ended the run, which held the unit for its whole TimeoutStartSec. Past
// SWEEP_STALL_MS the run lets its lease go, is recorded interrupted, and the
// unit's onStall exits so the next tick resumes it at once.
dbTest('a run with no progress past the stall bound releases its lease, is recorded interrupted, and hands over to onStall', async () => {
  const { runBlockSweep, readLoop, SWEEP_STATE, setSweepLeaseForTests, sweepRetryMs, resetBlockSweepStopForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  setSweepLeaseForTests({ leaseS: 60, tickMs: 100, stallMs: 1_500 });
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  let unhang: () => void = () => {};
  hangList = new Promise<void>((r) => { unhang = r; });
  let stalls = 0;
  let stalled: () => void = () => {};
  const stalledP = new Promise<void>((r) => { stalled = r; });
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
  const run = runBlockSweep({ onStall: () => { stalls++; stalled(); } });
  try {
    await Promise.race([stalledP, Bun.sleep(20_000).then(() => { throw new Error('onStall never fired'); })]);
    expect(stalls).toBe(1);
    expect((await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`).length).toBe(0);
    const st = await readLoop(SWEEP_STATE);
    expect(st.interruptedAt).toBeGreaterThanOrEqual(st.lastRunAt!);
    expect(sweepRetryMs(st)).toBe(0);
    expect(errors.some((l) => l.includes('ALERT sweep: no progress') && l.includes('releasing its lease'))).toBe(true);
  } finally {
    hangList = null;
    unhang();
    await run.catch(() => {});
    console.error = orig;
    setSweepLeaseForTests({ leaseS: LEASE_S, tickMs: 100, stallMs: 60 * 60_000 });
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  }
  // The hung run deleted nothing once it let go, not even garbage.
  expect(store.has(ok('blocks', sha('garbage')))).toBe(true);
  expect(store.has(ok('blocks', sha('b0')))).toBe(true);
  expect(stalls).toBe(1);
}, 60_000);

// The renewal in flight when a run ends lands after the run's own DELETE. As
// an upsert it re-created the lease for the finished run, so the next run found
// it held and returned at once, doing nothing (CI 2026-10-31: the steal test
// above ended in ~10 ms, 2 of 4 runs; on prod it would idle the sweep for up
// to its 15 min lease). A renewal now only extends a lease its holder has.
dbTest('a renewal that lands after its run released the lease cannot bring it back', async () => {
  const { sweepLeaseForTests } = await import('./gc');
  const held = async () => (await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`).map((r) => r.holder);
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  try {
    expect(await sweepLeaseForTests.request('run-a')).toBe(true);
    expect(await sweepLeaseForTests.renew('run-a')).toBe(true);
    // Run A ends: its finally deletes the row it holds.
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep' AND holder = 'run-a'`;
    // Its last renewal, already in flight, lands now.
    expect(await sweepLeaseForTests.renew('run-a')).toBe(false);
    expect(await held()).toEqual([]);
    // So the next run starts, and a stray renewal of A's cannot take it over.
    expect(await sweepLeaseForTests.request('run-b')).toBe(true);
    expect(await sweepLeaseForTests.renew('run-a')).toBe(false);
    expect(await held()).toEqual(['run-b']);
  } finally {
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  }
});

// An operator's one-org run (POST /internal/admin/vol/gc/run with org_id)
// ran beside the real run without its lease, and at a future clock (now_ms)
// it saved a progress row over the real run's finished shards (prod: 96 of
// 256) that every later real run refused to resume, and recorded swept_at in
// the future. It now takes the lease, and a run at any clock of its own is detached.
dbTest('an admin one-org run waits for the sweep lease, and one at its own clock leaves the real run\'s progress and bill alone', async () => {
  const { adminRoute } = await import('../api/admin');
  const { resetBlockSweepStopForTests, setSweepLeaseForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: org, userId: 'usr_sweeplease', apiKeyId: 'key_sweeplease' }); await next(); });
  app.route('/a', adminRoute);
  const gcRun = (body: object) => app.request('/a/vol/gc/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const key = `vol.gc.block_sweep.org.${org}`;
  const row = async () => (await pg`SELECT value::text AS v, updated_at::text AS at FROM region_state WHERE key = ${key}`)[0] ?? null;
  const swept = async () => (await pg`SELECT swept_at::text AS s, unique_bytes::text AS b FROM volumes WHERE id = ${vol}`)[0];

  // The real run's progress for this org: 96 of 256 shards at its own clock.
  const real = { now: Date.now() - 3_600_000, savedAt: Date.now() - 60_000, shards: 256, done: Array.from({ length: 96 }, (_, i) => i), bill: {}, counters: { live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } };
  await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${key}, ${pg.json(real)}, 'test')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  try {
    // While a run holds the lease: refused.
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
    await pg`INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at) VALUES ('vol-block-sweep', 'the-real-run', now(), now(), now() + interval '1 hour')`;
    const busy = await gcRun({ org_id: org, retention: false, wait: true });
    expect(busy.status).toBe(409);
    expect((await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`)[0]?.holder).toBe('the-real-run');
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;

    // Free, five days ahead: it sweeps, but the real run's row and the bill are untouched.
    const before = await row();
    const bill = await swept();
    store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
    const res = await gcRun({ org_id: org, retention: false, wait: true, now_ms: Date.now() + 5 * 86_400_000 });
    expect(res.status).toBe(200);
    const out = await res.json() as { sweeps: Array<{ ran: boolean; reason?: string }> };
    expect(out.sweeps[0]!.reason).toBeUndefined();
    expect(out.sweeps[0]!.ran).toBe(true);
    expect(await row()).toEqual(before);
    expect(await swept()).toEqual(bill);
    // A real sweep for all that (the rig's trash cycle still works).
    expect(store.has(ok('blocks', sha('garbage')))).toBe(false);
    expect(store.has(ok('blocks', sha('b0')))).toBe(true);
    expect(await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`).toHaveLength(0);

    // Before the real run's clock: the row would read as ahead of it and be
    // discarded. Detached too, so the row and the bill stay.
    const past = await gcRun({ org_id: org, retention: false, wait: true, now_ms: real.now - 86_400_000 });
    expect(past.status).toBe(200);
    expect(((await past.json()) as { sweeps: Array<{ reason?: string }> }).sweeps[0]!.reason).toBeUndefined();
    expect(await row()).toEqual(before);
    expect(await swept()).toEqual(bill);
  } finally {
    await pg`DELETE FROM region_state WHERE key = ${key}`;
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  }
}, 60_000);

// The sweep takes minutes on a big org: the endpoint answers 202 with a run
// id at once and the run is polled. It holds the same lease as the daily run
// and the platinum-vol-sweep unit, so none of them runs beside it.
dbTest('an admin gc run answers 202 with an id, is polled to done, and never runs beside another sweep', async () => {
  const { adminRoute } = await import('../api/admin');
  const { resetBlockSweepStopForTests, setSweepLeaseForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: org, userId: 'usr_sweeplease', apiKeyId: 'key_sweeplease' }); await next(); });
  app.route('/a', adminRoute);
  const post = (body: object) => app.request('/a/vol/gc/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
    let release!: () => void;
    hangList = new Promise<void>((r) => { release = r; });
    const res = await post({ org_id: org, retention: false });
    expect(res.status).toBe(202);
    const { run_id } = await res.json() as { run_id: string };
    expect(run_id).toMatch(/^gcr_/);
    // Running: the lease is held, so a second run and the daily run are refused.
    expect((await post({ org_id: org, retention: false })).status).toBe(409);
    expect((await post({ retention: false })).status).toBe(409);
    const mid = await app.request(`/a/vol/gc/run/${run_id}`);
    expect(mid.status).toBe(202);
    expect(((await mid.json()) as { state: string }).state).toBe('running');
    release();
    hangList = null;
    let st: any;
    for (let i = 0; i < 400; i++) {
      const r = await app.request(`/a/vol/gc/run/${run_id}`);
      st = await r.json();
      if (st.state !== 'running') break;
      await Bun.sleep(100);
    }
    expect(st.state).toBe('done');
    expect(st.sweeps[0].ran).toBe(true);
    expect(await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`).toHaveLength(0);
    expect((await app.request('/a/vol/gc/run/gcr_nope')).status).toBe(404);
  } finally {
    hangList = null;
    await pg`DELETE FROM region_state WHERE key LIKE 'vol.gc.admin_run.%'`;
    await pg`DELETE FROM region_state WHERE key = ${`vol.gc.block_sweep.org.${org}`}`;
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  }
}, 60_000);
