#!/usr/bin/env bun
// dr-sync.ts: mirror ONE region's bucket into the DR bucket, under
// <PT_DR_S3_PREFIX>/<region>/<source key>, by the rules file, and write a
// restore point (<prefix>/<region>/runs/<UTC ts>.json). See README.md.
//
//   PT_DR_ENABLED=1 bun dr-sync.ts --region eu [--db-dump db/<ts>.dump.json] [options]
//   bun dr-sync.ts --region eu --dry-run            (lists and decides; copies nothing)
//   PT_DR_ENABLED=1 bun dr-sync.ts --direction restore --region eu --restore-env NEW.env
//
// Safety: the source client can only LIST/HEAD/GET (lib/creds.ts GuardedS3);
// the target client can never delete. Nothing in the target is ever deleted
// or (for immutable rules) overwritten. Off by default: any run that writes
// needs PT_DR_ENABLED=1 in the environment.
//
// Exit: 0 complete · 1 complete with copy failures · 2 usage/refused · 3 aborted
// (listing failed or out of order; the age ledger is merged, not replaced).
import { GetBucketVersioningCommand, GetObjectCommand, GetObjectLockConfigurationCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  GuardedS3, SOURCE_COMMANDS, TARGET_COMMANDS, ByteSem, byteLimiter, cmpKey, describeCred, drRoot, loadSide, makeS3,
  newRetryStats, parseDuration, rateLimiter, utcId, withRetry, httpStatus, sleep, type Cred,
} from './lib/creds.ts';
import { classify, classifyPrefix, loadRules, type Rule } from './lib/rules.ts';
import { AgeLedger, LedgerBuilder, ledgerScope, nextLedger } from './lib/ageledger.ts';
import { decide, sameObject, type Obj, type Unrepro } from './lib/decide.ts';
import { AbortRun, discover, joinShard, type Shard, type SideCtx } from './lib/list.ts';
import { Copier, type CopyJob, type CopyResult } from './lib/copy.ts';
import { md5hex, hexToB64 } from './lib/etag.ts';
import { GC_SAFETY_WINDOW_MS, type RunFile } from './lib/runfile.ts';

const HERE = dirname(new URL(import.meta.url).pathname);
const MiB = 1 << 20;

// ----------------------------------------------------------------- args

type Args = {
  direction: 'backup' | 'restore';
  region?: string; sourceEnv?: string; targetEnv?: string; restoreEnv?: string;
  rules: string; minAge: string; stateDir: string; dryRun: boolean; dbDump?: string;
  prefixes: string[]; concurrency: number; copyConcurrency: number; discoverConcurrency: number;
  maxDepth: number; fanoutMax: number; discoverPages: number; pageSize: number; maxAttempts: number;
  srcRps: number; dstRps: number; srcMbps: number; bufferMiB: number; byteBudgetMiB: number; partConcurrency: number;
  resume: boolean; abandon: boolean; writeActions: boolean; allowUnversioned: boolean; noUpload: boolean;
  immutableIfNoneMatch: boolean; resetAgeLedger: boolean; quiet: boolean; testDisorder?: 'source' | 'target';
};

