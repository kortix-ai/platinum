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

import { join } from 'node:path';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const API_DIR = join(import.meta.dir, '..');
const N = Math.max(1, Number(process.env.CPB_N ?? 100));
const ARMS = (process.env.CPB_ARMS ?? 'off,on,off,on').split(',').map((s) => s.trim()).filter(Boolean);
const IDLE_S = Math.max(0, Number(process.env.CPB_IDLE_S ?? 35));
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
await import('../src/db/client');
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
  return a && r ? `${a.batches}/${a.items}/${a.largest} ${r.batches}/${r.items}/${r.largest}` : '';
};

// server.ts's /v1 chain as far as a create from a '*' key needs it (see cp-roundtrips.ts).
const api = new Hono();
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
log(`fixtures: org ${orgId}, hosts ${HOSTS.join(' ')}, template ${TPL}`);

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const create = () => api.request('/v1/sandboxes', {
  method: 'POST', headers, body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 1024, disk_gb: 2 }),
});

/** Every sandbox of the org gone, the hosts empty again: the next burst starts where this one did. */
async function clear() {
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${orgId} AND deleted_at IS NULL`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(HOSTS)}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${orgId}`;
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
  log(`arm ${i + 1}/${ARMS.length} ${arm}: idle ${IDLE_S}s`);
  await Bun.sleep(IDLE_S * 1000);
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN ${pg(HOSTS)}`;
  lines.length = 0;
  await pg`SELECT pg_stat_statements_reset()`.catch(() => {});
  const before = batchCounts();
  const t0 = performance.now();
  const res = await Promise.all(Array.from({ length: N }, async () => {
    const s = performance.now();
    const r = await create();
    const ms = performance.now() - s;
    const body = await r.json().catch(() => null) as any;
    return { status: r.status, ms, host: body?.host_id ?? body?.hostId ?? null, code: body?.code ?? body?.error ?? null };
  }));
  const wall = performance.now() - t0;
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
    + ` | batches adm/resv (sent/items/largest, cumulative) ${before} -> ${batchCounts()}`;
  summary.push(line);
  emit(line);
  appendFileSync(join(linesDir, 'summary.txt'), line + '\n');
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
