#!/usr/bin/env bun
// SEQUENTIAL DATABASE ROUND TRIPS ON THE CONTROL PLANE'S HOT PATHS.
//
// On prod every sequential round trip from the CP (Paris) to its database
// (PlanetScale Frankfurt) costs ~14 ms, so the number of round trips a request
// waits for, one after another, is most of its latency. This counts them on a
// laptop, against a throwaway Postgres 16, with no host and no network: the real
// routes (api/sandboxes.ts, api/hosts.ts) run in process and a fake host agent
// completes their commands. Deterministic: the same tree gives the same numbers.
//
// stdout is `name=value` lines only; everything else goes to stderr.
//
//   <s>_db_rt               sequential round trips the response waited for
//   <s>_db_stmts            statements the request sent before its response
//   <s>_db_tx               transactions among them (each BEGIN rides with the
//                           first statement: the pipelined-BEGIN patch, 0 RT)
//   <s>_pre_enqueue_db_rt   round trips until the host command became visible to
//   <s>_pre_enqueue_db_stmts  a host (its INSERT, or the COMMIT around it)
//   <s>_bg_db_stmts         statements the request issued after its response
//   <s>_phase_<p>_rt/_stmts per phase of the route's own [start-timing] /
//                           [create-timing] clock; `mw` is everything before the
//                           handler, `_tail` everything after its last mark
//
// HOW A ROUND TRIP IS COUNTED
//
// Every statement leaves through postgres.js's Query: tagged templates,
// sql.unsafe, every drizzle query, BEGIN and COMMIT. Query.prototype.handle runs
// once per statement, from the code that awaits it, so it is patched here: a
// statement belongs to the request whose AsyncLocalStorage context issued it.
// Setup, fixtures and the fake host run outside any context and are not counted.
//
// Sequencing is a virtual clock. Every counted statement's reply is held back by
// the same latency (CPRT_LATENCY_MS, default 60; prod is ~14), so the run behaves
// like prod: the database is the slow part and CPU is free. A statement's depth
// is 1 + the highest depth among the request's statements that had COMPLETED
// when it was issued:
//   awaited one after another      depths 1, 2, 3   3 round trips
//   issued together (Promise.all)  depths 1, 1, 1   1 round trip
//   an early read awaited later    overlaps whatever ran beside it
//   BEGIN + first statement        same depth (BEGIN is pipelined); COMMIT is +1
// <s>_db_rt is the clock (highest completed depth) when the response returns.
// The count depends only on the order of events, as long as the CPU between two
// statements stays well under the injected latency. Past it, detached work CAN
// inflate the count: a subpath-mount create issues two volume_subimages touches
// it never awaits, and when the work before its next read ran past 25 ms the
// touches completed first and that read counted one level deeper. On the busy
// bench CP create_mounts_subpath and create_named_idem_mounts came back 8/9 in
// 31 of 117 runs at 25 ms; at 60 ms 12 of 12 iterations agreed, and every
// scenario's totals are the same at 25 and 60 ms (2026-11-09). Hence 60, which
// costs nothing (the gaps between iterations dominate the run). Every scenario
// runs several times and the run fails (exit 3) if their totals disagree.
//
// One statement is one round trip. A cold prepared statement costs a second one
// on the wire (Parse/Describe); prod's warm-on-open pool hides most of those, and
// counting them would depend on which connection a statement landed on.
//
// THE HOST IS SLOW. A start that waits (`?wait_for_state=running`) waits for the
// host, which on prod takes 130-230 ms: work the route does after the command is
// visible (its audit INSERT) overlaps the host and costs nothing. So the fake
// host completes only once the request has nothing in flight, and the clock is
// then reset to the depth at which the command became visible: <s>_db_rt =
// round trips to the enqueue + round trips after the host's report.
//
// WHICH CACHES ARE WARM. Prod's [start-timing] mw p50 ~33 ms says the API key is
// usually cached and the 3 s per-org caches are not. So each measured request is
// on a NEW sandbox of an org that made the same request, on another sandbox,
// CPRT_GAP_S (10) seconds earlier, on a busy control plane: the org's request
// runs, Date.now() moves forward by the gap (every TTL cache in the API reads
// it), another org makes the same request (process-wide caches warm), then the
// measured one runs. Per-org caches under the gap are cold (the 3 s suspension,
// tombstone), longer ones warm (the 30 s API-key and membership cache), and
// per-sandbox ones cold (a new sandbox). CPRT_GAP_S=0: a hot org; 60: a cold one.
//
// WHAT IS EXERCISED
//
// start  POST /v1/sandboxes/:id/start?wait_for_state=running: a stopped sandbox
//        with fresh, complete S3 snap refs on a live, roomy host (the resident
//        start). The fake host reports it running. Checked: 200 running, one
//        sandbox.start carrying snapRefs, row running, one audit row.
// create POST /v1/sandboxes (no wait: the 201 is the latency prod measures), a
//        cold boot of an uploaded public template, no volumes, secrets or network
//        policy. Checked: 201, one sandbox.create on the host, one audit row;
//        the fake host then reports it running.
// Real traffic shapes (operator's Nov 7 sample) are included by default:
// create_named             named, unkeyed, no mounts (the CI-runner org)
// create_named_idem        named AND keyed, no mounts
// create_named_idem_mounts named AND keyed, optional folder drives (Kortix)
//                         Both named creates and mounted creates resolve the
//                         template by NAME, never a tpl_ id.
// start_mounts            resident memory resume with two parked held optional
//                         folder drives, as on stopped Kortix boxes.
// create_wait, create_named_wait, create_named_idem_mounts_wait
//                         the same creates with ?wait_for_state=running, the SDK
//                         and CLI default (sdk-py create, `pt sandbox create`).
//                         The host is slow, as for start: the count is round trips
//                         to the spawn commit + round trips after the host's report.
//                         2026-11-15: all 1,583 prod creates in 6 h used a template
//                         with a region and no GPU, so those branches stay uncounted.
// create_kortix_shape      named, keyed, waited; one drive mounted twice using
//                         legacy array volume_id/mount_path/subpath entries with
//                         omitted share/required (required, private, read/write).
//                         The optional node-share fixtures above remain controls.
// from_snapshot_wait       POST /v1/sandboxes/from-snapshot?wait_for_state=running, a
//                         new sandbox from a user snapshot on the host that holds it
//                         (the snapshot benchmarks' restore). Slow host as above. Also
//                         prints <s>_complete_db_rt / _stmts: the host report's own
//                         round trips before the waiting request answered, which run in
//                         the host's request and stand between its report and the answer.
// resume                   POST /v1/sandboxes/:id/resume?wait_for_state=running, the same stopped
//                         sandbox as start (the E2B-style SDKs' resume()). Same checks as start, with
//                         a sandbox.resume audit row.
// resume_hot               the same resume of a hot-paused sandbox (hotPause.ts: its mark set, its room held by a
//                         hold), which its host resumes in place (result.hotPause). With flags.resume_via_start
//                         its /start handler hands it to /resume's own unless flags.hot_resume_fast.
// snapshot                 POST /v1/sandboxes/:id/snapshot of a running sandbox, which waits for its host.
// start, stop, resume, snapshot and from_snapshot_wait also print <s>_complete_db_rt / _stmts: the host
//                         report's own round trips before the waiting request answered.
// Legacy unnamed / explicit-id creates and unmounted starts remain controls.
// A request that fails any check fails the run (exit 1): fewer round trips from
// a request that stopped doing its work are not an improvement.
// The /v1 middleware is server.ts's, rebuilt from the same exported functions in
// the same order (server.ts starts its loops and listener at import): keep
// v1Middleware below in step with it. Not exercised: warm-pool claims,
// relocation/unarchive, multi-host placement, cross-region forwarding.
//
//   scripts/cp-roundtrips.sh   brings its own Postgres 16, migrates it, runs this
//   cd apps/api && DATABASE_URL=postgres://u:p@127.0.0.1:PORT/db bun scripts/cp-roundtrips.ts
//     (a loopback, migrated database with no live hosts but this script's own)
//
// Env: CPRT_LATENCY_MS (60), CPRT_ITERATIONS (3), CPRT_GAP_S (10),
// CPRT_TRACE=1 (every statement with its depth and phase, to stderr),
// CPRT_ONLY=create_mounts_subpath,... (count only these scenarios).