function usage(msg?: string): never {
  if (msg) console.error(`dr-sync: ${msg}`);
  console.error(`usage:
  PT_DR_ENABLED=1 bun dr-sync.ts --region R [--source-env FILE] [--target-env FILE] [--rules FILE]
       [--min-age 24h] [--state-dir DIR] [--db-dump db/<ts>.dump.json] [--prefix P]... [--dry-run]
       [--concurrency 8] [--copy-concurrency 32] [--src-rps 0] [--dst-rps 0] [--src-mbps 0]
       [--buffer-mib 64] [--byte-budget-mib 2048] [--part-concurrency 4] [--max-attempts 10]
       [--max-depth 4] [--fanout-max 1024] [--discover-pages 2] [--page-size 1000]
       [--resume | --abandon] [--write-actions] [--allow-unversioned-target] [--reset-age-ledger] [--no-upload] [--quiet]
  PT_DR_ENABLED=1 bun dr-sync.ts --direction restore --region R --restore-env NEW_BUCKET.env [--target-env DR.env] ...
Credentials: source PT_S3_* (or --source-env), DR target PT_DR_S3_* (or --target-env); files must be chmod 600.`);
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    direction: 'backup', rules: join(HERE, 'rules.default.json'), minAge: '24h', stateDir: resolve(process.env.PT_DR_STATE_DIR ?? join(HERE, 'state')),
    dryRun: false, prefixes: [], concurrency: 8, copyConcurrency: 32, discoverConcurrency: 32, maxDepth: 4, fanoutMax: 1024,
    discoverPages: 2, pageSize: 1000, maxAttempts: 10, srcRps: 0, dstRps: 0, srcMbps: 0, bufferMiB: 64, byteBudgetMiB: 2048,
    partConcurrency: 4, resume: false, abandon: false, writeActions: false, allowUnversioned: false, noUpload: false,
    immutableIfNoneMatch: true, resetAgeLedger: false, quiet: false,
  };
  const need = (i: number, f: string) => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) usage(`${f} needs a value`); return v; };
  const num = (v: string, f: string) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) usage(`${f}: not a number: ${v}`); return n; };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    switch (f) {
      case '--direction': { const d = need(i++, f); if (d !== 'backup' && d !== 'restore') usage('--direction backup|restore'); a.direction = d; break; }
      case '--region': a.region = need(i++, f); break;
      case '--source-env': a.sourceEnv = need(i++, f); break;
      case '--target-env': a.targetEnv = need(i++, f); break;
      case '--restore-env': a.restoreEnv = need(i++, f); break;
      case '--rules': a.rules = resolve(need(i++, f)); break;
      case '--min-age': a.minAge = need(i++, f); break;
      case '--state-dir': a.stateDir = resolve(need(i++, f)); break;
      case '--db-dump': a.dbDump = need(i++, f); break;
      case '--prefix': a.prefixes.push(need(i++, f)); break;
      case '--dry-run': a.dryRun = true; break;
      case '--concurrency': a.concurrency = Math.max(1, num(need(i++, f), f)); break;
      case '--copy-concurrency': a.copyConcurrency = Math.max(1, num(need(i++, f), f)); break;
      case '--discover-concurrency': a.discoverConcurrency = Math.max(1, num(need(i++, f), f)); break;
      case '--max-depth': a.maxDepth = num(need(i++, f), f); break;
      case '--fanout-max': a.fanoutMax = num(need(i++, f), f); break;
      case '--discover-pages': a.discoverPages = Math.max(1, num(need(i++, f), f)); break;
      case '--page-size': a.pageSize = Math.min(1000, Math.max(1, num(need(i++, f), f))); break;
      case '--max-attempts': a.maxAttempts = Math.max(1, num(need(i++, f), f)); break;
      case '--src-rps': a.srcRps = num(need(i++, f), f); break;
      case '--dst-rps': a.dstRps = num(need(i++, f), f); break;
      case '--src-mbps': a.srcMbps = num(need(i++, f), f); break;
      case '--buffer-mib': a.bufferMiB = num(need(i++, f), f); break;
      case '--byte-budget-mib': a.byteBudgetMiB = Math.max(1, num(need(i++, f), f)); break;
      case '--part-concurrency': a.partConcurrency = Math.max(1, num(need(i++, f), f)); break;
      case '--resume': a.resume = true; break;
      case '--abandon': a.abandon = true; break;
      case '--write-actions': a.writeActions = true; break;
      case '--allow-unversioned-target': a.allowUnversioned = true; break;
      case '--no-upload': a.noUpload = true; break;
      case '--no-if-none-match': a.immutableIfNoneMatch = false; break;
      case '--reset-age-ledger': a.resetAgeLedger = true; break;
      case '--quiet': a.quiet = true; break;
      case '-h': case '--help': usage();
      default: usage(`unknown argument ${f}`);
    }
  }
  if (!a.region) usage('--region is required');
  if (a.resume && a.abandon) usage('--resume and --abandon exclude each other');
  if (a.direction === 'restore' && !a.restoreEnv) usage('--direction restore needs --restore-env FILE (the bucket to restore INTO)');
  for (const p of a.prefixes) if (p.startsWith('/') || (p && !p.endsWith('/'))) usage(`--prefix must be bucket-relative and end in '/': ${p}`);
  const ev = process.env.TEST_DR_DISORDER;
  if (ev === 'source' || ev === 'target') a.testDisorder = ev;
  return a;
}

// ----------------------------------------------------------------- counters

type Tally = { keys: number; bytes: number };
type Counts = Record<string, Record<string, Tally>>; // ruleId -> metric -> tally
const bump = (c: Counts, rule: string, metric: string, bytes: number) => {
  const m = (c[rule] ??= {});
  const t = (m[metric] ??= { keys: 0, bytes: 0 });
  t.keys++; t.bytes += bytes;
};
const mergeCounts = (into: Counts, from: Counts) => {
  for (const [r, ms] of Object.entries(from)) for (const [m, t] of Object.entries(ms)) {
    const x = ((into[r] ??= {})[m] ??= { keys: 0, bytes: 0 });
    x.keys += t.keys; x.bytes += t.bytes;
  }
};

// ----------------------------------------------------------------- state

type Inflight = {
  runId: string; startedAtMs: number; direction: 'backup' | 'restore'; rulesSha256: string; minAgeMs: number;
  prefixes: string[]; shards: Shard[]; dbDump: string | null; dryRun: boolean; listingDoneAtMs?: number;
};

class Lock {
  private path: string;
  constructor(dir: string) {
    this.path = join(dir, 'lock');
    try {
      const fd = openSync(this.path, 'wx', 0o600); writeSync(fd, String(process.pid)); closeSync(fd);
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(this.path, 'utf8'));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch {}
      if (alive) throw new Error(`another dr-sync (pid ${pid}) holds ${this.path}`);
      writeFileSync(this.path, String(process.pid), { mode: 0o600 });
    }
  }
  release() { try { unlinkSync(this.path); } catch {} }
}

/** Unreproducible copies: (key -> source ETag/size and the ETag the DR copy got). */
function loadUnrepro(path: string): Map<string, Unrepro> {
  const m = new Map<string, Unrepro>();
  if (!existsSync(path)) return m;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try { const r = JSON.parse(line); m.set(r.key, { srcEtag: r.srcEtag, srcSize: r.srcSize, dstEtag: r.dstEtag }); } catch {}
  }
  return m;
}

// ----------------------------------------------------------------- small pool

class Pool {
  private running = 0;
  private waiters: (() => void)[] = [];
  constructor(private n: number) {}
  /** Resolves once the task has STARTED (backpressure); the task runs on. */
  async submit(task: () => Promise<void>): Promise<void> {
    while (this.running >= this.n) await new Promise<void>((r) => this.waiters.push(r));
    this.running++;
    task().finally(() => { this.running--; this.waiters.shift()?.(); });
  }
}

