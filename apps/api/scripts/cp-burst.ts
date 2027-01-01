#!/usr/bin/env bun
// A CREATE BURST AGAINST A DISTANT DATABASE: N creates of one org at once,
// through the real create route, in process, timed per phase ([create-timing]).
//
// The control plane's create path is bound by its database's distance and its
// request pool, not by CPU: a us-east create waits ~9.5 ms per round trip, and a
// pool of 16 connections carries every create's admission, host reservation and
// spawn transaction. A laptop with a local Postgres shows none of that. This
// runs the route against a Postgres whose replies are delayed (cp-burst.sh puts
// netem on the container's interface), with the pool sized and floored as on the
// us-east control plane and the app_config that changes the create path read
// from it, and reports where each create's time went.
//
//   apps/api/scripts/cp-burst.sh            # brings its own delayed Postgres 16
//
// Env: CPB_N (100) creates per burst, CPB_ARMS (off,on,off,on): one burst per
// arm, CPB_ARM_CONFIG ('{"on":{"key":value},"off":{...}}'): the app_config each
// arm sets before its burst, CPB_IDLE_S (35): the pause before each burst, long
// enough for the pool's idle connections to close as on a quiet control plane,
// CPB_APP_CONFIG ('{"k":v}'): more app_config, CPB_LINES (path): every
// [create-timing] line, per arm, CPB_PRESENCE (0): template presence entries
// on each host (a prod general host has ~1,300: ~150 KB raw, stored compressed
// out of line), in metadata, or in hosts.template_presence for an arm that turns
// flags.host_template_presence_column on, as its heartbeats would. stdout is the
// summary only.
//
// CPB_COMPLETE=1: the creates wait for running (?wait_for_state=running), and a fake host per host claims each
// sandbox's command (directly, not through the delay) and, CPB_HOST_RUN_MS later (a range 'lo-hi', uniform; default
// 150-350), reports it running through the real hosts route (POST /internal/hosts/:id/commands/complete, through the
// delay, on the request pool), as a host agent does. The summary then says how long each create waited after its
// host's report (finished: host_commands.finished_at, this process's clock) until it was answered. CPB_FOREIGN_REPORT=1:
// the report arrives without this process's boot hint (bootOrgHint.ts), as at a control-plane process other than the one
// that served the create. CPB_AFTER=delete: each answered create is deleted at once through the API, as the board's
// benchmark does after its exec, so the reports of the burst's late creates meet that traffic. CPB_PEER=1: the hosts
// report to ANOTHER control-plane process (scripts/cp-burst-peer.ts, its own pool), and this one hears the
// completions over LISTEN/NOTIFY (dbWake.ts) as a node of a region does when a host reports to the other node.
// CPB_HOST_DELETES=1 (with CPB_AFTER=delete): the fake hosts also claim each sandbox.delete and report it deleted
// CPB_HOST_DELETE_MS later ('lo-hi', default 20-60), as a host agent does; the summary says how long those reports took
// to answer, and the reports keep running until every delete of the burst was reported. CPB_ACTIVITY=1: this process's
// sessions at the database (pg_stat_activity every CPB_ACTIVITY_MS, default 10) during the burst, busy ones by what
// their statement is and how many of those wait for a lock (the split that showed NYC's request pool on prod).

import { join } from 'node:path';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const API_DIR = join(import.meta.dir, '..');
const N = Math.max(1, Number(process.env.CPB_N ?? 100));
const ARMS = (process.env.CPB_ARMS ?? 'off,on,off,on').split(',').map((s) => s.trim()).filter(Boolean);
const IDLE_S = Math.max(0, Number(process.env.CPB_IDLE_S ?? 35));
// CPB_IDLE_LIST ('35,35,1800'): the pause before each arm in turn (CPB_IDLE_S for the rest).
const IDLE_LIST = (process.env.CPB_IDLE_LIST ?? '').split(',').filter(Boolean).map((x) => Math.max(0, Number(x)));
const ARM_CONFIG: Record<string, Record<string, unknown>> = JSON.parse(process.env.CPB_ARM_CONFIG ?? '{}');
const LINES = process.env.CPB_LINES ?? '';
const log = (...a: unknown[]) => console.error('[cpb]', ...a);
const emit = (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);

const url = process.env.DATABASE_URL ?? '';
const direct = process.env.CPB_DIRECT_URL ?? url;
for (const u of [url, direct]) {
  let host = '';
  try { host = new URL(u).hostname.replace(/^\[|\]$/g, ''); } catch { /* empty */ }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    log(`refusing to run: DATABASE_URL and CPB_DIRECT_URL must point at a loopback Postgres (got '${host || '?'}')`);
    process.exit(2);
  }
}
// The us-east control plane's request pool (node.env, read 2026-12-15): 16, floor 4.
process.env.PT_DB_POOL_MAX ??= '16';
process.env.PT_DB_POOL_MIN ??= '4';
process.env.PT_REGION ??= 'eu-west';
process.env.PT_DB_POOL_MONITOR ??= '0';
process.env.PT_S3_BUCKET ??= 'cpb';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:1';
process.env.PT_S3_ACCESS_KEY ??= 'cpb';
process.env.PT_S3_SECRET_KEY ??= 'cpb';
process.env.PT_SECRETS_ACTIVE_KID ??= 'CPB';
process.env.PT_SECRETS_KEY_CPB ??= '41'.repeat(32);
// A throwaway admin token for this process only: the auth module refuses to load without one.
process.env.ADMIN_TOKEN ??= crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
const HOST_DC = process.env.CPB_HOST_DC ?? 'fr-par';

