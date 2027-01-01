#!/usr/bin/env bun
// CONTROL-PLANE CPU PER CREATE: the real server (src/server.ts, its own process,
// every middleware and background loop) takes a burst of N fresh clients at
// once, phase by phase: N GET /v1/me, then N creates that wait for running, then
// N first execs. Fake host agents claim and complete its commands over its own
// host routes (poll, ack, complete, as host-agent does) and a fake vsock proxy
// answers the execs. Reports, per phase, the server's main-thread CPU per
// request (/proc schedstat, minus the idle rate read just before the burst) and
// the answer p50/p95.
//
// The us-east control plane's main thread was 88% busy through a 100-create
// burst (2026-12-16); cp-burst.ts times the create path's database waits, this
// measures what the burst costs the one thread every request shares.
//
//   CPB_SCRIPT=scripts/cp-cpu-burst.ts apps/api/scripts/cp-burst.sh   # its own delayed Postgres 16
//   DATABASE_URL=<a freshly migrated loopback Postgres> bun scripts/cp-cpu-burst.ts
//
// Env: CPU_N (100) clients per burst, CPU_BURSTS (3), CPU_IDLE_S (10) pause before
// each burst, CPU_BOOT_MS (150) the fake host's boot, CPU_PROF_DIR (unset): run
// the server under `bun --cpu-prof` and write the profile there, with the burst
// windows (ms since the server process started) in windows.json beside it, CPU_PROF_INTERVAL_US (1000) its sampling
// interval, CPU_PRELOAD (unset): a
// script the server preloads (bun --preload), e.g. to time what it builds,
// CPU_APP_CONFIG ('{"k":v}') more app_config, CPU_ORG_OVERRIDE ('{"k":v}') more of
// the org's override, CPU_KEEP=1 keeps the server's log. stdout is the summary only.
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import postgres from 'postgres';

const API_DIR = join(import.meta.dir, '..');
const N = Math.max(1, Number(process.env.CPU_N ?? 100));
const BURSTS = Math.max(1, Number(process.env.CPU_BURSTS ?? 3));
const IDLE_S = Math.max(0, Number(process.env.CPU_IDLE_S ?? 10));
const BOOT_MS = Math.max(0, Number(process.env.CPU_BOOT_MS ?? 150));
const PROF_DIR = process.env.CPU_PROF_DIR ?? '';
const log = (...a: unknown[]) => console.error('[cpu]', ...a);
const emit = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);

const url = process.env.DATABASE_URL ?? '';
{
  let host = '';
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { /* empty */ }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) { log(`refusing: DATABASE_URL must be a loopback Postgres (got '${host || '?'}')`); process.exit(2); }
}

const work = mkdtempSync(join(tmpdir(), 'cp-cpu-'));
// A host's vsock-proxy cert, as infra/scripts/setup-vsock-rpc.sh mints it.
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
  '-keyout', join(work, 'host.key'), '-out', join(work, 'host.crt'), '-days', '2', '-subj', '/CN=cp-cpu',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });
writeFileSync(join(work, 'ca.pem'), readFileSync(join(work, 'host.crt')));

// The fake vsock proxy: every RPC answers at once (exec: a zero exit with one line of output).
const frame = (obj: unknown) => {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
};
let rpcs = 0;
const vsock = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls: { cert: readFileSync(join(work, 'host.crt')), key: readFileSync(join(work, 'host.key')) },
  async fetch(req) {
    const buf = new Uint8Array(await req.arrayBuffer());
    let op = '';
    try { op = JSON.parse(new TextDecoder().decode(buf.subarray(4)))?.op ?? ''; } catch { /* empty */ }
    rpcs++;
    const reply = op === 'exec' ? { ok: true, stdout: 'ok\n', stderr: '', exit_code: 0 } : { ok: true };
    return new Response(frame(reply), { headers: { 'content-type': 'application/octet-stream' } });
  },
});