import { AsyncLocalStorage } from 'node:async_hooks';
import { plugin } from 'bun';
import { dirname, join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const API_DIR = join(import.meta.dir, '..');
const LATENCY_MS = Math.max(1, Number(process.env.CPRT_LATENCY_MS ?? 60));
const ITERATIONS = Math.max(1, Number(process.env.CPRT_ITERATIONS ?? 3));
const GAP_MS = Math.max(0, Number(process.env.CPRT_GAP_S ?? 10)) * 1000;
const TRACE = process.env.CPRT_TRACE === '1';
const log = (...a: unknown[]) => console.error('[cprt]', ...a);
// stdout carries the result lines and nothing else; the API's own logging
// ([db], [start-timing], ...) goes to stderr with everything else.
const emit = (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
console.log = (...a: unknown[]) => console.error(...a);
console.info = (...a: unknown[]) => console.error(...a);

const url = process.env.DATABASE_URL ?? '';
{
  // Throwaway databases only: this writes orgs, hosts and sandboxes.
  let host = '';
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { /* empty */ }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    log(`refusing to run: DATABASE_URL must point at a loopback Postgres (got host '${host || '?'}')`);
    process.exit(2);
  }
}
// The prod EU control plane is region-scoped (sandboxRegionRouter reads the
// sandbox's host region; a single-region CP skips that).
process.env.PT_REGION ??= 'eu-west';
process.env.PT_DB_POOL_MONITOR ??= '0';
// The request pool recycles a connection after 120-150 s (db/poolSize.ts
// requestLifetimeS). A full run lasts longer, and with replies held back a
// recycle landed inside a transaction: `write CONNECTION_CLOSED`, HTTP 500, on
// two of three full runs at 60 ms on the bench (2026-11-09). Recycling guards
// prod's plan cache and write-dead backends; a count needs neither.
process.env.PT_DB_REQUEST_LIFETIME_S ??= '3600';
// Volumes follow object storage, as on prod. A placeholder bucket: the counted
// routes make no object call, and a stray one fails at once.
process.env.PT_S3_BUCKET ??= 'cprt';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:1';
process.env.PT_S3_ACCESS_KEY ??= 'cprt';
process.env.PT_S3_SECRET_KEY ??= 'cprt';
// Throwaway keyring for the secret-bearing fixture only, never a deployed key.
process.env.PT_SECRETS_ACTIVE_KID ??= 'CPRT';
process.env.PT_SECRETS_KEY_CPRT ??= '41'.repeat(32);
const HOST_DC = process.env.CPRT_HOST_DC ?? 'fr-par';

// A stand-in volume gateway for sub_path mounts. A create stats each mount's
// folder on the volume's gateway host (vol/files.ts ensureDir -> statFile)
// before it opens it; this answers "a directory" over TLS, as a host does.
// invmAgent.ts reads the port and CA at import time, so this runs first.
// Gateway calls are HTTP to a host, not database round trips: not counted.
const gwDir = mkdtempSync(join(tmpdir(), 'cprt-gw-'));
{
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(gwDir, 'key.pem'), '-out', join(gwDir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1']);
  if (gen.exitCode !== 0) { log(`openssl: ${gen.stderr.toString()}`); process.exit(2); }
}
const gatewayCalls: string[] = [];
const gateway = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  tls: { cert: readFileSync(join(gwDir, 'cert.pem')), key: readFileSync(join(gwDir, 'key.pem')) },
  fetch(req) {
    const u = new URL(req.url);
    gatewayCalls.push(`${req.method} ${u.pathname}`);
    if (u.pathname.endsWith('/stat')) return Response.json({ path: u.searchParams.get('path'), type: 'dir', size: 0, mtime: 0 });
    return Response.json({ code: 'unavailable', error: 'cprt stand-in gateway' }, { status: 503 });
  },
});
process.env.PT_VSOCK_PROXY_PORT = String(gateway.port);
process.env.PT_VSOCK_PROXY_CA = join(gwDir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID ??= 'cprt';
process.env.PT_CACHE_GRANT_PRIVATE_KEY ??= Buffer.alloc(32, 41).toString('base64url');

// The wall clock the API's TTL caches read. Moved forward between requests only.
let clockShift = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockShift;
// `new Date()` reads the same moved clock. The API stamps records with it and
// compares them with Date.now() (a start's metadata.last_start `at` against the
// request's own start), which on one machine is one clock.
const RealDate = Date;
class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    // @ts-ignore: forwards whichever Date overload the caller used
    if (args.length === 0) super(realNow() + clockShift); else super(...args);
  }
}
(globalThis as any).Date = ShiftedDate;
const jsNow = () => new Date(Date.now());

// ── the hooks ────────────────────────────────────────────────────────────────

type Stmt = {
  n: number; sql: string; depth: number; phase: string; beforeEnd: boolean;
  done: boolean; failed: boolean; writesCommand: boolean; q: any;
};
type Mark = { name: string; clock: number; stmts: number };
class Trace {
  stmts: Stmt[] = [];
  /** Virtual time: the highest depth among this request's completed statements. */
  clock = 0;
  marks: Mark[] = [];
  phase = 'mw';
  routeClock = false;
  ended = false;
  endClock = 0;
  inflight = 0;
  lastActivity = performance.now();
  /** The report's own clock (a waking COMMIT's depth), taken when it first woke a waiter (sandboxEvents). */
  wokeAt: { rt: number; stmts: number } | null = null;
  constructor(readonly name: string, readonly latencyMs = LATENCY_MS) {}
  mark(name: string) {
    this.marks.push({ name, clock: this.clock, stmts: this.stmts.filter((s) => s.beforeEnd).length });
    this.phase = `after:${name}`;
  }
  end() { this.ended = true; this.endClock = this.clock; }
  /** The statement that made the request's host command visible to a host, if any. */
  visibility(): Stmt | null {
    const ins = this.stmts.filter((s) => s.beforeEnd && s.writesCommand && s.done && !s.failed).pop();
    if (!ins) return null;
    if (ins.q?.inTx !== true) return ins;
    return this.stmts.find((s) => s.n > ins.n && /^commit\b/i.test(s.sql) && s.done && !s.failed) ?? ins;
  }
}
const als = new AsyncLocalStorage<Trace>();

const fullText = (q: any): string => {
  const parts: string[] = Array.isArray(q.strings) ? [...q.strings] : [String(q.strings ?? '')];
  return parts.map((p, i) => (i ? `$${i}` : '') + p).join('').replace(/\s+/g, ' ').trim();
};

const queryModule = join(dirname(Bun.resolveSync('postgres', API_DIR)), 'query.js');
const { Query } = await import(queryModule);
const originalHandle = Query.prototype.handle;
Query.prototype.handle = function (this: any) {
  if (!this.executed) {
    const t = als.getStore();
    if (t) track(t, this);
  }
  return originalHandle.call(this);
};

function track(t: Trace, q: any) {
  const text = fullText(q);
  const s: Stmt = {
    n: t.stmts.length + 1, sql: text.slice(0, 150), depth: t.clock + 1,
    phase: t.phase, beforeEnd: !t.ended, done: false, failed: false,
    writesCommand: /insert\s+into\s+"?host_commands"?/i.test(text), q,
  };
  t.stmts.push(s);
  t.inflight++;
  t.lastActivity = performance.now();
  const resolve = q.resolve, reject = q.reject;
  const settle = (fn: (x: unknown) => void, x: unknown, failed: boolean) => {
    setTimeout(() => {
      s.done = true;
      s.failed = failed;
      t.inflight--;
      t.lastActivity = performance.now();
      if (s.depth > t.clock) t.clock = s.depth;
      fn(x);
    }, t.latencyMs);
  };
  q.resolve = (x: unknown) => settle(resolve, x, false);
  q.reject = (x: unknown) => settle(reject, x, true);
}

// The route's own phase clock ([start-timing] / [create-timing]): its marks are
// the phase boundaries. Only the first clock a request creates is the route's;
// a nested one (vol/mounts.ts, per mount) is ignored.
(globalThis as any).__cprtPhaseHook = {
  open() {
    const t = als.getStore();
    if (!t || t.routeClock) return null;
    t.routeClock = true;
    t.mark('mw');
    return t;
  },
  mark(t: Trace | null, name: string) { t?.mark(name); },
};
plugin({
  name: 'cprt-phase-clock',
  setup(build) {
    build.onLoad({ filter: /[/\\]src[/\\]createPhaseClock\.ts$/ }, async ({ path }) => {
      const src = await Bun.file(path).text();
      const renamed = src.replace('export function createPhaseClock(', 'function __cprtCreatePhaseClock(');
      if (renamed === src) throw new Error('cp-roundtrips: createPhaseClock() is no longer `export function createPhaseClock(`; update the hook');
      return {
        loader: 'ts',
        contents: `${renamed}
export function createPhaseClock(now?: () => number): PhaseClock {
  const c = __cprtCreatePhaseClock(now);
  const h = (globalThis as any).__cprtPhaseHook;
  const t = h ? h.open() : null;
  return t ? { ...c, mark(name: string) { c.mark(name); h.mark(t, name); } } : c;
}
`,
      };
    });
  },
});

// ── the app, as server.ts mounts it ─────────────────────────────────────────

const { Hono } = await import('hono');
const postgres = (await import('postgres')).default;
const { sql: appSql, sqlControl } = await import('../src/db/client');
const { loadConfig } = await import('../src/config');
const { authenticateRequest } = await import('../src/auth');
const { auditSafetyNet, flushAudit } = await import('../src/audit');
const { getOrgSuspension } = await import('../src/orgSuspension');
const { isOrgTombstoned } = await import('../src/orgTombstone');
const { tombstoneAllows, suspensionAllows } = await import('../src/writeGatePolicy');
const { isOverLimit } = await import('../src/spendLimits');
const { isUserOverLimit } = await import('../src/userSpendLimits');
const crossRegion = await import('../src/crossRegionProxy');
const { sandboxRegionRouter } = crossRegion;
// server.ts calls this at the top of the write gate when the tree has it (optional so the same
// instrument measures trees from before it existed).
const prefetchSandboxRegion = (crossRegion as Record<string, unknown>).prefetchSandboxRegion as
  ((req: Request) => void) | undefined;