// [create-timing] lines are the measurement; everything else the API prints goes to stderr.
const lines: string[] = [];
const sink = (...a: unknown[]) => {
  const s = a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ');
  if (s.includes('[create-timing]')) lines.push(`${new Date().toISOString().slice(11, 23)} ${s}`);
  else if (process.env.CPB_VERBOSE === '1') console.error(s);
};
console.log = sink;
console.info = sink;

const { Hono } = await import('hono');
const postgres = (await import('postgres')).default;

// CPB_TRACE=1: where each create gate's time went, per statement, in the driver (postgres.js Query):
//   pool wait  from the statement reaching the pool to being written on a connection (no idle
//              connection, a connection opening, a transaction waiting for one of its own);
//   behind     from being written to the answer of the statement ahead of it on that connection
//              (pipelined head-of-line);
//   own        the rest: its own round trip and server time.
// A gate is a lone statement, or a transaction from its BEGIN to its last statement.
type TraceQ = { text: string; kind: string; handle: number; written: number; done: number; conn: number; pid: number; df?: boolean; prep?: boolean };
// Which request a statement came from (CPB_TRACE): the create route ('create'), a host's report ('complete') or a delete
// ('delete'), set around each call below; the create's gates keep their own kinds (admit, reserve, rank, spawn).
const { AsyncLocalStorage: ALS } = await import('node:async_hooks');
const caller = new ALS<string>();
const TRACE = process.env.CPB_TRACE === '1';
const traced: TraceQ[] = [];
/** Each database backend (pid) and when this process first wrote a statement to it: a connection opened then. */
const pidFirstUsed = new Map<number, number>();
if (TRACE) {
  const { dirname: dn } = await import('node:path');
  const { Query } = await import(join(dn(Bun.resolveSync('postgres', API_DIR)), 'query.js'));
  const conns = new WeakMap<object, number>();
  let nextConn = 0;
  const STATE = Symbol('cpbState'), REC = Symbol('cpbRec');
  const handle = Query.prototype.handle;
  Query.prototype.handle = function (this: any) {
    if (!this.executed && !this[REC]) {
      const s = Array.isArray(this.strings) ? this.strings.join('$') : String(this.strings ?? '');
      // A report's and a delete's statements are theirs whatever they write (a delete inserts its host command too).
      const by = caller.getStore();
      const kind = /^\s*with g as \(\s*delete from "host_capacity_givebacks"/i.test(s) ? 'fold'
        : by === 'complete' ? 'complete' : by === 'delete' ? 'delete' : by === 'delreport' ? 'delreport'
        : s.includes('sandbox_spawn_admit') ? 'admit' : s.includes('pt.reserve_pick') ? 'reserve'
        : s.includes('AS k_no_gpu') ? 'rank' : /insert into "?(sandboxes|host_commands)"?\b/i.test(s) ? 'spawn' : 'other';
      const r: TraceQ = { text: s.replace(/\s+/g, ' ').trim().slice(0, 120), kind, handle: performance.now(), written: NaN, done: NaN, conn: -1, pid: 0 };
      this[REC] = r;
      traced.push(r);
      const resolve = this.resolve, reject = this.reject;
      this.resolve = (x: unknown) => { r.done = performance.now(); return resolve(x); };
      this.reject = (x: unknown) => { r.done = performance.now(); return reject(x); };
    }
    return handle.call(this);
  };
  Object.defineProperty(Query.prototype, 'state', {
    configurable: true,
    get() { return this[STATE]; },
    set(v) {
      this[STATE] = v;
      const r: TraceQ | undefined = this[REC];
      if (v && r && Number.isNaN(r.written)) {
        r.written = performance.now();
        // The connection's backend (pid and key): one object per connection.
        if (typeof v === 'object' && !conns.has(v)) conns.set(v, nextConn++);
        r.conn = typeof v === 'object' ? conns.get(v)! : -1;
        r.pid = Number((v as any)?.pid) || 0;
        if (r.pid && !pidFirstUsed.has(r.pid)) pidFirstUsed.set(r.pid, r.written);
        // After the connection built it (synchronously after this setter): described first (a round trip of its
        // own), and already prepared on this connection.
        queueMicrotask(() => { r.df = !!this.describeFirst; r.prep = !!this.prepared; });
      }
    },
  });
}

/** The burst's gates, from the traced statements (CPB_TRACE): per kind, p50/p90 of pool wait, behind, own, total. */
function gateReport(from: number, to: number): string[] {
  const qs = traced.filter((q) => q.handle >= from && q.handle <= to && !Number.isNaN(q.written) && !Number.isNaN(q.done));
  const byConn = new Map<number, TraceQ[]>();
  for (const q of qs) { const l = byConn.get(q.conn) ?? []; l.push(q); byConn.set(q.conn, l); }
  type Gate = { kind: string; wait: number; behind: number; own: number; total: number; n: number };
  const gates: Gate[] = [];
  const kindOf = (stmts: TraceQ[]): string => {
    const k = ['admit', 'reserve', 'rank', 'spawn', 'complete', 'delreport', 'fold', 'delete', 'other'].find((x) => stmts.some((s) => s.kind === x))!;
    return stmts.length > 1 ? `${k}-tx` : k;
  };
  for (const list of byConn.values()) {
    list.sort((a, b) => a.written - b.written);
    let i = 0;
    while (i < list.length) {
      const first = list[i]!;
      let j = i + 1;
      if (/^begin\b/i.test(first.text)) {
        while (j < list.length && !/^(commit|rollback)\b/i.test(list[j - 1]!.text) && !/^begin\b/i.test(list[j]!.text)) j++;
      }
      const stmts = list.slice(i, j);
      const prevDone = Math.max(-Infinity, ...list.slice(0, i).map((p) => p.done));
      const start = Math.max(first.written, prevDone);
      const last = Math.max(...stmts.map((s) => s.done));
      gates.push({ kind: kindOf(stmts), wait: first.written - first.handle, behind: Math.max(0, prevDone - first.written), own: last - start, total: last - first.handle, n: stmts.length });
      i = j;
    }
  }
  const out: string[] = [];
  const kinds = [...new Set(gates.map((g) => g.kind))].sort();
  const f = (xs: number[]) => `${Math.round(q(xs, 0.5))}/${Math.round(q(xs, 0.9))}`;
  for (const k of kinds) {
    const g = gates.filter((x) => x.kind === k);
    out.push(`     ${k.padEnd(10)} n=${String(g.length).padStart(4)} stmts/gate p50 ${q(g.map((x) => x.n), 0.5)}`
      + ` | pool wait ${f(g.map((x) => x.wait))} behind ${f(g.map((x) => x.behind))} own ${f(g.map((x) => x.own))} total ${f(g.map((x) => x.total))} (p50/p90 ms)`);
  }
  const opened = [...pidFirstUsed.values()].filter((t) => t >= from && t <= to).length;
  out.push(`     statements ${qs.length} on ${byConn.size} connections, ${opened} of them opened during the burst; described first ${qs.filter((x) => x.df).length}, already prepared on their connection ${qs.filter((x) => x.prep).length}`);
  return out;
}
// The serving process starts its floor (server.ts startPoolFloor); this harness stands in for it.
(await import('../src/db/client')).startPoolFloor();
const { loadConfig } = await import('../src/config');
const { authenticateRequest } = await import('../src/auth');
const { auditSafetyNet } = await import('../src/audit');
const { sandboxesRoute } = await import('../src/api/sandboxes');
const { sha256Hex } = await import('../src/crypto');
const { makeOrg, makeCreditAccount } = await import('../src/test/factories');
// Batch counters of flags.create_gate_batch, when the tree has them (optional so this measures older trees too).
const gateMods = [await import('../src/spawnInflightGate'), await import('../src/scheduler')] as any[];
const batchCounts = (): string => {
  const a = gateMods[0].admitBatchCounters?.(), r = gateMods[1].reservationBatchCounters?.();
  const sw = gateMods[1].reservationSetwiseCounters?.();
  return a && r ? `${a.batches}/${a.items}/${a.largest} ${r.batches}/${r.items}/${r.largest}${sw ? ` setwise ${sw.batches}/${sw.items}` : ''}` : '';
};

// server.ts's /v1 chain as far as a create from a '*' key needs it (see cp-roundtrips.ts).
const api = new Hono();
// Every request inside requestScope, as server.ts serves them (db/backgroundStatements.ts scopeServe).
const { requestScope } = await import('../src/db/backgroundStatements');
api.use('*', (_c: any, next: any) => requestScope.run(true, () => next()));
api.use('*', async (c: any, next: any) => { c.set('reqStart', performance.now()); await next(); });
api.use('/v1/*', async (c: any, next: any) => {
  const auth = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth);
  await next();
});
api.use('/v1/*', auditSafetyNet);
api.route('/v1/sandboxes', sandboxesRoute);
api.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e) }, 500));
const COMPLETE = process.env.CPB_COMPLETE === '1';
const FOREIGN = process.env.CPB_FOREIGN_REPORT === '1';
const AFTER = process.env.CPB_AFTER ?? '';
const [RUN_LO, RUN_HI] = (process.env.CPB_HOST_RUN_MS ?? '150-350').split('-').map(Number) as [number, number];
const HOST_DELETES = process.env.CPB_HOST_DELETES === '1';
const [DEL_LO, DEL_HI] = (process.env.CPB_HOST_DELETE_MS ?? '20-60').split('-').map(Number) as [number, number];
const ACTIVITY = process.env.CPB_ACTIVITY === '1';
const ACTIVITY_MS = Math.max(2, Number(process.env.CPB_ACTIVITY_MS ?? 10));
const { hostsRoute } = await import('../src/api/hosts');
const { forgetBoot } = await import('../src/bootOrgHint');
const PEER = process.env.CPB_PEER === '1';
let peerUrl = '';
const heardAt = new Map<string, number>();
if (PEER) {
  const { cfgBool: cb, K: KK, completeCrossProcessEnabled } = await import('../src/config');
  const { installBootHintDbWake, installSandboxEventsDbWake, startDbWake } = await import('../src/dbWake');
  installSandboxEventsDbWake(() => cb(KK.SANDBOX_EVENTS_DB_WAKE));
  installBootHintDbWake((org) => cb(KK.SANDBOX_EVENTS_DB_WAKE) && completeCrossProcessEnabled(org));
  // When each sandbox's event was heard here (the split of report -> answer).
  (await import('../src/dbWake')).onDbWake('pt_sbx_event', (keys) => {
    if (Array.isArray(keys)) for (const k of keys) if (typeof k === 'string' && k.startsWith('sbx:') && !heardAt.has(k.slice(4))) heardAt.set(k.slice(4), Date.now());
  });
  startDbWake();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'cp-burst-peer.ts')], {
    env: { ...process.env, CPB_PEER_PORT: '0' }, stdout: 'pipe', stderr: 'inherit',
  });
  const reader = child.stdout.getReader();
  let buf = '';
  while (!buf.includes('READY')) {
    const { value, done } = await reader.read();
    if (done) { log('the peer process exited before it was ready'); process.exit(1); }
    buf += new TextDecoder().decode(value);
  }
  peerUrl = `http://127.0.0.1:${buf.match(/READY (\d+)/)![1]}`;
  process.on('exit', () => { try { child.kill(); } catch { /* gone */ } });
  log(`peer control plane at ${peerUrl}`);
}
const hostApp = new Hono<any>();
hostApp.use('*', (_c: any, next: any) => requestScope.run(true, () => next()));
hostApp.use('*', async (c: any, next: any) => {
  const hostId = c.req.path.split('/')[3];
  c.set('auth', { orgId: 'org_admin', apiKeyId: `key_cpb_host`, role: 'host', hostId, scopes: ['host:*'] });
  await next();
});
hostApp.route('/internal/hosts', hostsRoute);
hostApp.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e) }, 500));