const pg = postgres(url, { max: 4, onnotice: () => {} });
const RUN = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const HOST_DC = 'fr-par';
const others = await pg`SELECT id FROM hosts WHERE state IN ('ready', 'draining') AND id NOT LIKE 'host_cpu_%' LIMIT 1` as any[];
if (others.length) { log('refusing: this database has live hosts; use a freshly migrated one'); process.exit(2); }
await pg`UPDATE hosts SET state = 'offline', last_heartbeat = to_timestamp(0) WHERE id LIKE 'host_cpu_%'`;

const sha256Hex = async (v: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');
const { makeOrg, makeCreditAccount } = await import('../src/test/factories');
const orgId = await makeOrg(pg as any);
await makeCreditAccount(pg as any, orgId, 1_000_000_000);

const HOSTS = [`host_cpu_${RUN}_a`, `host_cpu_${RUN}_b`];
const hostTokens = new Map<string, string>();
for (const [i, h] of HOSTS.entries()) {
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v)
           VALUES (${h}, ${HOST_DC}, 'tz', ${`198.51.100.${61 + i}`}, 'ready', 0, 0, 0, now(), now(), 0)`;
  const pub = `cpuh${RUN}${i}`.toLowerCase();
  const token = `pt_live_${pub}_${'h'.repeat(32)}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id)
           VALUES (${`key_cpuh_${RUN}_${i}`}, ${orgId}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['host:*'])}, ${`host:${h}`}, ${h})`;
  hostTokens.set(h, token);
}
const resetHosts = () => pg`
  UPDATE hosts SET state = 'ready', cpu_total = 256, ram_total_mb = 1048576, disk_total_gb = 20000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`cpu-${RUN}`}, region = ${HOST_DC}, secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'dataRoot', '/var/platinum/data'),
    vol_v = 3, internal_ip = '127.0.0.1'
  WHERE id IN ${pg(HOSTS)}`;
await resetHosts();
const TPL = `tpl_cpu_${RUN}`;
await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, region, manifest_s3_key, created_at)
         VALUES (${TPL}, ${`cpu-template-${RUN}`}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 1024, 2, 'ready', ${HOST_DC}, ${`templates/${TPL}/manifest.json`}, now())`;