const { sandboxesRoute } = await import('../src/api/sandboxes');
const { hostsRoute } = await import('../src/api/hosts');
const { sha256Hex } = await import('../src/crypto');
const { makeOrg, makeCreditAccount, makeSandbox } = await import('../src/test/factories');
const { newCommitId, newVolumeId } = await import('../src/vol/paths');
const { sealSecret } = await import('../src/orgSecrets/crypto');

// server.ts, in order: request start, authMiddleware, auditSafetyNet, the write
// gate (suspension and tombstone together, then the spend caps),
// sandboxRegionRouter. The org write limiter and the API-key scope gate are
// in-memory for a '*' key and are left out.
function v1Middleware(app: any) {
  app.use('*', async (c: any, next: any) => { c.set('reqStart', performance.now()); c.set('clientRequest', true); await next(); });
  app.use('/v1/*', async (c: any, next: any) => {
    const auth = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', auth);
    await next();
  });
  app.use('/v1/*', auditSafetyNet);
  app.use('/v1/*', async (c: any, next: any) => {
    const method = c.req.method;
    const auth = c.get('auth');
    if (auth && prefetchSandboxRegion) prefetchSandboxRegion(c.req.raw);
    let tombstoneEarly: Promise<boolean> | null = null;
    if (method !== 'GET' && method !== 'HEAD' && auth && auth.role !== 'admin') {
      const p = new URL(c.req.url).pathname;
      if (method !== 'DELETE' && !tombstoneAllows(p)) {
        tombstoneEarly = isOrgTombstoned(auth.orgId);
        tombstoneEarly.catch(() => {});
      }
      if (!suspensionAllows(p)) {
        const susp = await getOrgSuspension(auth.orgId);
        if (susp) return c.json({ error: 'suspended', code: 'organization_suspended' }, 403);
      }
    }
    if (method === 'GET' || method === 'HEAD' || method === 'DELETE') return next();
    if (!auth || auth.role === 'admin') return next();
    const path = new URL(c.req.url).pathname;
    if (!tombstoneAllows(path) && await (tombstoneEarly ?? isOrgTombstoned(auth.orgId))) {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (isOverLimit(auth.orgId)) return c.json({ error: 'usage limit', code: 'usage_limit_exceeded' }, 402);
    if (auth.userId && isUserOverLimit(auth.orgId, auth.userId)) return c.json({ error: 'user limit', code: 'user_usage_limit_exceeded' }, 402);
    return next();
  });
  app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
  app.route('/v1/sandboxes', sandboxesRoute);
  app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), stack: String(e?.stack ?? '').split('\n').slice(0, 6) }, 500));
}
const api = new Hono();
v1Middleware(api);
// The host report a request is counting (tracedWithReport): its clock when it first wakes a waiter.
let reporting: Trace | null = null;
(await import('../src/sandboxEvents')).setCrossProcessEventHook(() => {
  if (reporting && !reporting.wokeAt) reporting.wokeAt = { rt: reporting.clock, stmts: reporting.stmts.filter((x) => x.done).length };
});

const hostApp = new Hono<any>();
let hostAuth: any = null;
hostApp.use('*', async (c: any, next: any) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/internal/hosts', hostsRoute);
hostApp.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e) }, 500));

// ── fixtures (outside any request context: never counted) ────────────────────

const pg = postgres(url, { max: 4, onnotice: () => {} });
// Prod's app_config where it can change the path being counted (EU prod,
// read 2026-11-02): with the code defaults a create took the in-transaction
// placement and the per-org spawn lock, neither of which prod runs. Tenant caps,
// pricing and alert state stay at their defaults. CPRT_APP_CONFIG='{"key": value}'
// adds or overrides keys; CPRT_APP_CONFIG=defaults counts the code defaults.
const PROD_APP_CONFIG: Record<string, unknown> = {
  'create.collapse_spawn_tx': true,
  'placement.reserve_before_spawn_tx': true,
  'placement.prefer_polling_hosts': true,
  'limits.spawn_skip_lock_unlimited_orgs': true,
  'limits.db_warm_on_open': 64,
  'billing.write_mode': 'accumulators',
  'flags.billing_enforced': true,
  'flags.bill_storage': true,
  'flags.bill_volumes': true,
  'flags.inline_guest_contract': true,
  'flags.webhook_secret_aad': true,
  'flags.cell_runtime_enabled': true,
  'flags.tier_auto_upgrade': true,
  'flags.vol_root_volume_enabled': true,
  'flags.shared_volumes_enabled': true,
  'flags.shared_volume_creation_enabled': true,
  'flags.juicefs_volumes_enabled': true,
  'flags.juicefs_multi_rw_enabled': true,
  'flags.storage_nodes_enabled': true,
  'overcommit.ram_alloc_ratio': 1.3,
  'stopsnap.local_ttl_min': 720,
  // On in Prod since 2026-12-11 (api/hosts.ts completeRunningInOneTrip): a start's report commits in one trip.
  'hosts.complete_pipelined': true,
};
{
  const raw = process.env.CPRT_APP_CONFIG;
  const cfg: Record<string, unknown> = raw === 'defaults' ? {} : { ...PROD_APP_CONFIG, ...(raw ? JSON.parse(raw) : {}) };
  for (const [key, value] of Object.entries(cfg)) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'cp-roundtrips')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
  }
  log(`app_config: ${raw === 'defaults' ? 'code defaults' : `${Object.keys(cfg).length} prod keys`}`);
}
await loadConfig(); // as server.ts does at boot: app_config, not the code defaults
(await import('../src/snapshotSig')).init(); // as server.ts does at boot (an ephemeral key here): snapshots are signed

const RUN = `${process.pid.toString(36)}${realNow().toString(36)}`;
const HOST = `host_cprt_${RUN}`;
const TPL = `tpl_cprt_${RUN}`;
// Distinct from the id so name-based creates cannot enter mountReadId.
const TPL_NAME = `cprt-template-${RUN}`;
const CAPTURE_TOKEN = 'cmd_01KZQFF8GS00000000000000T2';
const GENERATION = '1786663000123-0123456789abcdef0123456789abcdef';
let seq = 0;
/** The storage config both the host and every volume carry (the mount path checks they match). */
const VOL_FP = 'c'.repeat(64);

// One host in the fleet, or placement is not the path being counted. An earlier
// run's host is retired; anybody else's live host means the database is not a
// throwaway one, and the count would not be comparable.
await pg`UPDATE hosts SET state = 'offline', last_heartbeat = to_timestamp(0) WHERE id LIKE 'host_cprt_%'`;
{
  const others = await pg`SELECT id FROM hosts WHERE state IN ('ready', 'draining') LIMIT 5` as any[];
  if (others.length) {
    log(`refusing to run: this database has live hosts (${others.map((h: any) => h.id).join(', ')}); use a freshly migrated one (scripts/cp-roundtrips.sh makes one)`);
    await pg.end({ timeout: 1 });
    process.exit(2);
  }
}
await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v)
         VALUES (${HOST}, ${HOST_DC}, 'tz', '198.51.100.40', 'ready', 0, 0, 0, now(), now(), 0)`;
/** Room for everything, nothing allocated, a heartbeat as fresh as the shifted clock. */
const resetHost = () => pg`
  UPDATE hosts SET state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`cprt-${RUN}`}, region = ${HOST_DC}, secret_policy_v = 0, proxy_reachable = true, last_heartbeat = ${jsNow()},
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'dataRoot', '/var/platinum/data'),
    vol_v = 3, vol_config_fingerprint = ${VOL_FP}, internal_ip = '127.0.0.1'
  WHERE id = ${HOST}`;
await resetHost();
await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, region, manifest_s3_key, created_at)
         VALUES (${TPL}, ${TPL_NAME}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, 'ready', ${HOST_DC}, ${`templates/${TPL}/manifest.json`}, now())`;

type Tenant = { orgId: string; userId: string; token: string };
/** A new org with credit, an owner, and a user-minted '*' API key. */
async function freshTenant(): Promise<Tenant> {
  const orgId = await makeOrg(pg as any);
  await makeCreditAccount(pg as any, orgId, 100_000_000);
  const userId = `usr_cprt_${RUN}_${++seq}`;
  await pg`INSERT INTO bauth_user (id, email, email_verified, name) VALUES (${userId}, ${`${userId}@cprt.invalid`}, true, 'cprt')`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${userId}`}, ${orgId}, ${userId}, 'owner')`;
  const pub = `cprt${RUN}${seq}`.toLowerCase();
  const token = `pt_live_${pub}_${'s'.repeat(32)}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${`key_cprt_${RUN}_${seq}`}, ${orgId}, ${userId}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'cprt')`;
  return { orgId, userId, token };
}

