// THE EDGE'S WAKE, THROUGH THE WHOLE SERVER — auth, host confinement, the /v1
// scope middleware, the handler. A route-level test proved the handler; on dev
// the wake still never produced a sandbox.resume audit row, so some layer in
// front refuses a host credential. This boots the real server and asks it with
// a real pt_live_ host key bound to the sandbox's host.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { url } from '../db/client';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';

type ChildExit = { code: number | null; signal: NodeJS.Signals | null; error?: Error };

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST_A = '', HOST_B = '', SBX = '', KEY_A = '', KEY_B = '', KEY_LEGACY = '';
let srv: { port: number } | null = null;
let serverChild: ChildProcess | null = null;
let childExit: Promise<ChildExit> | null = null;
let launcherDir: string | null = null;
let hostProxy: ReturnType<typeof Bun.serve> | null = null;
let setupPromise: Promise<void> | null = null;
let tearingDown = false;
const keyIds: string[] = [];

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** A pt_live_ key with host scope; bound to a host when `hostId` is given (the register path), legacy-unbound otherwise. */
async function mintHostKey(hostId: string | null, tag: string): Promise<string> {
  const pub = `rh${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(['host:*'])}, ${'host key ' + tag}, ${hostId})`;
  return token;
}

/** A failed producer must not strand another producer's writes or server boot. */
async function joinSetup(producers: PromiseLike<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(producers);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

async function bootFullServer(): Promise<void> {
  const apiDir = resolve(import.meta.dir, '../..');
  launcherDir = await mkdtemp(join(tmpdir(), 'resume-by-host-full-'));
  // A ready remote host must actually answer the full server's reachability
  // probe. Documentation-only IPs with no listener get correctly excluded.
  const certPath = join(launcherDir, 'host.crt');
  const keyPath = join(launcherDir, 'host.key');
  await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2',
    '-subj', '/CN=resume-host-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE',
  ]);
  if (tearingDown) throw new Error('full-server setup was stopped by teardown');
  hostProxy = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
    fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/vsock-rpc/__health_probe__') {
        return new Response('fixture only serves host reachability', { status: 404 });
      }
      return Response.json({ ok: true });
    },
  });
  const launcher = join(launcherDir, 'server-lifecycle.test.ts');
  // The child is a real instrumented bun:test process. Keep its report beside
  // this suite's report so quality.yml's existing cov/*/lcov.info merge sees it.
  const coverageRoot = process.env.TEST_COVERAGE_DIR;
  const coverageDir = coverageRoot
    ? resolve(coverageRoot, relative(apiDir, import.meta.path).replaceAll('/', '_') + '__full-server')
    : join(launcherDir, 'coverage');
  await writeFile(launcher, `
import { expect, test } from 'bun:test';
// stdin is owned before module loading: even a late boot sees an earlier EOF.
const shutdown = Bun.stdin.text();
// Intentional module-loading boundary: startup belongs to the parent's hook.
const { default: server } = await import(${JSON.stringify(new URL('../server.ts', import.meta.url).href)});
process.send!({ kind: 'resume-host-ready', port: server.port });
await shutdown;
await server.stop(true);
const { stopAuditFlush, flushAudit } = await import(${JSON.stringify(new URL('../audit.ts', import.meta.url).href)});
const { drainRequestUsage } = await import(${JSON.stringify(new URL('../requestMeter.ts', import.meta.url).href)});
const { sql, sqlControl } = await import(${JSON.stringify(new URL('../db/client.ts', import.meta.url).href)});
stopAuditFlush();
await flushAudit();
const usage = await drainRequestUsage();
// Close admission to further DB work and join already-submitted worker writes
// before the normal test-runner exit terminates all remaining child timers.
const pools = await Promise.allSettled([sql.end(), sqlControl.end()]);
for (const pool of pools) if (pool.status === 'rejected') throw pool.reason;
test('the owned full server drains before exiting', () => {
  expect(server.pendingRequests).toBe(0);
  expect(usage.active).toBe(0);
  expect(usage.pending).toBe(0);
});
process.disconnect?.();
`);
  if (tearingDown) throw new Error('full-server setup was stopped by teardown');
  const { promise: readiness, resolve: ready } = Promise.withResolvers<void>();
  const child = spawn(process.execPath, [
    '--no-env-file', 'test', '--coverage', '--coverage-reporter=lcov',
    `--coverage-dir=${coverageDir}`, launcher,
  ], {
    cwd: apiDir,
    // No inherited credentials, Production settings, profiles, or .env files.
    // Only the explicit integration DB and owned, certificate-verified listeners.
    // Forced-proxy mode exercises HTTPS even though this fixture is loopback.
    env: {
      DATABASE_URL: url, NODE_ENV: 'test', PORT: '0',
      PT_VSOCK_PROXY_CA: certPath, PT_VSOCK_PROXY_PORT: String(hostProxy.port),
      PT_VSOCK_PROXY_URL: `https://127.0.0.1:${hostProxy.port}`,
    },
    detached: true,
    stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
  });
  serverChild = child;
  let spawnError: Error | undefined;
  child.on('error', (error) => { spawnError = error; });
  child.stdin!.on('error', (error) => { spawnError ??= error; });
  child.on('message', (message) => {
    if (message && typeof message === 'object' && 'kind' in message && message.kind === 'resume-host-ready'
      && 'port' in message && typeof message.port === 'number' && message.port > 0) {
      srv = { port: message.port };
      ready();
    }
  });
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<ChildExit>();
  childExit = exited;
  child.once('close', (code, signal) => { resolveExit({ code, signal, error: spawnError }); });
  await Promise.race([
    readiness,
    childExit.then((result) => {
      throw new Error(`full server exited before readiness (${result.code ?? result.signal}): ${result.error?.message ?? 'see child output above'}`);
    }),
  ]);
}