const userId = `usr_cpu_${RUN}`;
await pg`INSERT INTO bauth_user (id, email, email_verified, name) VALUES (${userId}, ${`${userId}@cpu.invalid`}, true, 'cpu')`;
await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${userId}`}, ${orgId}, ${userId}, 'owner')`;
const pub = `cpu${RUN}`.toLowerCase();
const token = `pt_live_${pub}_${'s'.repeat(32)}`;
await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
         VALUES (${`key_cpu_${RUN}`}, ${orgId}, ${userId}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'cpu')`;

// The us-east control plane's create-path config (cp-burst.ts, read 2026-12-15) and the benchmark
// org's flags of 2026-12-16: createGateBatch (#4593), hosts.poll_claim_max 16 (#4591). The exec path's
// flags are Prod's global ones: exec_route_prime and exec_wait_coming_up (on for every org since 2026-12-12).
const OVERRIDE = {
  inflight: 150, sandboxes: 300, maxTotalCpu: 900, maxTotalRamMb: 1740800, maxTotalDiskGb: 4000,
  spawnBurst: 300, spawnRatePerS: 100, spawnIpBurst: 200, spawnIpRatePerS: 50, mutBurst: 1000, mutRatePerS: 200,
  spawnBurstQueue: true, spawnFewerRoundTrips: true, createGateBatch: true,
  ...(process.env.CPU_ORG_OVERRIDE ? JSON.parse(process.env.CPU_ORG_OVERRIDE) : {}),
};
const CONFIG: Record<string, unknown> = {
  'create.collapse_spawn_tx': true,
  'placement.reserve_before_spawn_tx': true,
  'placement.prefer_polling_hosts': true,
  'placement.compact_reservation_sql': true,
  'limits.spawn_skip_lock_unlimited_orgs': true,
  'flags.spawn_fewer_round_trips': true,
  'flags.sched_burst_spread_adaptive': true,
  'flags.spawn_burst_queue': true,
  'flags.exec_route_prime': true,
  'flags.exec_wait_coming_up': true,
  'hosts.complete_pipelined': true,
  'hosts.poll_claim_max': 16,
  'limits.db_warm_on_open': 64,
  'overcommit.ram_alloc_ratio': 1.3,
  'limits.org_overrides': { [orgId]: OVERRIDE },
  ...(process.env.CPU_APP_CONFIG ? JSON.parse(process.env.CPU_APP_CONFIG) : {}),
};
for (const [key, value] of Object.entries(CONFIG)) {
  await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'cp-cpu')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
}
log(`fixtures: org ${orgId}, hosts ${HOSTS.join(' ')}, template ${TPL}`);

// ── the server, in its own process ────────────────────────────────────────────
const PORT = 20000 + Math.floor(Math.random() * 20000);
// Only what the burst needs, and no env file (--no-env-file below): apps/api/.env.local holds a developer's
// plaintext profile, and the server must reach nothing but this loopback database and the fakes.
const env: Record<string, string> = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', TMPDIR: process.env.TMPDIR ?? tmpdir(),
  DATABASE_URL: url,
  PORT: String(PORT),
  PT_REGION: 'eu-west', PT_DB_POOL_MAX: process.env.PT_DB_POOL_MAX ?? '16', PT_DB_POOL_MIN: process.env.PT_DB_POOL_MIN ?? '4',
  PT_DB_POOL_MONITOR: '0', PT_S3_BUCKET: 'cpu', PT_S3_ENDPOINT: 'http://127.0.0.1:1', PT_S3_ACCESS_KEY: 'cpu', PT_S3_SECRET_KEY: 'cpu',
  PT_SECRETS_ACTIVE_KID: 'CPU', PT_SECRETS_KEY_CPU: '41'.repeat(32),
  ADMIN_TOKEN: [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join(''),
  PT_VSOCK_PROXY_CA: join(work, 'ca.pem'), PT_VSOCK_PROXY_PORT: String(vsock.port), PT_VSOCK_PROXY_TOKEN: 'cp-cpu-proxy',
  NODE_ENV: 'production',
};
const args = ['--no-env-file', ...(PROF_DIR ? ['--cpu-prof', `--cpu-prof-dir=${PROF_DIR}`, ...(process.env.CPU_PROF_INTERVAL_US ? [`--cpu-prof-interval=${process.env.CPU_PROF_INTERVAL_US}`] : [])] : []),
  ...(process.env.CPU_PRELOAD ? ['--preload', process.env.CPU_PRELOAD] : []), 'src/server.ts'];
const srvLog = createWriteStream(join(work, 'server.log'));
const srvStart = performance.now();
const srv = spawn(process.execPath, args, { cwd: API_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout!.pipe(srvLog);
srv.stderr!.pipe(srvLog);
const PID = srv.pid!;
// However this process ends (a refused fixture, a failed warm-up, a throw), the server goes with it: a child
// left behind keeps running against a database cp-burst.sh has already removed.
let srvExited = false;
srv.once('exit', () => { srvExited = true; });
process.on('exit', () => { if (!srvExited) try { srv.kill('SIGKILL'); } catch { /* gone */ } });
process.on('uncaughtException', (e) => { log(`failed: ${e?.stack ?? e}`); process.exit(1); });
process.on('unhandledRejection', (e: any) => { log(`failed: ${e?.stack ?? e}`); process.exit(1); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; ; i++) {
  if (i > 600) { log('server did not answer /health in 60 s; see', join(work, 'server.log')); process.exit(1); }
  try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not yet */ }
  await Bun.sleep(100);
}
log(`server pid ${PID} on :${PORT}`);

/** Main-thread and whole-process CPU of the server, ns (schedstat). */
const cpuNs = () => {
  const main = Number(readFileSync(`/proc/${PID}/task/${PID}/schedstat`, 'utf8').split(' ')[0]);
  let all = 0;
  for (const t of readdirSync(`/proc/${PID}/task`)) {
    try { all += Number(readFileSync(`/proc/${PID}/task/${t}/schedstat`, 'utf8').split(' ')[0]); } catch { /* gone */ }
  }
  return { main, all };
};

// ── the fake host agents ──────────────────────────────────────────────────────
let stopping = false;
let completed = 0;
const hostFetch = (h: string, path: string, body: unknown) => fetch(`${BASE}/internal/hosts/${h}${path}`, {
  method: 'POST', headers: { authorization: `Bearer ${hostTokens.get(h)}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