/** A stopped sandbox that ran before, with fresh, complete S3 refs, on HOST. */
async function stoppedSandbox(t: Tenant): Promise<string> {
  const id = await makeSandbox(pg as any, { orgId: t.orgId, templateId: TPL, hostId: HOST }, { state: 'stopped', createdBy: t.userId });
  const n = ++seq;
  const prefix = `test/vms/${id}/generations/${GENERATION}`;
  const now = Date.now();
  await pg`UPDATE sandboxes SET state = 'stopped', cpu = 1, ram_mb = 512, disk_gb = 2, region = ${HOST_DC},
      internal_ip = ${`10.77.${(n >> 8) & 255}.${n & 255}`}, vsock_cid = ${900_000 + n}, error_message = NULL,
      started_at = ${new Date(now - 600_000)}, stopped_at = ${new Date(now - 60_000)}, snap_capture_token = ${CAPTURE_TOKEN},
      snap_refs_generation = ${GENERATION},
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
      snap_refs_bucket = 'cprt-bucket', snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`},
      snap_refs_descriptor_etag = 'etag', snap_refs_capture_token = ${CAPTURE_TOKEN}, snap_refs_uploaded_at = ${new Date(now - 30_000)}
    WHERE id = ${id}`;
  return id;
}

/** A stopped sandbox whose host holds it hot-paused (hotPause.ts): its mark, and the hold that keeps its room. */
async function hotPausedSandbox(t: Tenant): Promise<string> {
  const id = await stoppedSandbox(t);
  await pg`UPDATE sandboxes SET hot_paused_until = now() + interval '60 seconds' WHERE id = ${id}`;
  await pg`INSERT INTO host_recent_reservations (host_id, cpu, ram_mb, disk_gb, gpus, sandbox_id, at)
           VALUES (${HOST}, 1, 512, 2, 0, ${id}, clock_timestamp() + interval '1260 seconds')`;
  return id;
}

/** A drive volume of the tenant's at one init commit on head, its gateway on HOST. */
async function mountedVolume(t: Tenant): Promise<string> {
  const vol = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode, region)
           VALUES (${vol}, ${t.orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${VOL_FP},
             ${HOST}, 1, 1, 'drive', ${HOST_DC})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${t.orgId}, 1, true, 'init', 'system', '', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  return vol;
}

/**
 * Kortix's drive: one volume whose folders its sandboxes mount by sub_path
 * (prod 2026-11-04, org …Z3FV: 89% of mounts carry one; the usual pair is
 * "Company" and "Users/<name>" of the same drive). Each folder's image at
 * head is already derived, as in steady state, so no derivation is waited for.
 */
const SUBPATHS = ['Company', 'Users/cprt'];
async function subpathVolume(t: Tenant, subpaths = SUBPATHS): Promise<string> {
  const vol = await mountedVolume(t);
  const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${vol}` as any[];
  for (const [i, sp] of subpaths.entries()) {
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
             VALUES (${vol}, ${v.head_commit_id}, ${sp}, ${String(i + 1).repeat(64)}, ${String(i + 3).repeat(64)}, 1073741824)`;
  }
  return vol;
}

/** The host agent: claim the sandbox's pending command and report it running. `completion`, when given, counts
 *  the report's own round trips (POST /internal/hosts/:id/commands/complete): they stand between the host's
 *  report and the waiting request's answer, but run in the host's request, not in the counted one. */
async function hostCompletes(sandboxId: string, timeoutMs = 5_000, completion?: Trace): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [cmd] = await pg`SELECT id, op FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND status = 'pending' ORDER BY created_at LIMIT 1` as any[];
    if (cmd) {
      await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now(), attempts = attempts + 1 WHERE id = ${cmd.id}`;
      const [row] = await pg`SELECT internal_ip, hot_paused_until IS NOT NULL AS hot FROM sandboxes WHERE id = ${sandboxId}` as any[];
      hostAuth = { orgId: 'org_admin', apiKeyId: 'key_cprt_host', role: 'host', hostId: HOST, scopes: ['host:*'] };
      const report = () => hostApp.request(`/internal/hosts/${HOST}/commands/complete`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cmd.op === 'sandbox.snapshot' ? {
          // What a current agent reports for a snapshot (host-agent main.go
          // sandbox.snapshot + snapshot.go snapshotVM): its result only, no state.
          commandId: cmd.id, status: 'done',
          result: { path: `/var/platinum/data/snapshots/${sandboxId}/${cmd.id}`, sizeBytes: 4096, allocatedBytes: 4096,
                    tookMs: 12, manifestHash: 'ab'.repeat(32) },
        } : cmd.op === 'sandbox.stop' ? {
          // What a current agent reports for a stop that saved memory
          // (host-agent main.go sandbox.stop + stopCompletionResult): the
          // stopped state, the stop's own id as the snapshot capture token, and
          // memorySaved in the result.
          commandId: cmd.id, status: 'done',
          result: { ok: true, memorySaved: true },
          sandboxStateUpdate: { sandboxId, state: 'stopped', snapCaptureToken: cmd.id },
        } : {
          // What a current agent reports for a start it resumed from memory
          // (host-agent snapshotStartCompletionResult): the restore it did.
          commandId: cmd.id, status: 'done',
          // A hot-paused box's start: the host ran the paused VM again in place (host-agent hot_pause.go).
          result: cmd.op === 'sandbox.start' ? { ok: true, restore: 'memory', ramRestored: true, ...(row?.hot ? { hotPause: true } : {}) } : { ok: true },
          sandboxStateUpdate: { sandboxId, state: 'running', internalIp: row?.internal_ip ?? '10.77.250.1' },
        }),
      });
      // CPRT_FOREIGN_REPORT=1: the report reaches a process that did not send the boot (another CP node or
      // colour): no boot hint here (bootOrgHint.ts), as for a create served by one process and reported to another.
      if (process.env.CPRT_FOREIGN_REPORT === '1') (await import('../src/bootOrgHint')).forgetBoot(sandboxId);
      reporting = completion ?? null;
      const res = completion ? await als.run(completion, report) : await report();
      reporting = null;
      completion?.end();
      if (res.status !== 200) log(`fake host: completing ${cmd.op} answered ${res.status}: ${await res.text()}`);
      return res.status === 200;
    }
    await Bun.sleep(1);
  }
  return false;
}

/** The same host, slow like a real resume: it reports only once the request is
 *  parked with nothing in flight, and the request's clock restarts from the depth
 *  at which the command became visible. */
