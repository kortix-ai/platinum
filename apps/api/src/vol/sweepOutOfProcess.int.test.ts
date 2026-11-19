// The block sweep runs as its own unit (scripts/vol-sweep.ts), out of the
// control plane, so the CP's many deploys a day cannot stop it; a stop of the
// unit itself saves the run and lets the lease go, and the next start resumes.
// A stop that cannot finish in its bound still lets the lease go at once. The
// alert pages on a sweep that is stuck, not on one that is advancing.
//
// Real Postgres, real gc.ts IO, the real script as a child process, an
// in-process S3 that can slow or hold requests.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { evaluate, gather, readConfig } from '../../scripts/alert-cron';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();
let listDelayMs = 0;
/** While set, a GET of a key matching it waits for `release`. */
let hold: { match: RegExp; release: Promise<void>; seen: () => void } | null = null;
let blockLists = 0;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const lm = new Date(OLD).toUTCString();
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      if (prefix.includes('/blocks/')) blockLists++;
      if (listDelayMs) await Bun.sleep(listDelayMs);
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(OLD).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    if (req.method === 'GET' && hold && hold.match.test(key)) { hold.seen(); await hold.release; }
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
const S3_ENV = {
  PT_S3_BUCKET: `sweepoop-${crypto.randomUUID()}`,
  PT_S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
  PT_S3_REGION: 'test',
  PT_S3_PREFIX: 'it',
  PT_S3_ACCESS_KEY: 'test',
  PT_S3_SECRET_KEY: 'test',
};
Object.assign(process.env, S3_ENV);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let org = '';
let bigOrg = '';
const vol = 'vol_00000000000000000000OOPS1';
const commit = 'vc_00000000000000000000OOPS1';
const ok = (kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;
const LIVE = Array.from({ length: 40 }, (_, i) => sha(`oop-live${i}`));
const GARBAGE = Array.from({ length: 200 }, (_, i) => sha(`oop-garbage${i}`));
const progress = async () => {
  const [r] = await pg`SELECT value FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  return (r?.value ?? null) as { done: number[]; now: number } | null;
};
const lease = async () => (await pg`SELECT holder FROM leader_lease WHERE scope = 'vol-block-sweep'`)[0]?.holder ?? null;
const resetState = async () => {
  for (const b of GARBAGE) store.set(ok('blocks', b), new Uint8Array(100));
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  const map = Buffer.alloc(12 + LIVE.length * 32);
  map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(LIVE.length, 8);
  LIVE.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
  const idx = Buffer.alloc(20 + 39 + 4);
  idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
  idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(sha('oop-page'), 23, 32, 'hex');
  const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
  store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [sha('oop-map')] })));
  store.set(`${dir}index.bin`, new Uint8Array(idx));
  store.set(ok('maps', sha('oop-map')), new Uint8Array(map));
  store.set(ok('idx', sha('oop-page')), new Uint8Array(10));
  for (const b of LIVE) store.set(ok('blocks', b), new Uint8Array(100));
  await resetState();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${vol}, ${org}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${new Date(OLD)})`;
});
afterAll(async () => {
  hold = null;
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const o of [org, bigOrg].filter(Boolean)) {
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM volume_commits WHERE org_id = ${o}`;
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await pg.end();
});

/** The unit's ExecStart, as a child process on this database and bucket. */
function unitRun() {
  return Bun.spawn([process.execPath, 'scripts/vol-sweep.ts'], {
    cwd: join(import.meta.dir, '../..'),
    env: { ...process.env, ...S3_ENV, PT_SENTRY_DSN: '' },
    stdout: 'pipe', stderr: 'pipe',
  });
}
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await fn()) return;
  throw new Error(`timed out waiting for ${what}`);
};

dbTest('where its unit is installed the control plane does not schedule the sweep', async () => {
  const gc = await import('./gc');
  const dir = await mkdtemp(join(tmpdir(), 'vol-sweep-unit-'));
  try {
    const unit = join(dir, 'platinum-vol-sweep.timer');
    expect(gc.blockSweepOutOfProcess(unit)).toBe(false);
    await writeFile(unit, '[Timer]\n');
    expect(gc.blockSweepOutOfProcess(unit)).toBe(true);
    expect(gc.VOL_SWEEP_UNIT).toBe('/etc/systemd/system/platinum-vol-sweep.timer');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

dbTest('the unit runs the sweep to the end while control planes restart around it, and its own stop resumes', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  await resetState();
  listDelayMs = 15;
  try {
    // A run stopped by its unit (SIGTERM: a reboot, an operator).
    blockLists = 0;
    const first = unitRun();
    await until('the run to hold its lease and list', async () => blockLists > 60 && (await lease()) !== null);
    // A control plane on a box without the unit tries meanwhile: the unit holds the lease.
    expect(await gc.runBlockSweepIfDue()).toBeNull();
    expect(await gc.runBlockSweep()).toEqual([]);
    first.kill('SIGTERM');
    const code = await Promise.race([first.exited, Bun.sleep(30_000).then(() => 'hung')]);
    expect(code).toBe(0);
    expect(await lease()).toBeNull();
    const st = await gc.readLoop(gc.SWEEP_STATE);
    expect(st.lastSuccessAt).toBeUndefined();
    expect(st.interruptedAt).toBeGreaterThanOrEqual(st.lastRunAt!);
    const kept = (await progress())!;
    expect(kept.done.length).toBeGreaterThan(0);
    expect(kept.done.length).toBeLessThan(256);

    // The next start resumes on the same clock and finishes, however many
    // control-plane "deploys" (stop + start of the in-process sweep) happen meanwhile.
    const second = unitRun();
    let deploys = 0;
    while (await Promise.race([second.exited.then(() => false), Bun.sleep(200).then(() => true)])) {
      await gc.stopBlockSweep(1000);
      gc.resetBlockSweepStopForTests();
      deploys++;
    }
    expect(await second.exited).toBe(0);
    expect(deploys).toBeGreaterThan(3);
    const done = await gc.readLoop(gc.SWEEP_STATE);
    expect(done.lastSuccessAt).toBeGreaterThan(st.interruptedAt!);
    expect(await progress()).toBeNull();
    expect(await lease()).toBeNull();
    for (const b of GARBAGE) expect(store.has(ok('blocks', b))).toBe(false);
    for (const b of LIVE) expect(store.has(ok('blocks', b))).toBe(true);

    // Not due again for a day: a start exits at once.
    const idle = unitRun();
    expect(await Promise.race([idle.exited, Bun.sleep(30_000).then(() => 'hung')])).toBe(0);
    expect((await gc.readLoop(gc.SWEEP_STATE)).lastSuccessAt).toBe(done.lastSuccessAt);
  } finally { listDelayMs = 0; }
}, 180_000);

dbTest('a stop that cannot finish within its bound lets the lease go at once, and the run does not take it back', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 100 });
  await resetState();
  let release!: () => void;
  let seen!: () => void;
  const reached = new Promise<void>((r) => { seen = r; });
  // The volume's root, or its recorded reach once a run has stored one.
  hold = { match: new RegExp(`^it/vol/${org}/${vol}/.*(image\\.json|sweep-reach\\.bin)$`), release: new Promise<void>((r) => { release = r; }), seen: () => seen() };
  try {
    const run = gc.runBlockSweep();
    await reached;
    expect(await lease()).not.toBeNull();
    const t0 = Date.now();
    expect(await gc.stopBlockSweep(500)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await lease()).toBeNull();
    const st = await gc.readLoop(gc.SWEEP_STATE);
    expect(st.interruptedAt).toBeGreaterThanOrEqual(st.lastRunAt!);
    expect(gc.sweepRetryMs(st)).toBe(0);
    // Renewal ticks pass while the read is held: none takes the lease back.
    await Bun.sleep(500);
    expect(await lease()).toBeNull();
    hold = null;
    release();
    await run;
    expect(await lease()).toBeNull();
    expect((await gc.readLoop(gc.SWEEP_STATE)).lastSuccessAt).toBeUndefined();
    for (const b of GARBAGE) expect(store.has(ok('blocks', b))).toBe(true);
  } finally {
    hold = null;
    release?.();
    gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
    gc.resetBlockSweepStopForTests();
  }
}, 60_000);

dbTest('a running sweep records its progress for the alert', async () => {
  const gc = await import('./gc');
  gc.resetBlockSweepStopForTests();
  gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 100 });
  await resetState();
  listDelayMs = 5;
  try {
    const t0 = Date.now();
    await gc.runBlockSweep();
    const st = await gc.readLoop(gc.SWEEP_STATE);
    expect(st.lastSuccessAt).toBeGreaterThanOrEqual(t0);
    expect(Number(st.progressAt)).toBeGreaterThanOrEqual(t0);
  } finally {
    listDelayMs = 0;
    gc.setSweepLeaseForTests({ leaseS: 900, tickMs: 60_000 });
  }
}, 120_000);

dbTest('vol_sweep_stale stays quiet while a big fleet\'s sweep advances, and pages when it stops or passes its ceiling', async () => {
  // 9,000 live volumes (rows only), with the other fixtures on this database
  // between 5,000 and 10,000: two 36 h windows, a 72 h ceiling.
  bigOrg = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           SELECT 'vol_big' || lpad(g::text, 22, '0'), ${bigOrg}, 'v' || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)}
             FROM generate_series(1, 9000) g`;
  const n = Number((await pg`SELECT count(*)::int AS n FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL`)[0]!.n);
  expect(n).toBeGreaterThan(5_000);
  expect(n).toBeLessThanOrEqual(10_000);
  const H = 3_600_000;
  const state = async (lastSuccessAgoH: number, progressAgoH: number, shardAgoH: number | null) => {
    await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
    const now = Date.now();
    await pg`INSERT INTO region_state (key, value, updated_by) VALUES ('vol.gc.block_sweep',
             ${pg.json({ lastRunAt: now - 80 * H, lastSuccessAt: now - lastSuccessAgoH * H, progressAt: now - progressAgoH * H })}, 'test')`;
    if (shardAgoH !== null) {
      await pg`INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${'vol.gc.block_sweep.org.' + bigOrg},
               ${pg.json({ now: now - 70 * H, shards: 256, done: [0], bill: {}, counters: {} })}, 'test', ${new Date(now - shardAgoH * H)})`;
    }
    const g = await gather(pg, readConfig({}));
    expect(g.failed).toEqual([]);
    return evaluate(g.metrics, readConfig({})).filter((a) => a.key === 'vol_sweep_stale');
  };
  // 71 h without a completed run, beating 10 min ago: advancing, quiet.
  expect(await state(71, 0.2, 3)).toEqual([]);
  // The heartbeat is old but a shard finished 1 h ago: still advancing.
  expect(await state(71, 30, 1)).toEqual([]);
  // Nothing for 7 h: stuck.
  const stuck = await state(71, 7, 8);
  expect(stuck.length).toBe(1);
  expect(stuck[0]!.message).toContain('no progress for 7h');
  // Advancing, but past the 72 h ceiling for this many volumes.
  const slow = await state(73, 0.1, 0.5);
  expect(slow.length).toBe(1);
  expect(slow[0]!.message).toContain('72h ceiling');
  // Inside the window: quiet whatever the progress says.
  expect(await state(30, 20, null)).toEqual([]);
  await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep%'}`;
}, 120_000);
