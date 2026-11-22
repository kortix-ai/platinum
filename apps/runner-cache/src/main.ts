// Runner cache entry point. Configuration is environment only
// (infra/runner-cache.env.example, docs/internal/runner-cache.md).
//
//   bun src/main.ts
import { readFileSync } from 'node:fs';
import { ControlPlaneBindings, StaticBindings, hs256Verifier, jwksVerifier, type BindingResolver, type TokenVerifier, type VmBinding } from './auth.ts';
import { createRunnerCache } from './server.ts';

const env = (k: string, d?: string) => {
  const v = process.env[k] || d;
  if (v === undefined || v === '') throw new Error(`${k} is required`);
  return v;
};
const opt = (k: string) => process.env[k] || undefined;
const list = (k: string) => (process.env[k] ?? '').split(',').map(s => s.trim()).filter(Boolean);
const gb = (k: string) => (process.env[k] ? Number(process.env[k]) * 1e9 : undefined);
const log = (msg: string, f?: Record<string, unknown>) => console.error(JSON.stringify({ t: new Date().toISOString(), msg, ...f }));

// The sandbox bridge gateway: guests reach it, the internet does not.
const host = env('PT_RUNNER_CACHE_HOST', '10.42.0.1');
const port = Number(env('PT_RUNNER_CACHE_PORT', '7470'));

// Test mode: HS256 runtime tokens and a static binding file (keyed by guest
// address). Refused on a production host.
const testSecret = opt('PT_RUNNER_CACHE_TEST_JWT_SECRET');
if (testSecret && process.env.PT_PRODUCTION === '1') throw new Error('PT_RUNNER_CACHE_TEST_JWT_SECRET is not allowed on a production host');

const verifier: TokenVerifier = testSecret
  ? hs256Verifier(testSecret)
  : jwksVerifier({
      jwksUrl: env('PT_RUNNER_CACHE_JWKS_URL'),
      issuer: list('PT_RUNNER_CACHE_JWT_ISSUER').length ? list('PT_RUNNER_CACHE_JWT_ISSUER') : undefined,
      audience: list('PT_RUNNER_CACHE_JWT_AUDIENCE').length ? list('PT_RUNNER_CACHE_JWT_AUDIENCE') : undefined,
      // At most one line a minute: what a rejected token claimed to be.
      onReject: (() => {
        let last = 0;
        return (f: Record<string, unknown>) => {
          if (Date.now() - last < 60_000) return;
          last = Date.now();
          log('runtime token rejected', f);
        };
      })(),
    });

// Bindings: the control plane, as this host (the edge's rendered env carries
// CONTROL_PLANE_URL and the per-host key as ADMIN_TOKEN).
const bindingsFile = opt('PT_RUNNER_CACHE_TEST_BINDINGS');
if (bindingsFile && process.env.PT_PRODUCTION === '1') throw new Error('PT_RUNNER_CACHE_TEST_BINDINGS is not allowed on a production host');
const bindings: BindingResolver = bindingsFile
  ? new StaticBindings(JSON.parse(readFileSync(bindingsFile, 'utf8')) as Record<string, VmBinding>)
  : new ControlPlaneBindings({
      url: env('CONTROL_PLANE_URL'), hostKey: env('ADMIN_TOKEN'), hostId: opt('HOST_ID'),
      timeoutMs: Number(process.env.PT_RUNNER_CACHE_CP_TIMEOUT_MS) || undefined,
    });

const rc = createRunnerCache({
  store: { dir: env('PT_RUNNER_CACHE_DIR', '/var/platinum/data/runner-cache') },
  urlKey: env('PT_RUNNER_CACHE_URL_KEY'),
  verifier,
  bindings,
  requireRepoClaim: process.env.PT_RUNNER_CACHE_REQUIRE_REPO_CLAIM !== '0',
  resultsUpstream: opt('PT_RUNNER_CACHE_RESULTS_UPSTREAM'),
  // How long a save waits for the control plane to see the VM's job and run.
  bindingWaitMs: Number(env('PT_RUNNER_CACHE_BINDING_WAIT_MS', '10000')),
  idleMs: Number(env('PT_RUNNER_CACHE_RETENTION_DAYS', '7')) * 24 * 3600_000,
  repoBudgetBytes: gb('PT_RUNNER_CACHE_REPO_BUDGET_GB'),
  maxTotalBytes: gb('PT_RUNNER_CACHE_MAX_TOTAL_GB'),
  minFreeBytes: gb('PT_RUNNER_CACHE_MIN_FREE_GB') ?? 50e9,
  log,
});

const server = Bun.serve({
  port, hostname: host,
  maxRequestBodySize: 1024 ** 3,
  idleTimeout: 255,
  fetch: rc.fetch,
});

setInterval(() => { rc.housekeeping().catch(e => log('housekeeping failed', { err: String(e) })); }, 60_000);
setInterval(() => { rc.store.gcOrphanBlobs().catch(e => log('orphan gc failed', { err: String(e) })); }, 3600_000);

log('runner cache listening', { url: String(server.url), mode: testSecret ? 'TEST' : 'jwks', bindings: bindingsFile ? 'static file' : 'control plane' });
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { server.stop(true); rc.close(); process.exit(0); });