async function slowHostCompletes(t: Trace, sandboxId: string, completion?: Trace): Promise<void> {
  while (!t.ended) {
    const [cmd] = await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${sandboxId} AND status = 'pending' LIMIT 1` as any[];
    if (cmd) break;
    await Bun.sleep(1);
  }
  await reportWhenParked(t, sandboxId, completion);
}

/** A waited request whose host report is counted too: `completeRt`/`completeStmts` are the report's own round
 *  trips and statements up to the commit that woke the waiting request (sandboxEvents: its first notify). They run
 *  in the host's request, between its report and the caller's answer. The report's replies are held back 1 ms,
 *  not CPRT_LATENCY_MS: its depths count the same, and a report as quick as an instant host's leaves the waiting
 *  request's own count (a backstop read it would make past ~500 ms) exactly as it was. */
async function tracedWithReport(label: string, id: string, request: () => Promise<Response>): Promise<Result> {
  const completion = new Trace(`${label}/complete`, 1);
  const r = await traced(label, request, (trace) => slowHostCompletes(trace, id, completion));
  r.completeRt = completion.wokeAt?.rt ?? -1;
  r.completeStmts = completion.wokeAt?.stmts ?? -1;
  if (TRACE) for (const x of completion.stmts) log(`  complete #${String(x.n).padStart(2)} d=${String(x.depth).padStart(2)} ${x.beforeEnd ? '  ' : 'BG'} ${x.sql}`);
  return r;
}

/** The same for a waited create, whose sandbox id exists only once the request made it:
 *  the org's pending sandbox.create names it. */
async function slowHostCompletesCreate(t: Trace, orgId: string): Promise<void> {
  let sandboxId = '';
  while (!t.ended && !sandboxId) {
    const [cmd] = await pg`SELECT hc.sandbox_id FROM host_commands hc JOIN sandboxes s ON s.id = hc.sandbox_id
      WHERE s.org_id = ${orgId} AND hc.op = 'sandbox.create' AND hc.status = 'pending' LIMIT 1` as any[];
    if (cmd) sandboxId = cmd.sandbox_id; else await Bun.sleep(1);
  }
  if (sandboxId) await reportWhenParked(t, sandboxId);
}

async function reportWhenParked(t: Trace, sandboxId: string, completion?: Trace): Promise<void> {
  while (!t.ended && (t.inflight > 0 || performance.now() - t.lastActivity < 3 * LATENCY_MS)) await Bun.sleep(2);
  if (t.ended) return;
  const visible = t.visibility();
  if (visible && visible.depth < t.clock) t.clock = visible.depth;
  await hostCompletes(sandboxId, undefined, completion);
}

// ── one request ──────────────────────────────────────────────────────────────

type Result = {
  label: string; status: number; body: any;
  rt: number; stmts: number; tx: number; bgStmts: number; preRt: number; preStmts: number;
  /** from_snapshot_wait: the host report's own round trips and statements (hostCompletes' `completion`). */
  completeRt?: number; completeStmts?: number;
  phases: Map<string, { rt: number; stmts: number }>;
};

async function traced(label: string, request: () => Promise<Response>, beside?: (t: Trace) => Promise<void>): Promise<Result> {
  const t = new Trace(label);
  const host = beside ? als.exit(() => beside(t)) : null;
  const res = await als.run(t, request);
  t.end();
  const body = await res.json().catch(() => null);
  await host;
  // Let detached work finish so it is reported (as background), not lost.
  while (t.inflight > 0 || performance.now() - t.lastActivity < 4 * LATENCY_MS) await Bun.sleep(LATENCY_MS);

  const before = t.stmts.filter((s) => s.beforeEnd);
  const phases = new Map<string, { rt: number; stmts: number }>();
  let prev = { clock: 0, stmts: 0 };
  for (const m of [...t.marks, { name: '_tail', clock: t.endClock, stmts: before.length }]) {
    const p = phases.get(m.name) ?? { rt: 0, stmts: 0 };
    p.rt += m.clock - prev.clock;
    p.stmts += m.stmts - prev.stmts;
    phases.set(m.name, p);
    prev = m;
  }
  const visible = t.visibility();
  if (TRACE) {
    log(`── ${label}: HTTP ${res.status} rt=${t.endClock} stmts=${before.length} visible@${visible?.depth ?? '-'}`);
    for (const s of t.stmts) {
      log(`  #${String(s.n).padStart(2)} d=${String(s.depth).padStart(2)} ${s.beforeEnd ? '  ' : 'BG'} ${s.phase.padEnd(22)} ${s.failed ? 'ERR ' : ''}${s.sql}`);
    }
    log(`  marks (name@clock/stmts): ${t.marks.map((m) => `${m.name}@${m.clock}/${m.stmts}`).join(' ')}`);
  }
  return {
    label, status: res.status, body,
    rt: t.endClock, stmts: before.length,
    tx: before.filter((s) => /^begin\b/i.test(s.sql)).length,
    bgStmts: t.stmts.length - before.length,
    preRt: visible?.depth ?? -1, preStmts: visible ? before.filter((s) => s.n <= visible.n).length : -1,
    phases,
  };
}

const headers = (t: Tenant) => ({ authorization: `Bearer ${t.token}`, 'content-type': 'application/json' });
const fail = (label: string, problems: string[]) => {
  if (problems.length) throw new Error(`${label}: the request did not do its work, so its count means nothing: ${problems.join('; ')}`);
};

async function startOnce(label: string, t: Tenant, id: string, mounted = false, route: 'start' | 'resume' = 'start'): Promise<Result> {
  await resetHost();
  const r = await tracedWithReport(label, id, () => api.request(`/v1/sandboxes/${id}/${route}?wait_for_state=running&wait_timeout_ms=10000`, {
    method: 'POST', headers: headers(t),
  }));
  const [row] = await pg`SELECT state FROM sandboxes WHERE id = ${id}` as any[];
  const cmds = await pg`SELECT op, status, payload, host_id FROM host_commands WHERE sandbox_id = ${id}` as any[];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = ${`sandbox.${route}`} AND resource_id = ${id}` as any[];
  const problems: string[] = [];
  if (r.status !== 200) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (r.body?.state !== 'running') problems.push(`answered state ${r.body?.state}`);
  if (r.body?.host_id !== HOST) problems.push(`answered host_id ${r.body?.host_id}`);
  if (r.body?.restore !== 'memory' || r.body?.ram_restored !== true) problems.push(`answered restore ${r.body?.restore}/${r.body?.ram_restored}, not memory/true`);
  if (row?.state !== 'running') problems.push(`row state ${row?.state}`);
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.start' || cmds[0].status !== 'done') problems.push(`commands ${JSON.stringify(cmds.map((c: any) => [c.op, c.status]))}`);
  else if (!cmds[0].payload?.snapRefs) problems.push('the start carried no snapRefs (not the resident start path)');
  if (mounted) {
    if (cmds[0]?.host_id !== HOST) problems.push(`not resident: start on ${cmds[0]?.host_id}`);
    const rows = await pg`SELECT state, host_id, retry_at, required, share_requested, share_effective
      FROM volume_mounts WHERE sandbox_id = ${id} AND unmounted_at IS NULL` as any[];
    // Real stopped Kortix boxes have parked held optional drives. The start
    // makes both due again, without assigning them devices until retry attaches.
    if (rows.length !== 2 || rows.some((m: any) => m.state !== 'pending' || m.host_id !== HOST || !m.retry_at
      || m.required !== false || m.share_requested !== 'node' || m.share_effective !== 'private')) {
      problems.push(`held start mount rows ${JSON.stringify(rows)}`);
    }
    if (cmds[0]?.payload?.volMounts?.length) problems.push('held optional drives unexpectedly received boot devices');
  }
  if (aud.n !== 1) problems.push(`sandbox.${route} audit rows: ${aud.n}`);
  fail(label, problems);
  return r;
}

/** A running sandbox on HOST: GET /v1/sandboxes/:id is the read clients poll most (prod 2026-11-04: ~6/s). */
async function runningSandbox(t: Tenant): Promise<string> {
  const id = await stoppedSandbox(t);
  await pg`UPDATE sandboxes SET state = 'running', started_at = ${new Date(Date.now() - 60_000)}, stopped_at = NULL WHERE id = ${id}`;
  return id;
}

async function getOnce(label: string, t: Tenant, id: string): Promise<Result> {
  const r = await traced(label, () => api.request(`/v1/sandboxes/${id}`, { headers: headers(t) }));
  const problems: string[] = [];
  if (r.status !== 200) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (r.body?.id !== id || r.body?.state !== 'running') problems.push(`answered ${r.body?.id}/${r.body?.state}`);
  if (!r.body || !('live_resize' in r.body)) problems.push('no live_resize field in the answer');
  fail(label, problems);
  return r;
}

/** A paginated GET /v1/sandboxes page: dashboards and SDKs poll it (prod 2026-11-05: one org ~1/s, p50 218 ms at the CP). */
async function listOnce(label: string, t: Tenant, id: string): Promise<Result> {
  const r = await traced(label, () => api.request('/v1/sandboxes?paginated=true&limit=50', { headers: headers(t) }));
  const problems: string[] = [];
  if (r.status !== 200) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  const rows = Array.isArray(r.body?.rows) ? r.body.rows : [];
  const mine = rows.find((x: any) => x?.id === id);
  if (!mine) problems.push(`the page lacks ${id}: ${JSON.stringify(r.body)?.slice(0, 300)}`);
  if (!(Number(r.body?.total) >= 1)) problems.push(`total ${r.body?.total}`);
  if (mine && !('live_resize' in mine && 'root_disk' in mine && 'scratch_disk' in mine && 'templateName' in mine)) {
    problems.push(`row fields: ${Object.keys(mine).join(',')}`);
  }
  fail(label, problems);
  return r;
}

/** DELETE of a running sandbox: CI runners delete every box at job end (prod 2026-11-04: p50 330-370 ms at the CP). */
async function deleteOnce(label: string, t: Tenant, id: string): Promise<Result> {
  await resetHost();
  const r = await traced(label, () => api.request(`/v1/sandboxes/${id}`, { method: 'DELETE', headers: headers(t) }));
  const [row] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}` as any[];
  const cmds = await pg`SELECT op FROM host_commands WHERE sandbox_id = ${id}` as any[];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.delete' AND resource_id = ${id}` as any[];
  const problems: string[] = [];
  if (r.status !== 200 || r.body?.state !== 'stopping') problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (!row?.deleted_at || row?.state !== 'stopping') problems.push(`row ${JSON.stringify(row)}`);
  if (!cmds.some((c: any) => c.op === 'sandbox.delete')) problems.push(`commands ${JSON.stringify(cmds)}`);
  if (aud.n !== 1) problems.push(`sandbox.delete audit rows: ${aud.n}`);
  fail(label, problems);
  return r;
}

/** POST /v1/sandboxes/:id/stop, waited the way a user waits for a stopped box
 *  (prod probe 2026-11-22: stop p50 ~470 ms, the slowest lifecycle call after
 *  create). The host reports only once the request is parked, as on a real
 *  stop, so what is counted is the request's own work: claim + enqueue, the
 *  wait, and reading back the stop record. */
async function stopOnce(label: string, t: Tenant, id: string): Promise<Result> {
  await resetHost();
  const r = await tracedWithReport(label, id, () => api.request(`/v1/sandboxes/${id}/stop?wait_for_state=stopped&wait_timeout_ms=10000`, {
    method: 'POST', headers: headers(t),
  }));
  const [row] = await pg`SELECT state, snap_capture_token FROM sandboxes WHERE id = ${id}` as any[];
  const cmds = await pg`SELECT id, op, status FROM host_commands WHERE sandbox_id = ${id}` as any[];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.stop' AND resource_id = ${id}` as any[];
  const problems: string[] = [];
  if (r.status !== 200) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (r.body?.state !== 'stopped') problems.push(`answered state ${r.body?.state}`);
  if (r.body?.memory_saved !== true) problems.push(`answered memory_saved ${r.body?.memory_saved}, not true`);
  if (row?.state !== 'stopped') problems.push(`row state ${row?.state}`);
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.stop' || cmds[0].status !== 'done') problems.push(`commands ${JSON.stringify(cmds.map((c: any) => [c.op, c.status]))}`);
  else if (row?.snap_capture_token !== cmds[0].id) problems.push('the stop\'s capture token was not recorded');
  if (aud.n !== 1) problems.push(`sandbox.stop audit rows: ${aud.n}`);
  fail(label, problems);
  return r;
}

// A waited create: the fake host reported it during the request, so the request
// answered 201 with the box running and its one command is done.
const WAITED = '?wait_for_state=running&wait_timeout_ms=10000';
const waitedRunning = (r: Result, cmds: any[]) =>
  r.status === 201 && r.body?.state === 'running' && cmds.length === 1 && cmds[0].status === 'done';

// create_named_secrets exercises the same named/keyed first-create contract
// with two bound credentials. No observed production share is claimed.
// Both rules must already carry persisted placeholders when boot is enqueued.
// Legacy unnamed creates remain controls. Nov 7 traffic is named: the CI-runner org
// unkeyed, Kortix keyed AND named (almost always mounted).
async function createOnce(label: string, t: Tenant, idem = false, named = false, wait = false, secrets = false): Promise<Result> {
  await resetHost();
  const secretIds: string[] = [];
  if (secrets) {
    await pg`UPDATE hosts SET secret_policy_v = 2, metadata = metadata || ${pg.json({ netPolicyV: 2 })}::jsonb WHERE id = ${HOST}`;
    for (const [i, host] of ['api.cprt.invalid', 'other.cprt.invalid'].entries()) {
      const id = `sec_${String(++seq).padStart(26, '0')}`;
      const name = `cprt-secret-${RUN}-${seq}`;
      const ctx = { purpose: 'org_secret.value' as const, orgId: t.orgId, secretId: id, gen: 1,
        allow: [host], headers: ['authorization'], onEcho: 'block' as const };
      const enc = sealSecret(`cprt-throwaway-value-${i}`, ctx);
      await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers, current_gen, on_echo)
        VALUES (${id}, ${t.orgId}, ${name}, ${pg.json(ctx.allow)}, ${pg.json(ctx.headers)}, 1, 'block')`;
      await pg`INSERT INTO org_secret_versions (secret_id, gen, value_enc) VALUES (${id}, 1, ${pg.json(enc)})`;
      secretIds.push(id);
    }
  }
  const key = idem ? `cprt-${label}-${++seq}` : undefined;
  const name = named ? `cprt-named-${RUN}-${++seq}` : undefined;
  const r = await traced(label, () => api.request(`/v1/sandboxes${wait ? WAITED : ''}`, {
    method: 'POST', headers: { ...headers(t), ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify({ template: named ? TPL_NAME : TPL, name, cpu: 1, ram_mb: 512, disk_gb: 2, ...(secrets ? { secrets: secretIds } : {}) }),
  }), wait ? (trace) => slowHostCompletesCreate(trace, t.orgId) : undefined);
  const id = r.body?.id;
  const cmds = id ? await pg`SELECT op, status, host_id, payload FROM host_commands WHERE sandbox_id = ${id}` as any[] : [];
  const ran = id ? (wait ? waitedRunning(r, cmds) : await hostCompletes(id)) : false;
  const [row] = id ? await pg`SELECT state FROM sandboxes WHERE id = ${id}` as any[] : [];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.create' AND resource_id = ${id ?? ''}` as any[];
  const problems: string[] = [];
  if (r.status !== 201) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.create' || cmds[0].host_id !== HOST) problems.push(`commands ${JSON.stringify(cmds)}`);
  if (!ran || row?.state !== 'running') problems.push(`after the host's report: ${row?.state}`);
  if (aud.n !== 1) problems.push(`sandbox.create audit rows: ${aud.n}`);
  if (secrets && id) {
    const bindings = await pg`SELECT id, secret_id, placeholder, revoked_at FROM sandbox_secret_bindings WHERE sandbox_id = ${id} ORDER BY id`;
    const rules = cmds[0]?.payload?.egress?.rules;
    if (bindings.length !== 2 || bindings.some(b => b.revoked_at || !secretIds.includes(b.secret_id))) problems.push('missing live credential bindings');
    for (const [i, host] of ['api.cprt.invalid', 'other.cprt.invalid'].entries()) {
      const binding = bindings.find(b => b.secret_id === secretIds[i]);
      const rule = Array.isArray(rules) ? rules.find((rule: any) => rule.host === host) : null;
      if (!binding || !/^pt_secret_/.test(binding.placeholder) || rule?.headers?.authorization !== binding.placeholder) problems.push(`boot credential rule missing for ${host}`);
    }
    if (cmds[0]?.payload?.egress?.domains?.length !== 0 || cmds[0]?.payload?.egress?.proxy !== true) problems.push('default-open credential egress changed');
    if (JSON.stringify(r.body).includes('pt_secret_') || JSON.stringify(cmds[0]?.payload).includes('cprt-throwaway-value-')) problems.push('credential or placeholder leaked');
  }
  if (named && id) await checkNamedCreate(t, id, name!, key, r.body, problems);
  fail(label, problems);
  return r;
}

// create_mounts  POST /v1/sandboxes with two whole-volume drive mounts (the
//   shape of a Kortix create, minus its sub_path images). Checked: 201, one
//   sandbox.create whose payload carries both mounts, two volume_mounts rows on
//   HOST, and the host's report.
//
// create_mounts_opt  the same two mounts as Kortix sends them: each asks for
//   share "node" and is optional (required: false). Both run private: a block
//   volume never runs node share (#3585, share_fallback_reason block_private),
//   and with node share off the reason is flag_off. Like Kortix's, the request
//   carries an Idempotency-Key (a fresh one: no replay).
/** The two reasons an optional node-share mount runs private on this fixture:
 *  node share switched off (flag_off), or a block volume, which since #3585
 *  never runs node share (block_private). Either is the request having done its
 *  work; anything else is not. */
const PRIVATE_FALLBACK = new Set(['flag_off', 'block_private']);

async function createMountsOnce(label: string, t: Tenant, opt = false): Promise<Result> {
  await resetHost();
  const [a, b] = [await mountedVolume(t), await mountedVolume(t)];
  const extra = opt ? { share: 'node', required: false } : {};
  const r = await traced(label, () => api.request('/v1/sandboxes', {
    method: 'POST', headers: { ...headers(t), ...(opt ? { 'idempotency-key': `cprt-${label}-${Math.random().toString(36).slice(2)}` } : {}) },
    body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, volumes: { '/data': { volume: a, ...extra }, '/work': { volume: b, ...extra } } }),
  }));
  const id = r.body?.id;
  const cmds = id ? await pg`SELECT op, payload FROM host_commands WHERE sandbox_id = ${id}` as any[] : [];
  const rows = id ? await pg`SELECT volume_id, host_id, required, share_requested, share_effective, share_fallback_reason FROM volume_mounts WHERE sandbox_id = ${id} AND unmounted_at IS NULL` as any[] : [];
  const ran = id ? await hostCompletes(id) : false;
  const [row] = id ? await pg`SELECT state FROM sandboxes WHERE id = ${id}` as any[] : [];
  const problems: string[] = [];
  if (r.status !== 201) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  const mounts = cmds[0]?.payload?.volMounts;
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.create' || !Array.isArray(mounts) || mounts.length !== 2) problems.push(`commands ${JSON.stringify(cmds.map((c: any) => ({ op: c.op, volMounts: c.payload?.volMounts?.length })))}`);
  if (rows.length !== 2 || rows.some((m: any) => m.host_id !== HOST)) problems.push(`mount rows ${JSON.stringify(rows)}`);
  if (opt && rows.some((m: any) => m.required !== false || m.share_requested !== 'node' || m.share_effective !== 'private' || !PRIVATE_FALLBACK.has(m.share_fallback_reason))) {
    problems.push(`optional node-share rows ${JSON.stringify(rows)}`);
  }
  if (!ran || row?.state !== 'running') problems.push(`after the host's report: ${row?.state}`);
  fail(label, problems);
  return r;
}