// Fixtures go to the database directly, never through the delay.
const pg = postgres(direct, { max: 4, onnotice: () => {} });
const RUN = `${process.pid.toString(36)}${Date.now().toString(36)}`;

const setConfig = async (cfg: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(cfg)) {
    if (value === null) await pg`DELETE FROM app_config WHERE key = ${key}`;
    else await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'cp-burst')
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
  }
  await loadConfig();
  if (peerUrl) await fetch(`${peerUrl}/reload`, { method: 'POST' });
};

// The us-east control plane's create-path config (GET /internal/admin/config.json, 2026-12-15).
const US_EAST: Record<string, unknown> = {
  'create.collapse_spawn_tx': true,
  'placement.reserve_before_spawn_tx': true,
  'placement.prefer_polling_hosts': true,
  'placement.compact_reservation_sql': true,
  'limits.spawn_skip_lock_unlimited_orgs': true,
  'flags.spawn_fewer_round_trips': true,
  'flags.sched_burst_spread_adaptive': true,
  'flags.spawn_burst_queue': true,
  'hosts.complete_pipelined': true,
  'limits.db_warm_on_open': 64,
  'overcommit.ram_alloc_ratio': 1.3,
  ...(process.env.CPB_APP_CONFIG ? JSON.parse(process.env.CPB_APP_CONFIG) : {}),
};