let ipSeq = 0;
async function runCommand(h: string, cmd: any) {
  await Bun.sleep(cmd.op === 'sandbox.create' ? BOOT_MS : 5);
  const sandboxId = cmd.sandbox_id ?? cmd.sandboxId ?? cmd.payload?.sandboxId ?? cmd.payload?.id;
  const n = ++ipSeq;
  const body: any = { commandId: cmd.id, status: 'done', result: { ok: true } };
  if (sandboxId && (cmd.op === 'sandbox.create' || cmd.op === 'sandbox.start')) {
    body.sandboxStateUpdate = { sandboxId, state: 'running', internalIp: cmd.payload?.internalIp ?? cmd.payload?.ip ?? `10.88.${(n >> 8) & 255}.${n & 255}` };
  }
  const r = await hostFetch(h, '/commands/complete', body);
  if (r.status !== 200) log(`fake host: completing ${cmd.op} answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  else completed++;
}
async function hostLoop(h: string) {
  while (!stopping) {
    try {
      const r = await hostFetch(h, '/commands/poll?max=4&wait_ms=2000', null);
      const text = await r.text();
      if (r.status !== 200) { log(`fake host: poll ${r.status}: ${text.slice(0, 200)}`); await Bun.sleep(500); continue; }
      const cmds = JSON.parse(text) as any[];
      if (!cmds.length) continue;
      void hostFetch(h, '/commands/ack', { ids: cmds.map((c) => c.id) }).catch(() => {});
      for (const c of cmds) void runCommand(h, c).catch((e) => log(`fake host: ${c.op}: ${e?.message ?? e}`));
    } catch (e: any) { if (!stopping) { log(`fake host: poll failed: ${e?.message ?? e}`); await Bun.sleep(500); } }
  }
}
const loops = HOSTS.map((h) => hostLoop(h));
const beat = setInterval(() => { void pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN ${pg(HOSTS)}`.catch(() => {}); }, 2000);

// ── one client: what a fresh SDK client does for its first sandbox ────────────
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
type Phase = 'me' | 'create' | 'exec';
const PHASES: Phase[] = ['me', 'create', 'exec'];
async function call(phase: Phase, sbx?: string): Promise<{ ms: number; status: number; id?: string; err?: string }> {
  const s = performance.now();
  let r: Response;
  if (phase === 'me') r = await fetch(`${BASE}/v1/me`, { headers });
  else if (phase === 'create') {
    r = await fetch(`${BASE}/v1/sandboxes?wait_for_state=running&wait_timeout_ms=30000`, {
      method: 'POST', headers, body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 1024, disk_gb: 2 }),
    });
  } else {
    r = await fetch(`${BASE}/v1/sandboxes/${sbx}/exec`, { method: 'POST', headers, body: JSON.stringify({ cmd: ['echo', 'ok'] }) });
  }
  const text = await r.text();
  const ms = performance.now() - s;
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* empty */ }
  const ok = phase === 'create' ? r.status === 201 && body?.state === 'running' : r.status === 200;
  return { ms, status: r.status, id: body?.id, err: ok ? undefined : `${r.status} ${body?.code ?? body?.error ?? text.slice(0, 80)}` };
}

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

// Warm: what a busy control plane already has warm (key, template, config, statements).
for (let i = 0; i < 3; i++) {
  const c = await call('create');
  if (c.err) { log(`warm-up create: ${c.err}`); process.exit(1); }
  const e = await call('exec', c.id);
  if (e.err) { log(`warm-up exec: ${e.err}`); process.exit(1); }
}
await clear();