// create_mounts_subpath: Kortix's own shape. One drive mounted twice, at
// /drives/company (Company) and /drives/me (Users/<name>), both optional node
// shares like create_mounts_opt, with an Idempotency-Key.
async function createSubpathMountsOnce(label: string, t: Tenant, named = false, wait = false, legacyRequired = false): Promise<Result> {
  await resetHost();
  const subpaths = legacyRequired ? ['Company', 'Users/probe'] : SUBPATHS;
  const drive = await subpathVolume(t, subpaths);
  const extra = { share: 'node', required: false };
  const calls0 = gatewayCalls.length;
  const key = `cprt-${label}-${++seq}`;
  const name = named ? `cprt-named-mount-${RUN}-${++seq}` : undefined;
  const r = await traced(label, () => api.request(`/v1/sandboxes${wait ? WAITED : ''}`, {
    method: 'POST', headers: { ...headers(t), 'idempotency-key': key },
    body: JSON.stringify({ template: named ? TPL_NAME : TPL, name, cpu: 1, ram_mb: 512, disk_gb: 2, volumes: legacyRequired ? [
      // Deliberately omit share, required and mode: exercise the actual legacy
      // defaults, not the optional node-share fast path under another name.
      { volume_id: drive, mount_path: '/drive/company', subpath: `/${subpaths[0]}` },
      { volume_id: drive, mount_path: '/drive/me', subpath: `/${subpaths[1]}` },
    ] : {
      '/drives/company': { volume: drive, subdir: `/${SUBPATHS[0]}`, ...extra },
      '/drives/me': { volume: drive, subdir: `/${SUBPATHS[1]}`, ...extra },
    } }),
  }), wait ? (trace) => slowHostCompletesCreate(trace, t.orgId) : undefined);
  const id = r.body?.id;
  const cmds = id ? await pg`SELECT op, status, host_id, payload FROM host_commands WHERE sandbox_id = ${id}` as any[] : [];
  const rows = id ? await pg`SELECT id, volume_id, mount_path, sub_path, read_only, host_id, mounted_commit_id, required, retry_at, share_requested, share_effective, share_fallback_reason FROM volume_mounts WHERE sandbox_id = ${id} AND unmounted_at IS NULL ORDER BY sub_path` as any[] : [];
  const ran = id ? (wait ? waitedRunning(r, cmds) : await hostCompletes(id)) : false;
  const [row] = id ? await pg`SELECT state FROM sandboxes WHERE id = ${id}` as any[] : [];
  const problems: string[] = [];
  if (r.status !== 201) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  const mounts = cmds[0]?.payload?.volMounts;
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.create' || !Array.isArray(mounts) || mounts.length !== 2) problems.push(`commands ${JSON.stringify(cmds.map((c: any) => ({ op: c.op, volMounts: c.payload?.volMounts?.length })))}`);
  if (rows.length !== 2 || rows.map((m: any) => m.sub_path).join(',') !== [...subpaths].sort().join(',') || rows.some((m: any) => m.host_id !== HOST)) problems.push(`mount rows ${JSON.stringify(rows)}`);
  if (named && id) {
    await checkNamedCreate(t, id, name!, key, r.body, problems);
    if (!legacyRequired && rows.some((m: any) => m.required !== false || m.share_requested !== 'node'
      || m.share_effective !== 'private' || !PRIVATE_FALLBACK.has(m.share_fallback_reason))) {
      problems.push(`named optional node-share rows ${JSON.stringify(rows)}`);
    }
  }
  if (legacyRequired) {
    if (cmds[0]?.host_id !== HOST) problems.push(`command host ${cmds[0]?.host_id}`);
    if (rows.some((m: any) => m.volume_id !== drive || m.required !== true || m.read_only !== false
      || m.retry_at !== null || m.share_requested !== null || m.share_effective !== null || m.share_fallback_reason !== null)) {
      problems.push(`legacy required/private defaults ${JSON.stringify(rows)}`);
    }
    for (const [i, sp] of subpaths.entries()) {
      const expectedPath = i === 0 ? '/drive/company' : '/drive/me';
      const row = rows.find((m: any) => m.sub_path === sp);
      const mount = Array.isArray(mounts) ? mounts.find((m: any) => m.subPath === sp) : null;
      if (row?.mount_path !== expectedPath || !row?.mounted_commit_id || !mount || mount.mountId !== row?.id
        || mount.volumeId !== drive || mount.mountPath !== expectedPath || mount.readOnly !== false || mount.optional !== undefined) {
        problems.push(`legacy mount identity/path/required for ${sp}: ${JSON.stringify({ row, mount })}`);
      }
    }
    await flushAudit();
    const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.create' AND resource_id = ${id ?? ''}` as any[];
    if (aud.n !== 1) problems.push(`sandbox.create audit rows: ${aud.n}`);
  }
  // Each mount opens its own folder's image (subpathVolume's fixture shas).
  for (const [i, sp] of subpaths.entries()) {
    const m = Array.isArray(mounts) ? mounts.find((x: any) => x.subPath === sp) : null;
    if (m?.commit?.imageSha !== String(i + 1).repeat(64) || m?.commit?.subPath !== sp) problems.push(`volMount for ${sp} opens ${JSON.stringify(m?.commit ?? null)}`);
  }
  if (gatewayCalls.length - calls0 < 2) problems.push(`the folders were not stat-ed on the gateway (${gatewayCalls.slice(calls0).join(', ') || 'no calls'})`);
  if (!ran || row?.state !== 'running') problems.push(`after the host's report: ${row?.state}`);
  fail(label, problems);
  return r;
}