// ----------------------------------------------------------------- main

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const writes = !a.dryRun;
  if (writes && process.env.PT_DR_ENABLED !== '1') {
    console.error('dr-sync: refusing to write: DR backup is OFF by default. Set PT_DR_ENABLED=1 for a real run, or pass --dry-run.');
    process.exit(2);
  }
  const log = (m: string) => { if (!a.quiet) console.error(`[dr-sync ${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`); };
  const t0 = Date.now();

  // ---- sides ----
  const dr = loadSide('PT_DR_S3_', a.targetEnv);
  const region = a.region!;
  const root = drRoot(dr, region);
  let src: Cred, dst: Cred, srcRoot: string, dstRoot: string;
  if (a.direction === 'backup') {
    src = loadSide('PT_S3_', a.sourceEnv); dst = dr; srcRoot = ''; dstRoot = root;
  } else {
    src = dr; dst = loadSide('PT_S3_', a.restoreEnv); srcRoot = root; dstRoot = '';
  }
  const sameStore = src.endpoint.toLowerCase() === dst.endpoint.toLowerCase() && src.bucket === dst.bucket;
  if (sameStore) {
    console.error(`dr-sync: refusing: source and target are the same bucket (${src.bucket} at ${src.endpoint}); a DR copy must live elsewhere`);
    process.exit(2);
  }
  // {P} in the rules is the production prefix: the source's in a backup, the restore bucket's in a restore.
  const sourcePrefix = a.direction === 'backup' ? src.prefix : dst.prefix;
  const { rules, effective, sha256: rulesSha } = loadRules(a.rules, sourcePrefix);
  const minAgeMs = parseDuration(a.minAge);

  const srcS3 = new GuardedS3(makeS3(src, { maxSockets: a.copyConcurrency * 2 + a.concurrency * 2 + 16 }), SOURCE_COMMANDS, 'source');
  const dstS3 = new GuardedS3(makeS3(dst, { maxSockets: a.copyConcurrency * 2 + a.concurrency * 2 + 16 }), TARGET_COMMANDS, 'target');
  const drS3 = a.direction === 'backup' ? dstS3 : new GuardedS3(makeS3(dr), SOURCE_COMMANDS, 'source');
  const srcLimit = rateLimiter(a.srcRps), dstLimit = rateLimiter(a.dstRps);
  const S: SideCtx = { name: 'source', s3: srcS3, bucket: src.bucket, root: srcRoot, isDr: a.direction === 'restore', retries: newRetryStats(), limit: srcLimit, pages: 0, keys: 0, bytes: 0 };
  const T: SideCtx = { name: 'target', s3: dstS3, bucket: dst.bucket, root: dstRoot, isDr: a.direction === 'backup', retries: newRetryStats(), limit: dstLimit, pages: 0, keys: 0, bytes: 0 };

  // ---- target checks ----
  let versioning = 'unknown', objectLock: any = null;
  if (a.direction === 'backup') {
    try { versioning = (await dstS3.send<any>(new GetBucketVersioningCommand({ Bucket: dst.bucket }))).Status ?? 'Disabled'; } catch (e: any) { versioning = `unknown (${e?.name ?? e})`; }
    try {
      const ol = await dstS3.send<any>(new GetObjectLockConfigurationCommand({ Bucket: dst.bucket }));
      objectLock = ol.ObjectLockConfiguration ?? null;
    } catch { objectLock = null; }
    if (versioning !== 'Enabled' && writes && !a.allowUnversioned) {
      console.error(`dr-sync: refusing: the DR bucket's versioning is '${versioning}'. A mutable key is overwritten in place, and without versioning the older version a DB dump may reference is lost. Enable versioning, or pass --allow-unversioned-target.`);
      process.exit(2);
    }
  }

  // ---- state ----
  const stateDir = join(a.stateDir, a.direction === 'backup' ? region : `${region}-restore-${dst.bucket}`);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = new Lock(stateDir);
  const inflightPath = join(stateDir, 'inflight.json');
  let inflight: Inflight | null = existsSync(inflightPath) ? JSON.parse(readFileSync(inflightPath, 'utf8')) : null;
  if (inflight && a.abandon) { log(`abandoning unfinished run ${inflight.runId}`); unlinkSync(inflightPath); inflight = null; }
  if (inflight && !a.resume) {
    lock.release();
    console.error(`dr-sync: run ${inflight.runId} did not finish (${inflightPath}). Pass --resume to continue it or --abandon to start over.`);
    process.exit(2);
  }
  if (!inflight && a.resume) { lock.release(); console.error('dr-sync: --resume: no unfinished run in this state dir'); process.exit(2); }
  if (inflight && (inflight.rulesSha256 !== rulesSha || inflight.minAgeMs !== minAgeMs || inflight.direction !== a.direction || inflight.dryRun !== a.dryRun)) {
    lock.release();
    console.error(`dr-sync: --resume refused: run ${inflight.runId} used other rules/min-age/direction/dry-run; finish it with the same arguments or --abandon`);
    process.exit(2);
  }
  if (inflight) {
    // A resumed run IS the original run: same sub-trees (a partial run must
    // stay partial, or it would replace the whole age ledger) and same dump.
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    if ((a.prefixes.length && !same(a.prefixes, inflight.prefixes)) || (a.dbDump && a.dbDump !== inflight.dbDump)) {
      lock.release();
      console.error(`dr-sync: --resume refused: run ${inflight.runId} used --prefix ${JSON.stringify(inflight.prefixes)} --db-dump ${inflight.dbDump ?? '-'}; resume without them or with the same values`);
      process.exit(2);
    }
    a.prefixes = inflight.prefixes;
    a.dbDump = inflight.dbDump ?? undefined;
  }
  // A run id is a UTC second and must be new: two runs in one second would
  // share a state dir (the second one reading the first one's finished
  // shards) and a restore-point key. Wait for a second no run has used.
  let startedAtMs = inflight?.startedAtMs ?? Date.now();
  if (!inflight) {
    const taken = async (id: string) => existsSync(join(stateDir, 'runs', id))
      || (a.direction === 'backup' && !a.dryRun && await drS3.send(new HeadObjectCommand({ Bucket: dr.bucket, Key: `${root}runs/${id}.json` })).then(() => true, () => false));
    while (await taken(utcId(startedAtMs))) { await sleep(1000 - (Date.now() % 1000) + 5); startedAtMs = Date.now(); }
  }
  const runId = inflight?.runId ?? utcId(startedAtMs);
  const runDir = join(stateDir, 'runs', runId);
  mkdirSync(join(runDir, 'deferred'), { recursive: true, mode: 0o700 });
  const cutoffMs = startedAtMs - minAgeMs;
  log(`${a.direction} run ${runId}${inflight ? ' (resumed)' : ''}: ${src.bucket}${srcRoot ? '/' + srcRoot : ''} -> ${dst.bucket}/${dstRoot} · rules ${rulesSha.slice(0, 12)} · min-age ${a.minAge} (cutoff ${new Date(cutoffMs).toISOString()})${a.dryRun ? ' · DRY RUN' : ''}`);

  // ---- age ledger (backup only) ----
  const scope = ledgerScope(src.endpoint, src.bucket, region);
  const ledgerPath = join(stateDir, 'age-ledger.bin');
  const ledgerKey = `${root}state/age-ledger.bin`;
  let ledger = AgeLedger.empty();
  let ledgerFrom = 'none';
  if (a.direction === 'backup') {
    // A ledger that exists but cannot be read must stop the run: replacing it
    // with an empty one would silently restart every deferred key's age.
    const refuse = (why: string): never => {
      lock.release();
      console.error(`dr-sync: refusing: ${why}. Fix it, or pass --reset-age-ledger to start the age record over (deferred keys then wait one more min-age).`);
      process.exit(2);
    };
    let local: AgeLedger | null = null;
    try { local = AgeLedger.load(ledgerPath, scope); } catch (e: any) { log(`WARNING local age ledger unusable (${e.message}); trying the DR copy`); }
    if (local) { ledger = local; ledgerFrom = ledgerPath; }
    else if (!a.resetAgeLedger) {
      let body: Buffer | null = null;
      try {
        const g = await withRetry(() => drS3.send<any>(new GetObjectCommand({ Bucket: dr.bucket, Key: ledgerKey })), T.retries, a.maxAttempts);
        body = Buffer.from(await g.Body.transformToByteArray());
      } catch (e: any) {
        if (httpStatus(e) !== 404 && e?.name !== 'NoSuchKey') refuse(`the DR copy of the age ledger (${ledgerKey}) could not be read: ${e?.name ?? e}`);
      }
      if (body) {
        try { ledger = AgeLedger.parse(body, scope); ledgerFrom = `dr:${ledgerKey}`; }
        catch (e: any) { refuse(`the DR copy of the age ledger is unusable: ${e.message}`); }
      }
    }
    if (a.resetAgeLedger) { ledger = AgeLedger.empty(); ledgerFrom = 'reset (--reset-age-ledger)'; }
    log(`age ledger: ${ledger.size} deferred keys from ${ledgerFrom} (base run ${ledger.baseRunId || '-'})`);
  }
  const unreproPath = join(stateDir, 'unreproducible.jsonl');
  const unrepro = loadUnrepro(unreproPath);

  // ---- previous run (for the capture-latency bound) ----
  let prev: { runId: string; startedAt: string; status: string } | null = null;
  if (a.direction === 'backup') {
    try {
      // The previous FULL listing (complete, with or without copy failures):
      // a partial, aborted or dry run did not list everything, so it neither
      // bounds the capture latency nor owns the age ledger.
      let tok: string | undefined; const ids: string[] = [];
      do {
        const r = await withRetry(() => drS3.send<any>(new ListObjectsV2Command({ Bucket: dr.bucket, Prefix: `${root}runs/`, ContinuationToken: tok })), T.retries, a.maxAttempts);
        for (const o of r.Contents ?? []) {
          const id = /runs\/(\d{8}T\d{6}Z)\.json$/.exec(o.Key)?.[1];
          if (id && id < runId) ids.push(id);
        }
        tok = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (tok);
      ids.sort().reverse();
      for (const id of ids.slice(0, 50)) {
        const g = await withRetry(() => drS3.send<any>(new GetObjectCommand({ Bucket: dr.bucket, Key: `${root}runs/${id}.json` })), T.retries, a.maxAttempts);
        const pr = JSON.parse(await g.Body.transformToString());
        if (pr.direction === 'backup' && (pr.status === 'complete' || pr.status === 'complete-with-failures')) {
          prev = { runId: id, startedAt: pr.sync?.startedAt, status: pr.status };
          break;
        }
      }
    } catch (e: any) { log(`WARNING could not read earlier restore points: ${e?.name ?? e}`); }
  }

  // ---- db dump binding ----
  let db: RunFile['db'] = null;
  if (a.dbDump) {
    const sidecarKey = a.dbDump.startsWith(root) ? a.dbDump : root + a.dbDump.replace(/^\/+/, '');
    const g = await drS3.send<any>(new GetObjectCommand({ Bucket: dr.bucket, Key: sidecarKey }));
    const sc = JSON.parse(await g.Body.transformToString());
    const h = await drS3.send<any>(new HeadObjectCommand({ Bucket: dr.bucket, Key: sc.key }));
    if (Number(h.ContentLength) !== sc.size) throw new Error(`db dump ${sc.key}: DR holds ${h.ContentLength} bytes, the sidecar says ${sc.size}`);
    const finished = Date.parse(sc.finishedAt);
    db = {
      sidecarKey, dumpKey: sc.key, sha256: sc.sha256, size: sc.size, compression: sc.compression,
      snapshotBetween: [sc.startedAt, sc.finishedAt], pgDump: sc.pgDump, server: sc.server,
      order: finished <= startedAtMs ? 'db-dump-before-sync' : 'db-dump-after-sync-start',
    };
    log(`restore point binds DB dump ${sc.key} (${sc.size} bytes, snapshot between ${sc.startedAt} and ${sc.finishedAt})`);
  }

  // ---- discovery (persisted for --resume) ----
  let shards: Shard[];
  const roots = a.prefixes.length ? a.prefixes : [''];
  const skipPrefix = (p: string) => (a.direction === 'backup' ? classifyPrefix(rules, p)?.class === 'exclude' : false);
  const listOpts = { pageSize: a.pageSize, maxAttempts: a.maxAttempts };
  const errors: string[] = [];
  let aborted: string | null = null;
  if (inflight) shards = inflight.shards;
  else {
    try {
      shards = await discover(S, T, roots, { ...listOpts, maxDepth: a.maxDepth, fanoutMax: a.fanoutMax, discoverPages: a.discoverPages, concurrency: a.discoverConcurrency, skipPrefix });
    } catch (e: any) {
      lock.release();
      console.error(`dr-sync: ABORTED during discovery: ${e?.message ?? e}`);
      process.exit(e instanceof AbortRun ? 3 : 1);
    }
    // Mutable data first: the closer its listing is to the DB dump, the
    // smaller the window in which a referenced version can be replaced.
    const rank = (sh: Shard) => (classifyPrefix(rules, sh.prefix)?.class === 'immutable' ? 1 : 0);
    shards.sort((x, y) => rank(x) - rank(y) || cmpKey(x.prefix, y.prefix));
    inflight = { runId, startedAtMs, direction: a.direction, rulesSha256: rulesSha, minAgeMs, prefixes: a.prefixes, shards, dbDump: a.dbDump ?? null, dryRun: a.dryRun };
    writeFileSync(inflightPath, JSON.stringify(inflight, null, 1), { mode: 0o600 });
  }
  const doneFile = join(runDir, 'shards.done.jsonl');
  const done = new Set<number>();
  const counts: Counts = {};
  if (existsSync(doneFile)) {
    for (const line of readFileSync(doneFile, 'utf8').split('\n')) {
      if (!line) continue;
      const r = JSON.parse(line); done.add(r.i); mergeCounts(counts, r.counts);
    }
  }
  log(`${shards.length} shards (${done.size} already done) · ${S.pages + T.pages} discovery LIST calls`);

  // ---- copy machinery ----
  const byteSem = new ByteSem(a.byteBudgetMiB * MiB);
  const copier = new Copier({
    src: { s3: srcS3, bucket: src.bucket, root: srcRoot, retries: S.retries, limit: srcLimit },
    dst: { s3: dstS3, bucket: dst.bucket, root: dstRoot, retries: T.retries, limit: dstLimit },
    bufferMax: a.bufferMiB * MiB, byteSem, partConcurrency: a.partConcurrency, maxAttempts: a.maxAttempts,
    srcBytes: byteLimiter(a.srcMbps), stripDrMeta: a.direction === 'restore', addMeta: a.direction === 'backup',
  });
  const pool = new Pool(a.copyConcurrency);
  // Test hook: copies of keys matching this regex fail (resume/failure tests).
  const failHook = process.env.TEST_DR_FAIL_KEY ? new RegExp(process.env.TEST_DR_FAIL_KEY) : null;
  const failuresPath = join(runDir, 'failures.jsonl');
  const failureSamples: string[] = [];
  // A resumed run carries the failures and skips of the shards it finished before.
  const sumMetric = (m: string, onlyImmutable = false) => Object.entries(counts).reduce((n, [rid, r]) =>
    n + (onlyImmutable && rules.find((x) => x.id === rid)?.class !== 'immutable' ? 0 : (r[m]?.keys ?? 0)), 0);
  let failureCount = sumMetric('copy-failed');
  let immutableSkipped = sumMetric('immutable-skipped', true);
  const unreproSamples: string[] = [];
  const actionDir = join(runDir, 'actions');
  const writeActions = a.writeActions || a.dryRun;
  if (writeActions) mkdirSync(actionDir, { recursive: true, mode: 0o700 });
  // Action lists can hold every key of a first run (hundreds of millions in a
  // dry run): buffered, flushed per MiB and at the end.
  const actionBuf = new Map<string, { lines: string[]; bytes: number }>();
  const flushActions = (file?: string) => {
    for (const [f, b] of actionBuf) {
      if (file && f !== file) continue;
      if (b.lines.length) appendFileSync(join(actionDir, f), b.lines.join(''));
      b.lines = []; b.bytes = 0;
    }
  };
  const actionLine = (file: string, cols: (string | number)[]) => {
    if (!writeActions) return;
    if (cols.some((c) => /[\t\n\r]/.test(String(c)))) cols = cols.map((c) => JSON.stringify(c));
    const line = cols.join('\t') + '\n';
    const b = actionBuf.get(file) ?? { lines: [], bytes: 0 };
    actionBuf.set(file, b);
    b.lines.push(line); b.bytes += line.length;
    if (b.bytes >= MiB) flushActions(file);
  };
  const warnings: Record<string, { count: number; samples: string[] }> = {};
  const warn = (k: string, s: string) => { const w = (warnings[k] ??= { count: 0, samples: [] }); w.count++; if (w.samples.length < 10) w.samples.push(s); };

  // ---- one shard ----
  const runShard = async (i: number) => {
    const sh = shards[i]!;
    const c: Counts = {};
    const defer = new LedgerBuilder();
    let pending = 0; let drained: (() => void) | null = null;
    const finished = () => { pending--; if (pending === 0 && drained) drained(); };
    const doCopy = (s: Obj, rule: Rule, metricOk: string, minLm?: number) => {
      // Never overwrite: an immutable DR copy, or anything already in a bucket being restored into.
      const job: CopyJob = { key: s.key, size: s.size, etag: s.etag, lm: s.lm, storageClass: rule.storageClass, ifNoneMatch: (a.direction === 'restore' || rule.class === 'immutable') && a.immutableIfNoneMatch };
      pending++;
      return pool.submit(async () => {
       try {
        let r: CopyResult;
        try { r = failHook && failHook.test(s.key) ? { ok: false, kind: 'failed', error: 'TEST HOOK TEST_DR_FAIL_KEY' } : await copier.copy(job); }
        catch (e: any) { r = { ok: false, kind: 'failed', error: String(e?.message ?? e) }; }
        if (r.ok) {
          bump(c, rule.id, metricOk, s.size);
          if (!r.reproduced) {
            bump(c, rule.id, 'unreproducible', s.size);
            const rec = { key: s.key, srcSize: s.size, srcEtag: s.etag, dstEtag: r.dstEtag, method: r.method, layout: r.layout ?? null, at: new Date().toISOString() };
            appendFileSync(unreproPath, JSON.stringify(rec) + '\n');
            unrepro.set(s.key, { srcEtag: s.etag, srcSize: s.size, dstEtag: r.dstEtag });
            if (unreproSamples.length < 20) unreproSamples.push(`${s.key} src=${s.etag} dst=${r.dstEtag}`);
          }
        } else if (r.kind === 'exists') {
          bump(c, rule.id, 'copy-exists', s.size);
        } else {
          bump(c, rule.id, r.kind === 'failed' ? 'copy-failed' : `skipped-${r.kind}-since-listing`, s.size);
          // A key that changed or vanished since the listing is not an error:
          // the next run sees its new state. Every other failure is.
          if (r.kind === 'failed') {
            failureCount++;
            appendFileSync(failuresPath, JSON.stringify({ key: s.key, rule: rule.id, size: s.size, etag: s.etag, error: r.error, at: new Date().toISOString() }) + '\n');
            if (failureSamples.length < 20) failureSamples.push(`${s.key}: ${r.error}`);
          }
          if (minLm !== undefined) defer.add(s.key, minLm); // keep its age for the next run
          // An eligible immutable object that changed or vanished between the
          // listing and the copy is not in DR after this run: the run cannot
          // vouch for every immutable object, so it is not 'complete'.
          if (r.kind !== 'failed' && rule.class === 'immutable' && a.direction === 'backup') {
            bump(c, rule.id, 'immutable-skipped', s.size);
            immutableSkipped++;
          }
        }
       } catch (e: any) {
        // Bookkeeping failed (e.g. a full disk): count it, never hang the shard.
        failureCount++;
        bump(c, rule.id, 'copy-failed', s.size);
        if (failureSamples.length < 20) failureSamples.push(`${s.key}: bookkeeping: ${e?.message ?? e}`);
       } finally {
        finished();
       }
      });
    };

    const onPair = async (s: Obj | null, t: Obj | null) => {
      const key = (s ?? t)!.key;
      const rule = classify(rules, key);
      if (s) bump(c, rule.id, 'source', s.size);
      if (t) bump(c, rule.id, 'target', t.size);
      if (a.direction === 'restore') {
        // A restore brings back everything the DR holds, whatever today's
        // rules say (they may have changed since the backup); it never
        // overwrites what the target already has.
        if (s && !t) { actionLine('copy.tsv', [s.key, s.size, s.etag, rule.id]); if (a.dryRun) return bump(c, rule.id, 'would-copy', s.size); return doCopy(s, rule, 'copied'); }
        if (s && t) {
          if (sameObject(s, t)) return bump(c, rule.id, 'same', s.size);
          actionLine('conflict.tsv', [s.key, s.etag, t.etag]);
          return bump(c, rule.id, 'conflict-not-overwritten', s.size);
        }
        return bump(c, rule.id, 'target-only', t!.size);
      }
      const d = decide(s, t, rule.class, { cutoffMs, runStartMs: startedAtMs, ledgerMinLm: s && !t && rule.class === 'immutable' ? ledger.get(key) : undefined, unrepro: s && t ? unrepro.get(key) : undefined });
      switch (d.act) {
        case 'excluded': return bump(c, rule.id, s ? 'excluded' : 'excluded-target-only', (s ?? t)!.size);
        case 'same': return bump(c, rule.id, 'same', s!.size);
        case 'same-unreproducible': return bump(c, rule.id, 'same-unreproducible', s!.size);
        case 'gone-from-source': return bump(c, rule.id, 'gone-from-source', t!.size);
        case 'immutable-differs':
          warn('immutableDiffers', `${key} src=${s!.size}:${s!.etag} dr=${t!.size}:${t!.etag}`);
          return bump(c, rule.id, 'immutable-differs', s!.size);
        case 'defer':
          defer.add(key, d.minLm);
          actionLine('deferred.tsv', [key, s!.size, s!.etag, new Date(d.minLm).toISOString(), rule.id]);
          return bump(c, rule.id, 'deferred', s!.size);
        case 'copy': {
          const metric = d.reason === 'missing' ? 'copy-missing' : 'copy-changed';
          bump(c, rule.id, metric, s!.size);
          actionLine('copy.tsv', [key, s!.size, s!.etag, rule.id, d.reason]);
          if (a.dryRun) return;
          return doCopy(s!, rule, 'copied', d.minLm);
        }
      }
    };

    let listErr: unknown = null;
    try { await joinShard(S, T, sh, listOpts, onPair, () => !!aborted, a.testDisorder); } catch (e) { listErr = e; }
    // Copies already started finish (or fail) before the shard is judged.
    if (pending > 0) await new Promise<void>((r) => { drained = r; if (pending === 0) r(); });
    if (listErr) throw listErr;
    if (aborted) return;
    // The shard is done: its deferrals and counts are durable before it is marked.
    writeFileSync(join(runDir, 'deferred', `${i}.bin`), Buffer.from(defer.raw().buffer), { mode: 0o600 });
    appendFileSync(doneFile, JSON.stringify({ i, prefix: sh.prefix, kind: sh.kind, counts: c }) + '\n');
    mergeCounts(counts, c);
    done.add(i);
    // Test hook: die like a killed process once N shards are durable (resume test).
    const crashAt = Number(process.env.TEST_DR_CRASH_AFTER_SHARDS ?? 0);
    if (crashAt > 0 && done.size >= crashAt) { console.error(`dr-sync: TEST HOOK: exiting after ${done.size} shards`); process.exit(9); }
  };

  // ---- run the shards ----
  const tick = setInterval(() => {
    const tot = (m: string) => Object.values(counts).reduce((n, r) => n + (r[m]?.keys ?? 0), 0);
    log(`shards ${done.size}/${shards.length} · listed src ${S.keys} dr ${T.keys} · copied ${tot('copied')} · deferred ${tot('deferred')} · failed ${failureCount} · retries s=${S.retries.total} t=${T.retries.total}`);
  }, 15_000);
  const todo = shards.map((_, i) => i).filter((i) => !done.has(i));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(a.concurrency, todo.length) }, async () => {
    while (next < todo.length && !aborted) {
      const i = todo[next++]!;
      try { await runShard(i); } catch (e: any) {
        const msg = e instanceof AbortRun ? e.message : `shard '${shards[i]!.prefix}' (${shards[i]!.kind}) failed: ${e?.name ?? ''} ${httpStatus(e) ?? ''} ${e?.message ?? e}`;
        aborted ??= msg; errors.push(msg);
      }
    }
  }));
  clearInterval(tick);
  if (writeActions) flushActions();
  const listingDoneAtMs = Date.now();

  // ---- finish ----
  const partial = a.prefixes.length > 0;
  const complete = !aborted;
  const status: RunFile['status'] = a.dryRun ? 'dry-run' : aborted ? 'aborted' : partial ? 'partial' : failureCount + immutableSkipped > 0 ? 'complete-with-failures' : 'complete';
  let uploadFailed = false;
  let ledgerInfo: RunFile['ageGate']['ledger'] = { loadedFrom: ledgerFrom, baseRunIdLoaded: ledger.baseRunId || null, entriesBefore: ledger.size, entriesAfter: ledger.size, replaced: false };
  if (a.direction === 'backup' && !a.dryRun) {
    const parts: Uint32Array[] = [];
    const ddir = join(runDir, 'deferred');
    for (const f of readdirSync(ddir)) if (f.endsWith('.bin')) { const b = readFileSync(join(ddir, f)); parts.push(new Uint32Array(b.buffer, b.byteOffset, b.length / 4)); }
    // Only a complete, full-bucket listing may DROP keys from the ledger.
    const replace = complete && !partial;
    const nl = nextLedger(ledger, parts, { complete: replace, runId, nowMs: Date.now() });
    nl.save(ledgerPath, scope);
    ledgerInfo = { loadedFrom: ledgerFrom, baseRunIdLoaded: ledger.baseRunId || null, entriesBefore: ledger.size, entriesAfter: nl.size, replaced: replace };
    if (!a.noUpload) {
      const body = nl.serialize(scope);
      await withRetry(() => dstS3.send(new PutObjectCommand({ Bucket: dr.bucket, Key: ledgerKey, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5hex(body)), ContentType: 'application/octet-stream' })), T.retries, a.maxAttempts)
        .catch((e: any) => { uploadFailed = true; errors.push(`age ledger upload failed: ${e?.name ?? e}`); console.error(`dr-sync: age ledger upload failed: ${e?.name ?? e}`); });
    }
  }

  const byClass: Record<string, Record<string, Tally>> = {};
  for (const r of rules) {
    const m = counts[r.id]; if (!m) continue;
    const into = (byClass[r.class] ??= {});
    for (const [k, t] of Object.entries(m)) { const x = (into[k] ??= { keys: 0, bytes: 0 }); x.keys += t.keys; x.bytes += t.bytes; }
  }
  const prevStartMs = prev?.startedAt ? Date.parse(prev.startedAt) : NaN;
  const intervalMs = Number.isFinite(prevStartMs) ? startedAtMs - prevStartMs : null;
  const listingMs = listingDoneAtMs - startedAtMs;
  const boundMs = intervalMs !== null ? minAgeMs + intervalMs + listingMs : null;
  const finishedAtMs = Date.now();
  const run: RunFile = {
    tool: 'infra/dr/dr-sync.ts', version: 1, runId, region, direction: a.direction, status,
    source: { ...describeCred(src), root: srcRoot }, target: { ...describeCred(dst), root: dstRoot, versioning, objectLock },
    rules: { file: a.rules, sha256: rulesSha, effective },
    ageGate: { minAge: a.minAge, minAgeMs, cutoff: new Date(cutoffMs).toISOString(), ledger: ledgerInfo },
    db,
    sync: { startedAt: new Date(startedAtMs).toISOString(), listingFinishedAt: new Date(listingDoneAtMs).toISOString(), finishedAt: new Date(finishedAtMs).toISOString(), durationSec: Math.round((finishedAtMs - startedAtMs) / 100) / 10, partialPrefixes: a.prefixes, shards: shards.length, shardsDone: done.size },
    counts: { byRule: counts, byClass },
    failures: { count: failureCount, immutableSkipped, samples: failureSamples, file: failuresPath },
    unreproducible: { count: Object.values(counts).reduce((n, r) => n + (r['unreproducible']?.keys ?? 0), 0), samples: unreproSamples },
    warnings,
    previousRun: prev,
    consistency: {
      order: db ? db.order : 'no-db-dump',
      minAgeHours: minAgeMs / 36e5,
      intervalHours: intervalMs !== null ? Math.round(intervalMs / 36e3) / 100 : null,
      listingHours: Math.round(listingMs / 36e3) / 100,
      captureLatencyBoundHours: boundMs !== null ? Math.round(boundMs / 36e3) / 100 : null,
      gcSafetyWindowHours: GC_SAFETY_WINDOW_MS / 36e5,
      zeroGap: boundMs !== null ? boundMs < GC_SAFETY_WINDOW_MS : null,
      ledgerContinuous: prev ? (ledger.baseRunId === prev.runId) : ledger.size === 0,
    },
    listed: { source: { keys: S.keys, bytes: S.bytes, listCalls: S.pages }, target: { keys: T.keys, bytes: T.bytes, listCalls: T.pages } },
    retries: { source: S.retries, target: T.retries },
    errors: aborted ? [aborted, ...errors.filter((e) => e !== aborted)] : errors,
  };
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2) + '\n', { mode: 0o600 });
  if (a.direction === 'backup' && !a.dryRun && !a.noUpload) {
    const body = Buffer.from(JSON.stringify(run, null, 2) + '\n');
    const key = `${root}runs/${runId}.json`;
    await withRetry(() => dstS3.send(new PutObjectCommand({ Bucket: dr.bucket, Key: key, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5hex(body)), ContentType: 'application/json' })), T.retries, a.maxAttempts)
      .then(() => log(`restore point written: ${key}`))
      .catch((e: any) => { uploadFailed = true; console.error(`dr-sync: run file (restore point) upload failed: ${e?.name ?? e}; the local copy is ${join(runDir, 'run.json')}`); });
  }
  if (!aborted) { try { unlinkSync(inflightPath); } catch {} }
  lock.release();

  const tot = (m: string) => Object.values(counts).reduce((x, r) => ({ keys: x.keys + (r[m]?.keys ?? 0), bytes: x.bytes + (r[m]?.bytes ?? 0) }), { keys: 0, bytes: 0 });
  const line = ['copied', 'copy-missing', 'copy-changed', 'deferred', 'same', 'same-unreproducible', 'immutable-differs', 'gone-from-source', 'excluded', 'skipped-changed-since-listing', 'skipped-gone-since-listing', 'copy-exists', 'copy-failed', 'unreproducible', 'conflict-not-overwritten', 'would-copy']
    .map((m) => [m, tot(m)] as const).filter(([, t]) => t.keys > 0).map(([m, t]) => `${m}=${t.keys}`).join(' ');
  console.log(JSON.stringify({ runId, status, region, direction: a.direction, durationSec: run.sync.durationSec, totals: Object.fromEntries(['copied', 'deferred', 'same', 'gone-from-source', 'immutable-differs', 'excluded', 'copy-failed', 'unreproducible'].map((m) => [m, tot(m).keys])), runFile: join(runDir, 'run.json') }));
  log(`${status}: ${line || 'nothing to do'}`);
  for (const [k, w] of Object.entries(warnings)) log(`WARNING ${k}: ${w.count} (e.g. ${w.samples.slice(0, 3).join(' | ')})`);
  if (aborted) { console.error(`dr-sync: ABORTED: ${aborted}`); process.exit(3); }
  process.exit(failureCount + immutableSkipped > 0 || uploadFailed ? 1 : 0);
}

main().catch((e) => { console.error(`dr-sync: ${e?.message ?? e}`); process.exit(1); });
