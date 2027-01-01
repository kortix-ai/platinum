// A connected bucket imported into a shared volume at scale, end to end,
// with a crash in the middle: the numbers the paged import is judged by.
//
//   bun scripts/vol-source-scale-bench.ts run
//
// It needs (all local, nothing remote):
//   DATABASE_URL            a migrated Postgres (bun run db:migrate)
//   PT_TEST_S3_ENDPOINT     an S3-compatible server on loopback (+ PT_TEST_S3_ACCESS_KEY / _SECRET_KEY)
//   Go                      to build hosts/sharedfs (metad and its file API)
//   BENCH_KV=pg + SFS_PG_DSN  metad on the Postgres store production runs (initialized once with
//                           `sharedfs metad-init`); default mem, the volatile test store, whose
//                           writes slow as the volume grows (local: 645 -> 80 files/s from 4k to 20k files)
//   BENCH_SMALL=50000 BENCH_LARGE=3 BENCH_LARGE_MIB=512 BENCH_CONCURRENCY=16 BENCH_DIR=<scratch>
//
// What it does: seeds the bucket (BENCH_SMALL objects of 1-4 KiB, then
// BENCH_LARGE objects of BENCH_LARGE_MIB in the middle of the listing),
// starts metad, creates an org, a shared volume and a source over the real
// schema, and runs the import in a worker process (the control plane's own
// service code: claim, lease, mover, records). When the run reaches the page
// that holds the large objects, the worker is killed (SIGKILL: no clean-up),
// the lease is expired as a lapsed one would be, and a second worker claims
// the run and finishes it from its checkpoint. A verify run then compares
// the bucket with the volume. Prints one JSON line of measurements.
//
// The bucket is reached through the test transport seam (loopback over
// http): production refuses both (net/publicEgress.ts). The org's credit
// check is answered "ok" (a bench org holds no credit).

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

const MODE = process.argv[2] ?? 'run';
const SMALL = Number(process.env.BENCH_SMALL ?? 50_000);
const LARGE = Number(process.env.BENCH_LARGE ?? 3);
const LARGE_MIB = Number(process.env.BENCH_LARGE_MIB ?? 512);
const CONC = Number(process.env.BENCH_CONCURRENCY ?? 16);
const DIR = resolve(process.env.BENCH_DIR ?? '/tmp/vol-source-bench');
const BUCKET = process.env.BENCH_BUCKET ?? 'pt-scale-bench';
const PREFIX = `scale-${SMALL}-${LARGE}x${LARGE_MIB}/`;
const S3 = process.env.PT_TEST_S3_ENDPOINT ?? '';
const S3_KEYS = { accessKeyId: process.env.PT_TEST_S3_ACCESS_KEY ?? '', secretAccessKey: process.env.PT_TEST_S3_SECRET_KEY ?? '' };
const loopback = (url: string, init: any) => fetch(url, { ...init, redirect: 'manual', ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}) });
const half = Math.floor(SMALL / 2);
const smallKey = (i: number) => `${PREFIX}${i < half ? 'a' : 'c'}/${String(i).padStart(7, '0')}.bin`;
const largeKey = (i: number) => `${PREFIX}b/large-${i}.bin`;

async function freePort(): Promise<number> {
  return new Promise((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => ok(p)); }); });
}
const log = (...a: unknown[]) => console.error(`[bench ${new Date().toISOString().slice(11, 19)}]`, ...a);

async function each<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let x = q.shift(); x !== undefined; x = q.shift()) await fn(x); }));
}