// Verify the request's name, name-based template resolution and key committed.
async function checkNamedCreate(t: Tenant, id: string, name: string, key: string | undefined, body: any, problems: string[]) {
  const [row] = await pg`SELECT name, template_id FROM sandboxes WHERE id = ${id} AND org_id = ${t.orgId}` as any[];
  if (body?.name !== name || row?.name !== name || row?.template_id !== TPL) problems.push(`named template resolution ${JSON.stringify(row)}/${body?.name}`);
  const keys = await pg`SELECT key FROM sandbox_idempotency_keys WHERE sandbox_id = ${id} AND org_id = ${t.orgId}` as any[];
  if (key ? keys.length !== 1 || keys[0].key !== key : keys.length !== 0) problems.push(`idempotency rows ${JSON.stringify(keys)}`);
}

/** A running sandbox on HOST with one user snapshot of it, held on HOST: what POST /v1/sandboxes/from-snapshot restores. */
async function snapshottedSandbox(t: Tenant): Promise<string> {
  const id = await runningSandbox(t);
  const snapId = `snap_cprt_${RUN}_${++seq}`;
  await pg`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, host_id, created_at)
           VALUES (${snapId}, ${id}, ${`snapshots/${id}/${snapId}`}, 'cprt', 4096, 4096, 'user', ${HOST}, now())`;
  return snapId;
}

/** The same slow host for a waited from-snapshot, whose new sandbox exists only once the request made it:
 *  the org's pending sandbox.clone names it. */
async function slowHostCompletesClone(t: Trace, orgId: string, completion: Trace): Promise<void> {
  let sandboxId = '';
  while (!t.ended && !sandboxId) {
    const [cmd] = await pg`SELECT hc.sandbox_id FROM host_commands hc JOIN sandboxes s ON s.id = hc.sandbox_id
      WHERE s.org_id = ${orgId} AND hc.op = 'sandbox.clone' AND hc.status = 'pending' LIMIT 1` as any[];
    if (cmd) sandboxId = cmd.sandbox_id; else await Bun.sleep(1);
  }
  if (sandboxId) await reportWhenParked(t, sandboxId, completion);
}

/** POST /v1/sandboxes/from-snapshot?wait_for_state=running: a new sandbox from one of the org's user
 *  snapshots, on the host that holds it, waited the way the SDKs and the snapshot benchmarks wait. The host
 *  is slow, as for start: round trips to the clone's enqueue + round trips after the host's report.
 *  Checked: 201 running, one sandbox.clone done on HOST naming the snapshot, row running, one audit row. */
async function fromSnapshotOnce(label: string, t: Tenant, snapId: string): Promise<Result> {
  await resetHost();
  const completion = new Trace(`${label}/complete`);
  // The report's round trips that had completed when the waiting request answered: the ones between the host's
  // report and the caller's answer (the report goes on after its COMMIT wakes the waiter; that tail is not counted).
  let woke = { rt: -1, stmts: -1 };
  const r = await traced(label, () => api.request(`/v1/sandboxes/from-snapshot${WAITED}`, {
    method: 'POST', headers: headers(t), body: JSON.stringify({ snapshot_id: snapId }),
  }).then((res) => { woke = { rt: completion.clock, stmts: completion.stmts.filter((x) => x.done).length }; return res; }),
  (trace) => slowHostCompletesClone(trace, t.orgId, completion));
  r.completeRt = woke.rt;
  r.completeStmts = woke.stmts;
  if (TRACE) for (const x of completion.stmts) log(`  complete #${String(x.n).padStart(2)} d=${String(x.depth).padStart(2)} ${x.beforeEnd ? '  ' : 'BG'} ${x.sql}`);
  const id = r.body?.id;
  const cmds = id ? await pg`SELECT op, status, host_id, payload FROM host_commands WHERE sandbox_id = ${id}` as any[] : [];
  const [row] = id ? await pg`SELECT state, host_id FROM sandboxes WHERE id = ${id}` as any[] : [];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.clone' AND resource_id = ${id ?? ''}` as any[];
  const problems: string[] = [];
  if (r.status !== 201 || r.body?.state !== 'running' || r.body?.snapshot_id !== snapId) problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.clone' || cmds[0].status !== 'done' || cmds[0].host_id !== HOST
    || cmds[0].payload?.snapshotId !== snapId) problems.push(`commands ${JSON.stringify(cmds.map((c: any) => [c.op, c.status, c.host_id, c.payload?.snapshotId]))}`);
  if (row?.state !== 'running' || row?.host_id !== HOST) problems.push(`row ${JSON.stringify(row)}`);
  if (aud.n !== 1) problems.push(`sandbox.clone audit rows: ${aud.n}`);
  fail(label, problems);
  return r;
}

/** POST /v1/sandboxes/:id/snapshot of a running sandbox, which waits for its host (prod 2026-12-25 us-east: the
 *  control plane's share ~200 ms around a 12 ms host snapshot). The host is slow, as for start: round trips to
 *  the command's enqueue + round trips after the host's report, and the report's own (snapshot_complete_db_rt).
 *  Checked: 200 with the snapshot's id, size and signature, one sandbox.snapshot done, one snapshots row for it
 *  on HOST, one audit row. */