const windows: Array<{ burst: number; phase: Phase; fromMs: number; toMs: number }> = [];
const results: Array<Record<Phase, { cpuMain: number; cpuAll: number; p50: number; p95: number; bad: number }>> = [];
for (let b = 1; b <= BURSTS; b++) {
  log(`burst ${b}/${BURSTS}: idle ${IDLE_S}s`);
  await Bun.sleep(Math.max(0, IDLE_S * 1000 - 3000));
  // The idle rate, read over the last 3 s of the pause and taken off each phase.
  const i0 = cpuNs(), it0 = performance.now();
  await Bun.sleep(3000);
  const i1 = cpuNs(), it1 = performance.now();
  const idleMain = (i1.main - i0.main) / (it1 - it0), idleAll = (i1.all - i0.all) / (it1 - it0);
  const out = {} as Record<Phase, { cpuMain: number; cpuAll: number; p50: number; p95: number; bad: number }>;
  let ids: string[] = [];
  for (const phase of PHASES) {
    const c0 = cpuNs(), t0 = performance.now();
    const res = await Promise.all(Array.from({ length: N }, (_, i) => call(phase, ids[i])));
    // The host's last completions and the server's after-response work belong to the phase.
    await Bun.sleep(300);
    const c1 = cpuNs(), t1 = performance.now();
    windows.push({ burst: b, phase, fromMs: t0 - srvStart, toMs: t1 - srvStart });
    if (phase === 'create') ids = res.map((r) => r.id ?? '');
    const bad = res.filter((r) => r.err);
    if (bad.length) log(`${phase}: ${bad.length} failed, e.g. ${[...new Set(bad.map((r) => r.err))].slice(0, 3).join(' | ')}`);
    const ms = res.filter((r) => !r.err).map((r) => r.ms);
    out[phase] = {
      cpuMain: ((c1.main - c0.main) / 1e6 - (idleMain * (t1 - t0)) / 1e6) / N,
      cpuAll: ((c1.all - c0.all) / 1e6 - (idleAll * (t1 - t0)) / 1e6) / N,
      p50: q(ms, 0.5), p95: q(ms, 0.95), bad: bad.length,
    };
  }
  results.push(out);
  const f = (v: number, d = 2) => v.toFixed(d);
  emit(`burst ${b} n=${N} idle main ${f(idleMain * 1e3 / 1e6, 1)} ms/s | ` + PHASES.map((p) =>
    `${p}: cpu main ${f(out[p].cpuMain)} all ${f(out[p].cpuAll)} ms/req, p50/p95 ${Math.round(out[p].p50)}/${Math.round(out[p].p95)}${out[p].bad ? ` FAILED ${out[p].bad}` : ''}`).join(' | '));
  await clear();
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
emit(`mean of ${BURSTS}: ` + PHASES.map((p) => `${p} cpu main ${mean(results.map((r) => r[p].cpuMain)).toFixed(2)} ms/req p50 ${Math.round(mean(results.map((r) => r[p].p50)))}`).join(' | ')
  + ` | create+exec+me main ${mean(results.map((r) => r.me.cpuMain + r.create.cpuMain + r.exec.cpuMain)).toFixed(2)} ms`);

stopping = true;
clearInterval(beat);
srv.kill('SIGTERM');
await new Promise((r) => srv.once('exit', r));
await Promise.race([Promise.all(loops), Bun.sleep(3000)]);
if (PROF_DIR) writeFileSync(join(PROF_DIR, 'windows.json'), JSON.stringify(windows));
log(`server log ${join(work, 'server.log')}; vsock rpcs ${rpcs}, host completions ${completed}`);
vsock.stop(true);
await pg.end({ timeout: 1 });
if (process.env.CPU_KEEP !== '1') rmSync(work, { recursive: true, force: true });
process.exit(0);