async function seed() {
  const { BucketClient } = await import('../src/vol/source/bucket');
  const { AwsV4Signer } = await import('aws4fetch');
  const mk = await new AwsV4Signer({ method: 'PUT', url: `${S3}/${BUCKET}`, service: 's3', region: 'us-east-1', ...S3_KEYS }).sign();
  const st = (await fetch(mk.url, { method: 'PUT', headers: mk.headers })).status;
  if (st !== 200 && st !== 409) throw new Error(`create bucket: ${st}`);
  const c = new BucketClient({ endpoint: S3, region: 'us-east-1', bucket: BUCKET }, S3_KEYS, loopback);
  const have = new Set<string>();
  for (let tok: string | null = null, first = true; first || tok; first = false) {
    const p = await c.list(PREFIX, tok, 1000);
    for (const o of p.objects) have.add(o.key);
    tok = p.next;
  }
  const t0 = Date.now();
  const todo = Array.from({ length: SMALL }, (_, i) => i).filter((i) => !have.has(smallKey(i)));
  log(`seed: ${have.size} present, ${todo.length} small to put`);
  await each(todo, 64, async (i) => {
    const b = crypto.getRandomValues(new Uint8Array(1024 + (i * 7919) % 3072));
    await c.put(smallKey(i), b, { size: b.byteLength });
  });
  for (let i = 0; i < LARGE; i++) {
    if (have.has(largeKey(i))) continue;
    const size = LARGE_MIB * 1024 * 1024;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent >= size) { ctl.close(); return; }
        const n = Math.min(1024 * 1024, size - sent);
        const b = new Uint8Array(n);
        for (let o = 0; o < n; o += 65536) crypto.getRandomValues(b.subarray(o, Math.min(n, o + 65536)));
        sent += n;
        ctl.enqueue(b);
      },
    });
    await c.put(largeKey(i), body, { size });
  }
  log(`seed: done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

function env() {
  return {
    ...process.env,
    PT_SECRETS_ACTIVE_KID: 'BENCH',
    PT_SECRETS_KEY_BENCH: process.env.PT_SECRETS_KEY_BENCH ?? 'ab'.repeat(32),
  };
}

/** One control plane's share of the run: claim it, drive it until it settles (or this process is killed). */
async function worker(runId: string) {
  const { loadConfig } = await import('../src/config');
  await loadConfig();
  const svc = await import('../src/vol/source/service');
  svc.__setSourceTransportForTests(loopback);
  svc.__setRunCreditCheckForTests(async () => null);
  const { db } = await import('../src/db/client');
  const { sql } = await import('drizzle-orm');
  svc.kickRun(runId);
  for (;;) {
    await Bun.sleep(500);
    const [r] = await db.execute(sql`SELECT state FROM volume_source_runs WHERE id = ${runId}`) as any[];
    if (r.state === 'queued') svc.kickRun(runId);
    if (r.state !== 'queued' && r.state !== 'running') break;
  }
  process.exit(0);
}

async function run() {
  process.env.PT_SECRETS_ACTIVE_KID = 'BENCH';
  process.env.PT_SECRETS_KEY_BENCH ??= 'ab'.repeat(32);
  mkdirSync(DIR, { recursive: true });
  await seed();
  // metad: memory store, its file API; outlives the workers.
  const bin = join(DIR, 'sharedfs');
  if (!existsSync(bin)) {
    const b = spawnSync('go', ['build', '-o', bin, './cmd/sharedfs'], { cwd: resolve(import.meta.dir, '../../../hosts/sharedfs'), encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`go build: ${b.stderr}`);
  }
  const [ops, http, files] = [await freePort(), await freePort(), await freePort()];
  const token = `bench-${crypto.randomUUID()}`;
  const chunks = join(DIR, `chunks-${Date.now()}`);
  const kv = process.env.BENCH_KV === 'pg' ? ['-kv', 'pg'] : ['-kv', 'mem'];
  const metad = spawn(bin, ['metad', ...kv, '-listen', `127.0.0.1:${ops}`, '-http', `127.0.0.1:${http}`, '-files', `127.0.0.1:${files}`, '-chunks', chunks, '-fsync=false'],
    { env: { ...process.env, SFS_FILES_TOKEN: token }, stdio: ['ignore', 'ignore', 'ignore'] });
  const filesUrl = `http://127.0.0.1:${files}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${filesUrl}/healthz`)).ok) break; } catch { /* starting */ } await Bun.sleep(100); }
  process.env.PT_SHAREDFS_FILES_URL = filesUrl;
  process.env.PT_SHAREDFS_FILES_TOKEN = token;

  const { db } = await import('../src/db/client');
  const { sql } = await import('drizzle-orm');
  const { sealSourceKeys } = await import('../src/vol/source/keys');
  const { ulid } = await import('ulid');
  const q = async (s: any) => await db.execute(s) as any[];
  const org = `org_bench_${ulid().toLowerCase()}`;
  await q(sql`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${org}, ${org}, ${org}, now())`);
  const vol = `vol_bench_${ulid().toLowerCase()}`.slice(0, 40);
  await q(sql`INSERT INTO volumes (id, org_id, name, size_gb, max_bytes, state, type, driver, fs_type)
              VALUES (${vol}, ${org}, ${vol}, 1000, ${1000 * 1024 ** 3}, 'available', 'vol', 'vold', 'sharedfs')`);
  const sid = `vsrc_${ulid()}`;
  const keys = sealSourceKeys(org, sid, S3, S3_KEYS);
  await q(sql`INSERT INTO volume_sources (id, org_id, volume_id, provider, endpoint, region, bucket, prefix, keys_enc)
              VALUES (${sid}, ${org}, ${vol}, 'custom', ${S3}, 'us-east-1', ${BUCKET}, ${PREFIX}, ${JSON.stringify(keys)}::jsonb)`);
  await q(sql`INSERT INTO app_config (key, value) VALUES ('storage.vol_source_concurrency', ${JSON.stringify(CONC)}::jsonb)
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  const runId = `vsr_${ulid()}`;
  await q(sql`INSERT INTO volume_source_runs (id, source_id, org_id, volume_id, direction) VALUES (${runId}, ${sid}, ${org}, ${vol}, 'import')`);

  const self = resolve(import.meta.path);
  const startWorker = (id: string) => spawn(process.execPath, [self, 'worker', id], { env: env(), stdio: ['ignore', 'inherit', 'inherit'], cwd: resolve(import.meta.dir, '..') });
  const peak = { rss: 0 };
  const watch = (pid: number) => setInterval(() => {
    try { const m = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8')); if (m) peak.rss = Math.max(peak.rss, Number(m[1]) * 1024); } catch { /* gone */ }
  }, 200);
  const row = async (id: string) => (await q(sql`SELECT state, copied, copied_bytes, scanned, scanned_bytes, unchanged, skipped, failed, attempts, summary, error, problems FROM volume_source_runs WHERE id = ${id}`))[0];
  const totalBytes = SMALL * 2560 + LARGE * LARGE_MIB * 1024 * 1024;

  // ── phase 1: until the page with the large objects is under way, then SIGKILL ──
  const t1 = Date.now();
  let w = startWorker(runId);
  let m = watch(w.pid!);
  for (;;) {
    await Bun.sleep(200);
    const r = await row(runId);
    if (r.state !== 'running' && r.state !== 'queued') throw new Error(`run ended before the kill: ${JSON.stringify(r)}`);
    if (Number(r.scanned) >= half) break;
  }
  await Bun.sleep(Number(process.env.BENCH_KILL_AFTER_MS ?? 4000)); // into the large objects
  w.kill('SIGKILL');
  clearInterval(m);
  const killedAt = Date.now();
  const atKill = await row(runId);
  log('killed worker 1', atKill);
  // A lapsed lease, as the 90 s renewal window would leave it.
  await q(sql`UPDATE volume_source_runs SET lease_expires_at = now() - interval '1 second' WHERE id = ${runId}`);

  // ── phase 2: another control plane claims and resumes at the checkpoint ──
  const t2 = Date.now();
  w = startWorker(runId);
  m = watch(w.pid!);
  await new Promise((r) => w.on('exit', r));
  clearInterval(m);
  const t2end = Date.now();
  const done = await row(runId);
  log('import', done);

  // ── phase 3: verify ──
  const vid = `vsr_${ulid()}`;
  await q(sql`INSERT INTO volume_source_runs (id, source_id, org_id, volume_id, direction) VALUES (${vid}, ${sid}, ${org}, ${vol}, 'verify')`);
  const t3 = Date.now();
  w = startWorker(vid);
  m = watch(w.pid!);
  await new Promise((r) => w.on('exit', r));
  clearInterval(m);
  const t3end = Date.now();
  const ver = await row(vid);
  log('verify', ver);

  const [db1] = await q(sql`SELECT count(*)::int AS n, COALESCE(sum(pg_column_size(o.*)), 0)::bigint AS bytes FROM volume_source_objects o WHERE source_id = ${sid}`);
  const [db2] = await q(sql`SELECT count(*)::int AS n, pg_relation_size('volume_source_objects') AS heap, pg_indexes_size('volume_source_objects') AS idx FROM volume_source_objects`);
  const perRowIdx = Number(db2.idx) / Math.max(1, db2.n);
  const perRowHeap = Number(db2.heap) / Math.max(1, db2.n);
  metad.kill('SIGTERM');
  const s = (ms: number) => ms / 1000;
  const objects = SMALL + LARGE;
  const out = {
    objects, bytes: totalBytes, concurrency: CONC, metad_kv: kv[1],
    import: {
      state: done.state, copied: done.copied, copied_bytes: Number(done.copied_bytes), unchanged: done.unchanged, skipped: done.skipped, failed: done.failed,
      scanned: Number(done.scanned), attempts: done.attempts, error: done.error,
      phase1_s: s(killedAt - t1), scanned_at_kill: Number(atKill.scanned), copied_at_kill: atKill.copied,
      phase2_s: s(t2end - t2), wall_s: s(killedAt - t1 + t2end - t2),
      objects_per_s: objects / s(killedAt - t1 + t2end - t2), mb_per_s: totalBytes / 1e6 / s(killedAt - t1 + t2end - t2),
    },
    verify: { state: ver.state, unchanged: ver.unchanged, failed: ver.failed, summary: ver.summary, s: s(t3end - t3), objects_per_s: objects / s(t3end - t3), mb_per_s: totalBytes / 1e6 / s(t3end - t3) },
    worker_peak_rss_mib: Math.round(peak.rss / 1048576),
    db: {
      rows: db1.n, row_bytes_avg: Number(db1.bytes) / Math.max(1, db1.n),
      heap_bytes_per_row: Math.round(perRowHeap), index_bytes_per_row: Math.round(perRowIdx),
      extrapolated_700k_mib: Math.round((700_000 * (perRowHeap + perRowIdx)) / 1048576),
    },
  };
  console.log(JSON.stringify(out));
  process.exit(0);
}

if (MODE === 'seed') await seed().then(() => process.exit(0));
else if (MODE === 'worker') await worker(process.argv[3]!);
else await run();