const others = await pg`SELECT id FROM hosts WHERE state IN ('ready', 'draining') AND id NOT LIKE 'host_cpb_%' LIMIT 1` as any[];
if (others.length) { log('refusing to run: this database has live hosts; use a freshly migrated one'); process.exit(2); }
await pg`UPDATE hosts SET state = 'offline', last_heartbeat = to_timestamp(0) WHERE id LIKE 'host_cpb_%'`;
// Two hosts, as us-east has.
const HOSTS = [`host_cpb_${RUN}_a`, `host_cpb_${RUN}_b`];
for (const [i, h] of HOSTS.entries()) {
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v)
           VALUES (${h}, ${HOST_DC}, 'tz', ${`198.51.100.${41 + i}`}, 'ready', 0, 0, 0, now(), now(), 0)`;
}
const PRESENCE = Math.max(0, Number(process.env.CPB_PRESENCE ?? 0));
// Where a heartbeat would put the presence under the arm's config: hosts.template_presence when
// flags.host_template_presence_column is on (a tree that has the column), else metadata.
const HAS_PRESENCE_COLUMN = ((await pg`SELECT 1 FROM information_schema.columns WHERE table_name = 'hosts' AND column_name = 'template_presence'`) as any[]).length > 0;
const presenceInColumn = async () => HAS_PRESENCE_COLUMN && PRESENCE > 0
  && ((await pg`SELECT value FROM app_config WHERE key = 'flags.host_template_presence_column'`) as any[])[0]?.value === true;
const presenceDoc = () => ({
  templates: Array.from({ length: PRESENCE }, (_, g) => ({ name: `org_${crypto.randomUUID().replace(/-/g, '')}__t${g}`, hasRootfs: true, bytes: 1_000_000 + g })),
});
const resetHosts = async () => {
  const p = PRESENCE > 0 ? presenceDoc() : null;
  const col = await presenceInColumn();
  await pg`
  UPDATE hosts SET state = 'ready', cpu_total = 256, ram_total_mb = 1048576, disk_total_gb = 20000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`cpb-${RUN}`}, region = ${HOST_DC}, secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'dataRoot', '/var/platinum/data')
      || ${pg.json((p && !col ? { templatePresence: p } : {}) as any)}::jsonb,
    vol_v = 3, internal_ip = '127.0.0.1'
  WHERE id IN ${pg(HOSTS)}`;
  if (HAS_PRESENCE_COLUMN) await pg`UPDATE hosts SET template_presence = ${p && col ? pg.json(p as any) : null}::jsonb WHERE id IN ${pg(HOSTS)}`;
};
await resetHosts();
if (PRESENCE > 0) {
  const [m] = await pg`SELECT min(octet_length(metadata::text))::int AS raw, min(pg_column_size(metadata))::int AS stored FROM hosts WHERE id IN ${pg(HOSTS)}` as any[];
  log(`host metadata: ${PRESENCE} template presence entries, ${m.raw} B raw, ${m.stored} B stored`);
}
const TPL = `tpl_cpb_${RUN}`;
await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, region, manifest_s3_key, created_at)
         VALUES (${TPL}, ${`cpb-template-${RUN}`}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 1024, 2, 'ready', ${HOST_DC}, ${`templates/${TPL}/manifest.json`}, now())`;