async function stopFullServer(): Promise<void> {
  const child = serverChild;
  const exited = childExit;
  if (!child || !exited) return;
  let forced = false;
  let killError: Error | undefined;
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') killError = error as Error;
    }
    // Also address the tracked child directly if no process group exists.
    try { child.kill('SIGKILL'); }
    catch (error) { killError ??= error as Error; }
  };
  // Leave room for fixture deletion within the unchanged 5000ms afterAll.
  // A forced exit is a teardown failure, never a successful audit drain.
  // This cross-process kill watchdog needs real time; fake timers cannot govern
  // an external server. Normal completion awaits close, never a fixed sleep.
  const deadline = setTimeout(() => { forced = true; killGroup(); }, 2_000);
  try {
    child.stdin?.end();
    const result = await exited;
    if (forced || result.code !== 0 || result.error || killError) {
      throw new Error(`full-server shutdown ${forced ? 'exceeded 2000ms' : `failed (${result.code ?? result.signal})`}: ${killError?.message ?? result.error?.message ?? 'see child output above'}`);
    }
  } finally {
    clearTimeout(deadline);
  }
}
const resume = (token: string, id: string) => fetch(`http://127.0.0.1:${srv!.port}/v1/sandboxes/${id}/resume`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
});
// The edge's post-wake state poll (apps/edge routeViaCP): GET the sandbox until
// state=running with an internal_ip. Same key, same pin.
const getSbx = (token: string, id: string) => fetch(`http://127.0.0.1:${srv!.port}/v1/sandboxes/${id}`, {
  headers: { authorization: `Bearer ${token}` },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Boot and fixture roots are independent; both still belong to this hook's
  // default watchdog, and teardown retains the whole graph if the hook times out.
  const boot = bootFullServer();
  const fixtures = (async () => {
    // Save each successful allocation before a sibling can fail. Destructuring
    // an early-rejecting Promise.all would lose those ids during cleanup.
    await joinSetup([
      makeOrg(pg!).then((id) => { ORG = id; }),
      makeTemplate(pg!).then((id) => { TPL = id; }),
      makeHost(pg!, { state: 'ready' }).then((id) => { HOST_A = id; }),
      makeHost(pg!, { state: 'ready' }).then((id) => { HOST_B = id; }),
    ]);
    if (tearingDown) return;
    await joinSetup([
      pg!`
        UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
          cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
          family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
          public_ip = CASE WHEN id = ${HOST_A} THEN '198.51.100.30' ELSE '198.51.100.31' END,
          internal_ip = '127.0.0.1', last_heartbeat = now(),
          metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
        WHERE id IN (${HOST_A}, ${HOST_B})`,
      makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { state: 'stopped' })
        .then((id) => { SBX = id; }),
      mintHostKey(HOST_A, 'a').then((token) => { KEY_A = token; }),
      mintHostKey(HOST_B, 'b').then((token) => { KEY_B = token; }),
      mintHostKey(null, 'l').then((token) => { KEY_LEGACY = token; }),
    ]);
  })();
  setupPromise = joinSetup([boot, fixtures]);
  await setupPromise;
});
afterAll(async () => {
  if (!pg) return;
  tearingDown = true;
  // Closing stdin also reaches a boot still loading modules. Join the child
  // (or its bounded, failing kill) AND every fixture producer before deletion.
  const stopped = stopFullServer().then(() => null, (error: unknown) => error);
  await setupPromise?.catch(() => {});
  const shutdownFailure = await stopped;
  await hostProxy?.stop(true);
  try {
    // makeSandbox can insert its row and fail before returning its id.
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM api_keys WHERE id = ANY(${keyIds}::text[])`;
    await pg`DELETE FROM hosts WHERE id IN (${HOST_A}, ${HOST_B})`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    try { await pg.end(); }
    finally { if (launcherDir) await rm(launcherDir, { recursive: true, force: true }); }
  }
  if (shutdownFailure) throw shutdownFailure;
});

dbTest("another host's bound key gets 404 through the full server — the sandbox is not its to wake", async () => {
  const r = await resume(KEY_B, SBX);
  expect(r.status, await r.text()).toBe(404);
});

dbTest('a legacy host key with no binding and no host-shaped name cannot wake anything (no host id to pin to)', async () => {
  const r = await resume(KEY_LEGACY, SBX);
  expect([403, 404]).toContain(r.status);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('stopped');
});

dbTest("the host's own bound key wakes its stopped sandbox through auth, confinement, scope and handler — 200, starting, start enqueued for that host", async () => {
  const r = await resume(KEY_A, SBX);
  expect(r.status, await r.text()).toBe(200);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('starting');
  const cmds = await pg!`SELECT host_id FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.start'`;
  expect(cmds.length).toBe(1);
  expect(cmds[0].host_id).toBe(HOST_A);
});

// dev, 2026-09-05 01:18:31Z: resume → 200, the VM resumed from its stop snapshot
// in 778 ms, and the edge served a 404 thirty seconds later — its state poll
// was refused (GET /v1/sandboxes/:id was outside the host allowlist), so the
// wake was fired and never observed. The poll must pass the same four layers
// the resume does, and be pinned the same way.
dbTest("the host's own bound key reads its sandbox: 200 with the state and the internal ip field the edge polls for", async () => {
  const r = await getSbx(KEY_A, SBX);
  expect(r.status, await r.clone().text()).toBe(200);
  const body: any = await r.json();
  expect(body.id).toBe(SBX);
  expect(typeof body.state).toBe('string');
  // The edge reads `internalIp ?? internal_ip`; the field has to be THERE
  // (null while stopped is fine) or a running sandbox never satisfies it.
  expect('internalIp' in body || 'internal_ip' in body).toBe(true);
});

dbTest("another host's bound key reading the sandbox gets 404 — not its to observe either", async () => {
  const r = await getSbx(KEY_B, SBX);
  expect(r.status, await r.text()).toBe(404);
});

dbTest('a legacy host key with no binding reads nothing', async () => {
  const r = await getSbx(KEY_LEGACY, SBX);
  expect([403, 404]).toContain(r.status);
});