async function snapshotOnce(label: string, t: Tenant, id: string): Promise<Result> {
  await resetHost();
  const r = await tracedWithReport(label, id, () => api.request(`/v1/sandboxes/${id}/snapshot`, {
    method: 'POST', headers: headers(t), body: '{}',
  }));
  const cmds = await pg`SELECT op, status, payload FROM host_commands WHERE sandbox_id = ${id}` as any[];
  const snaps = await pg`SELECT id, host_id, size_bytes, kind, manifest_signature FROM snapshots WHERE sandbox_id = ${id}` as any[];
  await flushAudit();
  const [aud] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${t.orgId} AND action = 'sandbox.snapshot' AND resource_id = ${id}` as any[];
  const problems: string[] = [];
  const snapId = r.body?.id;
  if (r.status !== 200 || !snapId || r.body?.sandbox_id !== id || r.body?.size_bytes !== 4096 || r.body?.signed !== true) {
    problems.push(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
  }
  if (cmds.length !== 1 || cmds[0].op !== 'sandbox.snapshot' || cmds[0].status !== 'done' || cmds[0].payload?.snapshotId !== snapId) {
    problems.push(`commands ${JSON.stringify(cmds.map((c: any) => [c.op, c.status, c.payload?.snapshotId]))}`);
  }
  if (snaps.length !== 1 || snaps[0].id !== snapId || snaps[0].host_id !== HOST || Number(snaps[0].size_bytes) !== 4096
    || snaps[0].kind !== 'user' || snaps[0].manifest_signature === 'unsigned-v1') problems.push(`snapshot rows ${JSON.stringify(snaps)}`);
  if (aud.n !== 1) problems.push(`sandbox.snapshot audit rows: ${aud.n}`);
  fail(label, problems);
  return r;
}

async function stoppedMountedSandbox(t: Tenant): Promise<string> {
  const id = await stoppedSandbox(t);
  const drive = await subpathVolume(t);
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${drive}` as any[];
  for (const [i, sp] of SUBPATHS.entries()) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, state, generation,
      base_commit_id, mounted_commit_id, share_requested, share_effective, share_fallback_reason, required, retry_at, updated_at)
      VALUES (${`vm_cprt_${RUN}_${++seq}`}, ${drive}, ${t.orgId}, ${id}, ${HOST}, ${i === 0 ? '/drives/company' : '/drives/me'}, ${sp},
        'parked', 1, ${vol.head_commit_id}, ${vol.head_commit_id}, 'node', 'private', 'flag_off', false, ${jsNow()}, ${jsNow()})`;
  }
  return id;
}

const KINDS = ['start', 'stop', 'get', 'list', 'delete', 'create', 'create_idem', 'create_mounts', 'create_mounts_opt', 'create_mounts_subpath',
  'create_named', 'create_named_idem', 'create_named_idem_mounts', 'start_mounts',
  'create_wait', 'create_named_wait', 'create_named_idem_mounts_wait', 'create_kortix_shape', 'create_named_secrets',
  'from_snapshot_wait', 'resume', 'resume_hot', 'snapshot'] as const;
type Kind = typeof KINDS[number];
const once = (kind: Kind, label: string, t: Tenant, sbx: string) =>
  kind === 'from_snapshot_wait' ? fromSnapshotOnce(label, t, sbx)
    : kind === 'resume' || kind === 'resume_hot' ? startOnce(label, t, sbx, false, 'resume')
    : kind === 'snapshot' ? snapshotOnce(label, t, sbx)
    : kind === 'create_named_secrets' ? createOnce(label, t, true, true, false, true)
    : kind === 'start_mounts' ? startOnce(label, t, sbx, true)
    : kind === 'create_kortix_shape' ? createSubpathMountsOnce(label, t, true, true, true)
    : kind === 'create_wait' ? createOnce(label, t, false, false, true)
    : kind === 'create_named_wait' ? createOnce(label, t, false, true, true)
    : kind === 'create_named_idem_mounts_wait' ? createSubpathMountsOnce(label, t, true, true)
    : kind === 'create_named' ? createOnce(label, t, false, true)
    : kind === 'create_named_idem' ? createOnce(label, t, true, true)
    : kind === 'create_named_idem_mounts' ? createSubpathMountsOnce(label, t, true)
    : kind === 'start' ? startOnce(label, t, sbx) : kind === 'stop' ? stopOnce(label, t, sbx) : kind === 'get' ? getOnce(label, t, sbx) : kind === 'list' ? listOnce(label, t, sbx) : kind === 'delete' ? deleteOnce(label, t, sbx) : kind === 'create' ? createOnce(label, t)
    : kind === 'create_idem' ? createOnce(label, t, true)
    : kind === 'create_mounts_subpath' ? createSubpathMountsOnce(label, t)
    : createMountsOnce(label, t, kind === 'create_mounts_opt');

/** One measured request: an org that made the same request GAP ago, on a busy CP. */
async function iteration(kind: Kind, label: string): Promise<Result> {
  const me = await freshTenant();
  const fixture = (t: Tenant) => kind === 'from_snapshot_wait' ? snapshottedSandbox(t) : kind === 'start_mounts' ? stoppedMountedSandbox(t) : kind === 'start' || kind === 'resume' ? stoppedSandbox(t) : kind === 'resume_hot' ? hotPausedSandbox(t) : kind === 'stop' || kind === 'get' || kind === 'list' || kind === 'delete' || kind === 'snapshot' ? runningSandbox(t) : Promise.resolve('');
  const sbx = await fixture(me);
  // The org's previous call, on another of its sandboxes: whatever that path
  // caches per org or per key is now cached.
  await once(kind, `${label}/previous`, me, await fixture(me));
  clockShift += GAP_MS;
  // Somebody else's identical request in between: process-wide caches are warm.
  const other = await freshTenant();
  const otherSbx = await fixture(other);
  const warmedAt = Date.now();
  await once(kind, `${label}/other-org`, other, otherSbx);
  // The measured request starts at the clock that one started at, so a process-wide TTL it found
  // alive cannot run out before this one reads it. Otherwise the 60 s billing guard probes landed
  // on 2 of 40 measured deletes, a statement no request of its own causes, and a run failed with
  // "iterations disagree" whenever the timing lined up.
  clockShift -= Date.now() - warmedAt;
  return once(kind, label, me, sbx);
}

// ── main ─────────────────────────────────────────────────────────────────────

const lines = (scenario: string, r: Result): string[] => {
  const out = [
    `${scenario}_db_rt=${r.rt}`,
    `${scenario}_db_stmts=${r.stmts}`,
    `${scenario}_db_tx=${r.tx}`,
    `${scenario}_pre_enqueue_db_rt=${r.preRt}`,
    `${scenario}_pre_enqueue_db_stmts=${r.preStmts}`,
    `${scenario}_bg_db_stmts=${r.bgStmts}`,
    ...(r.completeRt !== undefined ? [`${scenario}_complete_db_rt=${r.completeRt}`, `${scenario}_complete_db_stmts=${r.completeStmts}`] : []),
  ];
  for (const [p, v] of r.phases) {
    if (p === '_tail' && v.rt === 0 && v.stmts === 0) continue;
    const key = p.replace(/[^a-z0-9_]/gi, '_');
    out.push(`${scenario}_phase_${key}_rt=${v.rt}`, `${scenario}_phase_${key}_stmts=${v.stmts}`);
  }
  return out;
};

let exit = 0;
try {
  const t0 = performance.now();
  const out: string[] = [];
  const only = (process.env.CPRT_ONLY ?? '').split(',').filter(Boolean);
  const unknown = only.filter(k => !(KINDS as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`unknown CPRT_ONLY scenarios: ${unknown.join(', ')}`);
  for (const kind of KINDS.filter((k) => !only.length || only.includes(k))) {
    await iteration(kind, `${kind}/warmup`); // module loads, JIT, pool connections
    const runs: string[][] = [];
    for (let i = 1; i <= ITERATIONS; i++) runs.push(lines(kind, await iteration(kind, `${kind}#${i}`)));
    // The count is the totals: round trips, statements, transactions, pre-enqueue and background. They must
    // agree. Per-phase attribution (<s>_phase_<p>_*) is reported but not required to: since the request
    // openings (#3062, #3072) overlap reads with auth, a few statements land in p_body or p_template by
    // timing (2026-11-09: p_body 3/0/0 vs p_template 0/3/3 with every total equal), and that made honest
    // counts exit 3 and blocked a real DELETE 7 -> 6 win on the bench.
    const totals = (r: string[]) => r.filter((l) => !l.includes('_phase_')).join('\n');
    if (runs.some((r) => totals(r) !== totals(runs[0]))) {
      log(`${kind}: iterations disagree, so this count is not deterministic at CPRT_LATENCY_MS=${LATENCY_MS}:`);
      runs.forEach((r, i) => log(`  #${i + 1}: ${r.join(' ')}`));
      exit = 3;
    } else if (runs.some((r) => r.join('\n') !== runs[0].join('\n'))) {
      log(`${kind}: totals agree; per-phase attribution varies between iterations (timing), reporting #1`);
    }
    out.push(...runs[0]);
  }
  out.push(`cprt_latency_ms=${LATENCY_MS}`, `cprt_gap_s=${GAP_MS / 1000}`, `cprt_iterations=${ITERATIONS}`);
  emit(out.join('\n'));
  log(`done in ${Math.round(performance.now() - t0)} ms`);
} catch (e: any) {
  log(e?.stack ?? e);
  exit = 1;
} finally {
  // Retire this run's host so a rerun on the same database starts from one host.
  // Nothing else is torn down: modules imported with the routes hold timers, and
  // the throwaway database goes with its container.
  await pg`UPDATE hosts SET state = 'offline', last_heartbeat = to_timestamp(0) WHERE id = ${HOST}`.catch(() => {});
  await pg.end({ timeout: 1 }).catch(() => {});
  await Promise.all([appSql.end({ timeout: 1 }), sqlControl.end({ timeout: 1 })]).catch(() => {});
  gateway.stop(true);
  rmSync(gwDir, { recursive: true, force: true });
  process.exit(exit);
}