const orgId = await makeOrg(pg as any);
await makeCreditAccount(pg as any, orgId, 1_000_000_000);
const userId = `usr_cpb_${RUN}`;
await pg`INSERT INTO bauth_user (id, email, email_verified, name) VALUES (${userId}, ${`${userId}@cpb.invalid`}, true, 'cpb')`;
await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${userId}`}, ${orgId}, ${userId}, 'owner')`;
const pub = `cpb${RUN}`.toLowerCase();
const token = `pt_live_${pub}_${'s'.repeat(32)}`;
await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
         VALUES (${`key_cpb_${RUN}`}, ${orgId}, ${userId}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'cpb')`;
// The benchmark org's limits on us-east (its override, 2026-12-15): room for a 100-create burst.
const OVERRIDE = {
  inflight: 150, sandboxes: 300, maxTotalCpu: 900, maxTotalRamMb: 1740800, maxTotalDiskGb: 4000,
  spawnBurst: 300, spawnRatePerS: 100, spawnIpBurst: 200, spawnIpRatePerS: 50, mutBurst: 1000, mutRatePerS: 200,
  spawnBurstQueue: true, spawnFewerRoundTrips: true,
};
await setConfig({ ...US_EAST, 'limits.org_overrides': { [orgId]: OVERRIDE } });
// Warm-on-open as the server applies it on every config refresh (server.ts): a pool only warms once a cap is applied.
if (process.env.CPB_WARM_ON_OPEN !== '0') {
  const { applyWarmCap } = await import('../src/db/warmOnOpen');
  applyWarmCap(Number(US_EAST['limits.db_warm_on_open'] ?? 0));
}
log(`fixtures: org ${orgId}, hosts ${HOSTS.join(' ')}, template ${TPL}`);

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const create = (wait = false) => api.request(`/v1/sandboxes${wait ? '?wait_for_state=running&wait_timeout_ms=30000' : ''}`, {
  method: 'POST', headers, body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 1024, disk_gb: 2 }),
});

/** The fake hosts (CPB_COMPLETE): claim every pending boot of the burst and report each running after its host run
 *  (and, with CPB_HOST_DELETES, every delete, reported deleted). */
const reported: Promise<unknown>[] = [];
const delReportMs: number[] = [];
let hostsOn = false;
async function fakeHosts(): Promise<void> {
  const seen = new Set<string>();
  const ops = HOST_DELETES ? ['sandbox.create', 'sandbox.restore_clone', 'sandbox.delete'] : ['sandbox.create', 'sandbox.restore_clone'];
  while (hostsOn) {
    const cmds = await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now(), attempts = attempts + 1
                           WHERE host_id IN ${pg(HOSTS)} AND status = 'pending' AND op IN ${pg(ops)}
                           RETURNING id, host_id, sandbox_id, op` as any[];
    for (const c of cmds) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (c.op === 'sandbox.delete') {
        const run = DEL_LO + Math.random() * Math.max(0, DEL_HI - DEL_LO);
        reported.push(Bun.sleep(run).then(() => caller.run('delreport', async () => {
          const t = performance.now();
          const r = await hostApp.request(`/internal/hosts/${c.host_id}/commands/complete`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ commandId: c.id, status: 'done', result: {}, sandboxStateUpdate: { sandboxId: c.sandbox_id, state: 'deleted' } }),
          });
          delReportMs.push(performance.now() - t);
          if (r.status !== 200) log(`fake host: report of ${c.op} ${c.id} answered ${r.status}: ${await r.text()}`);
        })));
        continue;
      }
      const run = RUN_LO + Math.random() * Math.max(0, RUN_HI - RUN_LO);
      reported.push(Bun.sleep(run).then(() => caller.run('complete', async () => {
        if (FOREIGN) forgetBoot(c.sandbox_id);
        const r = await (PEER ? (path: string, init: RequestInit) => fetch(`${peerUrl}${path}`, init) : hostApp.request.bind(hostApp))(`/internal/hosts/${c.host_id}/commands/complete`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ commandId: c.id, status: 'done', result: { ok: true },
            sandboxStateUpdate: { sandboxId: c.sandbox_id, state: 'running', internalIp: '10.77.250.1' } }),
        });
        if (r.status !== 200) log(`fake host: report of ${c.op} ${c.id} answered ${r.status}: ${await r.text()}`);
      })));
    }
    await Bun.sleep(2);
  }
}

