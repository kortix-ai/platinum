// Runner cache entry point. Configuration is environment only
// (infra/runner-cache.env.example, docs/internal/runner-cache.md).
//
//   bun src/main.ts
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { ControlPlaneBindings, StaticBindings, hs256Verifier, jwksVerifier, type BindingResolver, type TokenVerifier, type VmBinding } from './auth.ts';
import { createRunnerCache } from './server.ts';
import { ControlPlaneGitCredentials, GitMirrors } from './gitmirror.ts';
import { GitHubCheckoutVerifier } from './checkout.ts';
import { ActionArchives, DEFAULT_SEEDS } from './actions.ts';
import { DEFAULT_RELEASE_REPOS, ReleaseAssets } from './releases.ts';
import { LintCache } from './eslint.ts';
import { S3Tier, s3ConfigFromEnv } from './s3.ts';
import { clientAddressFor } from './relay.ts';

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

const jwtIssuers = list('PT_RUNNER_CACHE_JWT_ISSUER');
const jwtAudiences = list('PT_RUNNER_CACHE_JWT_AUDIENCE');
if (!testSecret && process.env.PT_PRODUCTION === '1' && (!jwtIssuers.length || !jwtAudiences.length)) {
  throw new Error('PT_RUNNER_CACHE_JWT_ISSUER and PT_RUNNER_CACHE_JWT_AUDIENCE are required on a production host');
}
const verifier: TokenVerifier = testSecret
  ? hs256Verifier(testSecret)
  : jwksVerifier({
      jwksUrl: env('PT_RUNNER_CACHE_JWKS_URL'),
      issuer: jwtIssuers.length ? jwtIssuers : undefined,
      audience: jwtAudiences.length ? jwtAudiences : undefined,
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

// The caches beside actions/cache (docs/internal/runner-cache.md). Each is on
// unless its switch is 0, and inert until a VM asks: the controller decides
// per VM which of them run-job.sh uses (runners.caches), so these switches
// only take one off this host. Each keeps its files under the cache dir.
const dir = env('PT_RUNNER_CACHE_DIR', '/var/platinum/data/runner-cache');
const on = (k: string) => process.env[k] !== '0';
const num = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const cpUrl = opt('CONTROL_PLANE_URL'), hostKey = opt('ADMIN_TOKEN');

// Git warm cache: the control plane hands out each repository's name and a
// contents:read token for it alone. Needs git, and the control plane.
const git = on('PT_RUNNER_CACHE_GIT') && cpUrl && hostKey
  ? new GitMirrors({
      dir: opt('PT_RUNNER_CACHE_GIT_DIR') ?? `${dir}/git`,
      credentials: new ControlPlaneGitCredentials({ url: cpUrl, hostKey, hostId: opt('HOST_ID') }),
      upstream: opt('PT_RUNNER_CACHE_GIT_UPSTREAM'),
      backgroundRefreshMs: num('PT_RUNNER_CACHE_GIT_REFRESH_S', 300) * 1000,
      idleMs: num('PT_RUNNER_CACHE_GIT_TTL_DAYS', 7) * 24 * 3600_000,
      maxRepoBytes: num('PT_RUNNER_CACHE_GIT_MAX_REPO_GB', 5) * 1e9,
      maxTotalBytes: num('PT_RUNNER_CACHE_GIT_MAX_TOTAL_GB', 50) * 1e9,
      log,
    })
  : undefined;

// Action archive cache: public action tarballs from codeload, no credentials.
const actions = on('PT_RUNNER_CACHE_ACTIONS')
  ? new ActionArchives({
      dir: opt('PT_RUNNER_CACHE_ACTION_DIR') ?? `${dir}/actions`,
      upstream: opt('PT_RUNNER_CACHE_ACTION_UPSTREAM'),
      seeds: process.env.PT_RUNNER_CACHE_ACTION_SEEDS === undefined ? DEFAULT_SEEDS : list('PT_RUNNER_CACHE_ACTION_SEEDS'),
      maxBytes: gb('PT_RUNNER_CACHE_ACTION_MAX_GB'),
      idleMs: num('PT_RUNNER_CACHE_ACTION_TTL_DAYS', 30) * 24 * 3600_000,
      log,
    })
  : undefined;

// Release asset cache: public assets of the listed repositories only.
const releases = on('PT_RUNNER_CACHE_RELEASES')
  ? new ReleaseAssets({
      dir: opt('PT_RUNNER_CACHE_RELEASE_DIR') ?? `${dir}/releases`,
      repos: process.env.PT_RUNNER_CACHE_RELEASE_REPOS === undefined ? DEFAULT_RELEASE_REPOS : list('PT_RUNNER_CACHE_RELEASE_REPOS'),
      upstream: opt('PT_RUNNER_CACHE_RELEASE_UPSTREAM'),
      maxBytes: gb('PT_RUNNER_CACHE_RELEASE_MAX_GB'),
      idleMs: num('PT_RUNNER_CACHE_RELEASE_TTL_DAYS', 30) * 24 * 3600_000,
      log,
    })
  : undefined;

// ESLint result cache: small files; the control plane opts repositories in
// (the binding's eslintCache).
const eslint = on('PT_RUNNER_CACHE_ESLINT')
  ? new LintCache({
      dir: opt('PT_RUNNER_CACHE_ESLINT_DIR') ?? `${dir}/eslint`,
      idleMs: num('PT_RUNNER_CACHE_ESLINT_TTL_DAYS', 7) * 24 * 3600_000,
      repoBudgetBytes: process.env.PT_RUNNER_CACHE_ESLINT_REPO_BUDGET_MB ? Number(process.env.PT_RUNNER_CACHE_ESLINT_REPO_BUDGET_MB) * 1024 * 1024 : undefined,
      maxTotalBytes: gb('PT_RUNNER_CACHE_ESLINT_MAX_TOTAL_GB'),
    })
  : undefined;

// The S3 tier (replicate.ts): off unless PT_RUNNER_CACHE_S3_ENDPOINT, _BUCKET,
// _ACCESS_KEY and _SECRET_KEY are all set; then committed entries are copied
// to the bucket, and a miss here is looked up there.
const s3cfg = s3ConfigFromEnv();
const s3 = s3cfg ? new S3Tier({ ...s3cfg, queueSize: num('PT_RUNNER_CACHE_S3_PART_CONCURRENCY', 4) }) : undefined;
const retentionDays = Number(env('PT_RUNNER_CACHE_RETENTION_DAYS', '7'));

// The vsock relay's socket (relay.ts): the host agent passes runner VMs'
// requests in here over their vsock device, past the NIC's speed cap. Off
// with PT_RUNNER_CACHE_RELAY_SOCKET=0.
const relayPath = process.env.PT_RUNNER_CACHE_RELAY_SOCKET === '0' ? undefined : (opt('PT_RUNNER_CACHE_RELAY_SOCKET') ?? `${dir}/relay.sock`);
let relay: ReturnType<typeof Bun.serve> | undefined;

const rc = createRunnerCache({
  store: { dir, s3 },
  clientAddress: clientAddressFor(() => relay),
  replication: s3 ? {
    concurrency: num('PT_RUNNER_CACHE_S3_UPLOAD_CONCURRENCY', 2),
    localMaxBytes: gb('PT_RUNNER_CACHE_S3_LOCAL_MAX_GB'),
    retentionMs: num('PT_RUNNER_CACHE_S3_RETENTION_DAYS', retentionDays) * 24 * 3600_000,
  } : undefined,
  git, actions, releases, eslint,
  gitMaxWaitMs: num('PT_RUNNER_CACHE_GIT_MAX_WAIT_S', 10) * 1000,
  // A mirror only for a checkout whose token GitHub says can read the repository.
  gitCheckout: new GitHubCheckoutVerifier({ upstream: opt('PT_RUNNER_CACHE_GIT_UPSTREAM') }),
  urlKey: env('PT_RUNNER_CACHE_URL_KEY'),
  verifier,
  bindings,
  requireRepoClaim: process.env.PT_RUNNER_CACHE_REQUIRE_REPO_CLAIM !== '0',
  resultsUpstream: opt('PT_RUNNER_CACHE_RESULTS_UPSTREAM'),
  // How long a save waits for the control plane to see the VM's job and run.
  bindingWaitMs: Number(env('PT_RUNNER_CACHE_BINDING_WAIT_MS', '10000')),
  idleMs: retentionDays * 24 * 3600_000,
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

if (relayPath) {
  try {
    rmSync(relayPath, { force: true });
    // The bridge listener's limits. Bun's default idle timeout (10 s) would
    // close the host agent's pooled connections under it, and a request sent
    // on one as it closes fails as a 502. Bun's types leave idleTimeout off
    // unix servers, but it applies there: a kept-alive connection idle for
    // 12 s is closed without it and still open at 30 s with it (Bun 1.4.5).
    const idle: object = { idleTimeout: 255 };
    const prevUmask = process.umask(0o077);
    try {
      relay = Bun.serve({ unix: relayPath, maxRequestBodySize: 1024 ** 3, ...idle, fetch: rc.fetch });
    } finally {
      process.umask(prevUmask);
    }
    // The host agent (root) is the only client; guests never see this file.
    chmodSync(relayPath, 0o600);
  } catch (e) {
    relay?.stop(true);
    relay = undefined;
    log('vsock relay socket not listening; VMs reach the cache over the bridge only', { path: relayPath, err: String(e).slice(0, 200) });
  }
}

setInterval(() => { rc.housekeeping().catch(e => log('housekeeping failed', { err: String(e) })); }, 60_000);
setInterval(() => { rc.store.gcOrphanBlobs().catch(e => log('orphan gc failed', { err: String(e) })); }, 3600_000);
// The S3 sweep (retention and orphans): every host runs it, so each waits a
// random part of the period first to spread the listings.
if (rc.replicator) {
  const sweepMs = num('PT_RUNNER_CACHE_S3_SWEEP_H', 6) * 3600_000;
  const sweep = () => rc.replicator!.sweep().then(r => log('s3 sweep', r), e => log('s3 sweep failed', { err: String(e).slice(0, 200) }));
  setTimeout(() => { void sweep(); setInterval(() => void sweep(), sweepMs); }, Math.floor(Math.random() * sweepMs));
}
// Mirrors refresh one at a time, never overlapping (a first clone can take
// minutes); the action cache's seeds and evictions likewise.
for (const [name, job] of [['git', git && (() => git.housekeeping())], ['actions', actions && (() => actions.housekeeping())]] as const) {
  if (!job) continue;
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    job().catch(e => log(`${name} cache housekeeping failed`, { err: String(e).slice(0, 200) })).finally(() => { busy = false; });
  }, 60_000);
}

log('runner cache listening', {
  url: String(server.url), relay: relay ? relayPath : 'off', mode: testSecret ? 'TEST' : 'jwks', bindings: bindingsFile ? 'static file' : 'control plane',
  git: !!git, actions: !!actions, releases: !!releases, eslint: !!eslint,
  s3: s3cfg ? `${s3cfg.endpoint} ${s3cfg.bucket}/${s3cfg.prefix}` : 'off: PT_RUNNER_CACHE_S3_* unset, entries live only on this disk',
});
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { server.stop(true); relay?.stop(true); rc.close(); process.exit(0); });