/** Every sandbox of the org gone, the hosts empty again: the next burst starts where this one did. */
async function clear() {
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${orgId} AND deleted_at IS NULL`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(HOSTS)}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_capacity_givebacks WHERE host_id IN ${pg(HOSTS)}`.catch(() => {});   // a tree without the table
  await resetHosts();
}

const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]! : NaN;
};
const parse = (l: string) => {
  const d: Record<string, number> = {};
  for (const m of l.matchAll(/\b([a-z_]+~?)=(\d+)(?:x\d+)?/g)) d[m[1]!] = Number(m[2]);
  return d;
};

/** CPB_ACTIVITY: this process's database sessions, sampled until stop(): per sample, the busy ones (active or idle in a
 *  transaction) by what their statement is, and whether each waits for a lock. */
const ACT_CLASSES: Array<[string, RegExp]> = [
  ['give-back UPDATE (delete report)', /update "hosts"\s+set cpu_allocated = greatest\(cpu_allocated - /i],
  ['give-back row (delete report)', /insert into "host_capacity_givebacks"/i],
  ['fold', /delete from "host_capacity_givebacks"/i],
  ['reservation', /pt\.reserve_pick|host_recent_reservations|cpu_allocated\s*=\s*cpu_allocated\s*\+/i],
  ['admission', /sandbox_spawn_admit/i],
  ['completion', /pt\.complete_|update "host_commands" set "status"/i],
  ['delete route', /pt\.delete_|sandbox_secret_bindings|billing_settlement|sandbox_billing_watermark|accumulat/i],
  ['spawn', /insert into "(sandboxes|host_commands)"/i],
  ['COMMIT', /^\s*commit/i],
];
function activitySampler() {
  const mine = String(process.pid);
  const samples: Array<{ busy: number; open: number; rows: Array<{ cls: string; lock: boolean; app: string; q: string }> }> = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t = performance.now();
      const rows = await pg`SELECT application_name AS app, state, wait_event_type AS wt, left(regexp_replace(query, '\\s+', ' ', 'g'), 200) AS q
                              FROM pg_stat_activity WHERE application_name LIKE 'platinum-cp-%' AND backend_type = 'client backend'` as any[];
      const own = rows.filter((r) => String(r.app).includes(mine));
      const busy = own.filter((r) => r.state === 'active' || r.state === 'idle in transaction');
      samples.push({ busy: busy.length, open: own.length, rows: busy.map((r) => ({
        cls: ACT_CLASSES.find(([, re]) => re.test(r.q ?? ''))?.[0] ?? 'other', lock: r.wt === 'Lock', app: String(r.app), q: String(r.q ?? '').slice(0, 70) })) });
      const wait = ACTIVITY_MS - (performance.now() - t);
      if (wait > 0) await Bun.sleep(wait);
    }
  })();
  return async (): Promise<string[]> => {
    on = false; await loop;
    const all = samples.flatMap((s) => s.rows);
    if (!all.length) return ['     activity: no busy session sampled'];
    const by = new Map<string, { n: number; lock: number }>();
    for (const r of all) { const e = by.get(r.cls) ?? { n: 0, lock: 0 }; e.n++; if (r.lock) e.lock++; by.set(r.cls, e); }
    const locks = all.filter((r) => r.lock).length;
    const pct = (x: number, of: number) => `${(100 * x / Math.max(1, of)).toFixed(0)}%`;
    const out = [`     activity: ${samples.length} samples every ${ACTIVITY_MS} ms, busy sessions p50/max ${q(samples.map((s) => s.busy), 0.5)}/${Math.max(...samples.map((s) => s.busy))}`
      + ` of ${Math.max(...samples.map((s) => s.open))} open; waiting for a lock: ${pct(locks, all.length)} of busy session-samples`
      + ` (${[...by].filter(([, e]) => e.lock).sort((a, b) => b[1].lock - a[1].lock).map(([k, e]) => `${k} ${pct(e.lock, all.length)}`).join(', ') || 'none'})`];
    out.push('     activity by statement (share of busy session-samples, and of those waiting for a lock): '
      + [...by].sort((a, b) => b[1].n - a[1].n).map(([k, e]) => `${k} ${pct(e.n, all.length)}${e.lock ? ` (lock ${pct(e.lock, e.n)})` : ''}`).join(', '));
    const heads = new Map<string, number>();
    for (const r of all) if (r.cls === 'other') heads.set(r.q, (heads.get(r.q) ?? 0) + 1);
    const top = [...heads].sort((a, b) => b[1] - a[1]).slice(0, 4);
    if (top.length) out.push('     activity, most sampled unclassified statements: ' + top.map(([h, n]) => `${pct(n, all.length)} ${JSON.stringify(h)}`).join(' | '));
    return out;
  };
}

// Warm the caches a busy control plane has warm (key, template, config), as cp-roundtrips does.
for (let i = 0; i < 3; i++) {
  const r = await create();
  if (r.status !== 201) { log(`warm-up create answered ${r.status}: ${await r.text()}`); process.exit(1); }
}
await clear();
lines.length = 0;

const linesDir = LINES || mkdtempSync(join(tmpdir(), 'cpb-'));
const summary: string[] = [];
for (const [i, arm] of ARMS.entries()) {
  await setConfig(ARM_CONFIG[arm] ?? {});
  await resetHosts(); // the presence where this arm's heartbeats would put it
  const idle = IDLE_LIST[i] ?? IDLE_S;
  log(`arm ${i + 1}/${ARMS.length} ${arm}: idle ${idle}s`);
  await Bun.sleep(idle * 1000);
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN ${pg(HOSTS)}`;
  lines.length = 0;
  await pg`SELECT pg_stat_statements_reset()`.catch(() => {});
  // What the request pool holds as the burst starts (its backends at the server, platinum-cp-<pid>): after the idle
  // pause the driver has closed idle connections (idle_timeout) and retired old ones (max_lifetime), down to what
  // the floor's pings keep open.
  const [held] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${`platinum-cp-${process.pid}`}` as any[];
  const before = batchCounts();
  traced.length = 0;
  // With CPB_TRACE: this process's CPU (all its threads) during the burst, and how late a 1 ms timer fires
  // (event-loop lag). Off by default: the timer is ~1000 callbacks a second on the loop the creates run on.
  const cpu0 = process.cpuUsage();
  const lags: number[] = [];
  let tick = performance.now();
  const lagTimer = TRACE ? setInterval(() => { const now = performance.now(); lags.push(Math.max(0, now - tick - 1)); tick = now; }, 1) : null;
  const stopActivity = ACTIVITY ? activitySampler() : null;
  const t0 = performance.now();
  hostsOn = COMPLETE;
  reported.length = 0;
  delReportMs.length = 0;
  const hostLoop = COMPLETE ? fakeHosts() : Promise.resolve();
  const after: Promise<unknown>[] = [];
  const deleteMs: number[] = [];
  const res = await Promise.all(Array.from({ length: N }, async () => {
    const s = performance.now();
    const r = await caller.run('create', () => create(COMPLETE));
    const ms = performance.now() - s;
    const answeredAt = Date.now();
    const body = await r.json().catch(() => null) as any;
    if (AFTER === 'delete' && body?.id) {
      const d0 = performance.now();
      after.push(caller.run('delete', () => api.request(`/v1/sandboxes/${body.id}`, { method: 'DELETE', headers }).then((x) => x.text()))
        .then(() => { deleteMs.push(performance.now() - d0); }));
    }
    return { status: r.status, ms, host: body?.host_id ?? body?.hostId ?? null, code: body?.code ?? body?.error ?? null,
             id: body?.id as string | undefined, state: body?.state as string | undefined, answeredAt };
  }));
  const wall = performance.now() - t0;
  // CPB_HOST_DELETES: the hosts keep claiming until every delete of the burst has its command, then report them all.
  if (HOST_DELETES) { await Promise.allSettled(after); await Bun.sleep(20); }
  hostsOn = false;
  await hostLoop;
  await Promise.allSettled(reported);
  await Promise.allSettled(after);
  const activity = stopActivity ? await stopActivity() : [];
  // CPB_HOST_DELETES: every sandbox of the burst was deleted and reported, so each host's counters must be back to 0
  // once the folds of hosts.capacity_giveback_setwise (if any) have run.
  let settled = '';
  if (HOST_DELETES) {
    const inFlight = gateMods[1].capacityFoldsInFlight as (() => number) | undefined;
    for (let w = 0; inFlight && inFlight() > 0 && w < 500; w++) await Bun.sleep(10);
    const hs = await pg`SELECT id, cpu_allocated::int AS c, ram_allocated_mb::int AS r FROM hosts WHERE id IN ${pg(HOSTS)} ORDER BY id` as any[];
    const [pend] = await pg`SELECT count(*)::int AS n FROM host_capacity_givebacks WHERE host_id IN ${pg(HOSTS)}`.catch(() => [{ n: 0 }]) as any[];
    const folds = gateMods[1].capacityFoldStats as { folds: number; rows: number } | undefined;
    settled = ` | after the reports: hosts cpu/ram allocated ${hs.map((h) => `${h.c}/${h.r}`).join(' ')}, rows pending ${pend?.n ?? 0}`
      + (folds ? `, folds/rows (cumulative) ${folds.folds}/${folds.rows}` : '');
  }
  // CPB_COMPLETE: each create's wait after its host's report (finished_at, this process's clock) until it was answered.
  let afterReport = '';
  if (COMPLETE) {
    const ids = res.map((r) => r.id).filter(Boolean) as string[];
    const fin = new Map<string, number>();
    for (const r of await pg`SELECT sandbox_id, extract(epoch from finished_at) * 1000 AS f FROM host_commands
                             WHERE sandbox_id IN ${pg(ids)} AND op IN ('sandbox.create', 'sandbox.restore_clone')` as any[]) fin.set(r.sandbox_id, Number(r.f));
    const w = res.filter((r) => r.id && fin.has(r.id)).map((r) => r.answeredAt - fin.get(r.id!)!);
    const running = res.filter((r) => r.state === 'running').length;
    afterReport = ` | running ${running}/${N} | report -> answer p50/p95/max ${Math.round(q(w, 0.5))}/${Math.round(q(w, 0.95))}/${Math.round(Math.max(...w))} ms (n=${w.length})`
      + (deleteMs.length ? ` | delete p50/p95 ${Math.round(q(deleteMs, 0.5))}/${Math.round(q(deleteMs, 0.95))} ms` : '')
      + (delReportMs.length ? ` | delete reports ${delReportMs.length}, report p50/p95 ${Math.round(q(delReportMs, 0.5))}/${Math.round(q(delReportMs, 0.95))} ms` : '')
      + settled;
    if (peerUrl) {
      const hw = res.filter((r) => r.id && fin.has(r.id) && heardAt.has(r.id!));
      const a = hw.map((r) => heardAt.get(r.id!)! - fin.get(r.id!)!), b = hw.map((r) => r.answeredAt - heardAt.get(r.id!)!);
      afterReport += ` | report -> heard here p50/p95 ${Math.round(q(a, 0.5))}/${Math.round(q(a, 0.95))}, heard -> answer ${Math.round(q(b, 0.5))}/${Math.round(q(b, 0.95))} (n=${hw.length})`;
      heardAt.clear();
      const peer = await (await fetch(`${peerUrl}/db-wake`)).json() as any;
      const { dbWakeSnapshot } = await import('../src/dbWake');
      const me = dbWakeSnapshot();
      afterReport += ` | hints sent ${me.bootHints.sent} noted by the peer ${peer.bootHints.noted} | peer: events in commit ${peer.bootHints.eventsInCommit}, keys flushed ${peer.sandboxEvents.keysSent} | keys heard here ${me.sandboxEvents.keysHeard} (cumulative)`;
    }
  }
  if (lagTimer) clearInterval(lagTimer);
  const cpuUsed = process.cpuUsage(cpu0);
  const cpuMs = (cpuUsed.user + cpuUsed.system) / 1000;
  const t1 = performance.now();
  await Bun.sleep(500);
  const ok = res.filter((r) => r.status === 201);
  const codes = [...new Set(res.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.code}`))];
  const rows = lines.filter((l) => !l.includes(' pool ')).map(parse);
  writeFileSync(join(linesDir, `${i + 1}-${arm}.txt`), lines.join('\n') + '\n');
  const ph = (k: string) => { const v = rows.map((r) => r[k] ?? 0); return `${q(v, 0.5)}/${q(v, 0.95)}`; };
  const hosts = new Map<string, number>();
  for (const r of await pg`SELECT host_id, count(*)::int AS n FROM sandboxes WHERE org_id = ${orgId} AND deleted_at IS NULL GROUP BY 1` as any[]) hosts.set(String(r.host_id).slice(-1), r.n);
  const ms = ok.map((r) => r.ms);
  const line = `${String(i + 1).padStart(2)} ${arm.padEnd(4)} n=${N} ok=${ok.length}${codes.length ? ` refused=${codes.join(',')}` : ''} wall=${Math.round(wall)}`
    + ` | answer p50/p95/p99 ${Math.round(q(ms, 0.5))}/${Math.round(q(ms, 0.95))}/${Math.round(q(ms, 0.99))}`
    + ` | cp total ${ph('total')} reserve ${ph('reserve')} admit~ ${ph('admit~')} resv~ ${ph('resv~')} slot_wait ${ph('slot_wait')} slot_begin ${ph('slot_begin')}`
    + ` w_pending ${ph('w_pending')} enq_insert ${ph('enq_insert')} commit ${ph('commit')} post ${ph('post')} | hosts ${[...hosts].map(([h, n]) => `${h}:${n}`).join(' ')}`
    + afterReport
    + ` | batches adm/resv (sent/items/largest, cumulative) ${before} -> ${batchCounts()} | request pool at start ${held?.n ?? '?'}`
    + (TRACE ? ` | process cpu ${Math.round(cpuMs)} ms (${Math.round(100 * cpuMs / wall)}% of wall), loop lag p50/p95/max ${Math.round(q(lags, 0.5))}/${Math.round(q(lags, 0.95))}/${Math.round(Math.max(0, ...lags))} ms` : '');
  summary.push(line);
  emit(line);
  appendFileSync(join(linesDir, 'summary.txt'), line + '\n');
  for (const l of activity) { emit(l); appendFileSync(join(linesDir, 'summary.txt'), l + '\n'); }
  if (TRACE) {
    for (const l of gateReport(t0, t1)) { emit(l); appendFileSync(join(linesDir, 'summary.txt'), l + '\n'); }
    // Every traced statement of the burst, ms from its start, for reading offline.
    writeFileSync(join(linesDir, `${i + 1}-${arm}.trace.jsonl`), traced.filter((r) => r.handle >= t0 && r.handle <= t1)
      .map((r) => JSON.stringify({ ...r, handle: r.handle - t0, written: r.written - t0, done: r.done - t0 })).join('\n') + '\n');
    traced.length = 0;
  }
  if (process.env.CPB_STATEMENTS === '1') {
    const st = await pg`SELECT calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 3) AS mean_ms,
                               round(max_exec_time::numeric, 1) AS max_ms, left(regexp_replace(query, '\\s+', ' ', 'g'), 110) AS q
                          FROM pg_stat_statements WHERE calls >= ${Math.max(1, Math.floor(N / 2))}
                         ORDER BY total_exec_time DESC LIMIT 14`.catch(() => []) as any[];
    for (const r of st) emit(`     ${String(r.calls).padStart(5)} calls ${String(r.total_ms).padStart(8)} ms total ${String(r.mean_ms).padStart(8)} mean ${String(r.max_ms).padStart(7)} max  ${r.q}`);
  }
  await clear();
}
log(`lines in ${linesDir}`);
await pg.end({ timeout: 1 });
process.exit(0);
