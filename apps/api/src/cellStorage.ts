// What a cell sandbox may NOT be told about storage.
//
// A cell's S3 credentials are minted by the host and its endpoint points at the
// on-host gateway (hosts/host-agent/cmd/host-agent/cell_s3_gateway.go), which
// holds the provider key and applies the org's prefix. That whole arrangement
// is worth nothing if the caller can set the same variables themselves: the
// runner reads its configuration from the environment, so an `envVars` entry
// that names one of these is an instruction to ignore the gateway.
//
// The host-agent also applies the managed values LAST, so it wins even against
// a control plane too old to refuse here. This check exists so the caller gets
// a 400 that says what happened, instead of silently having their value
// discarded and wondering why their bucket is empty.
import { DEFAULT_RUNTIME, RUNTIMES } from './runtimes';

// Split into two groups because they are two different attacks and the error
// message should be able to say which.
//
// CREDENTIAL: setting these hands the runner a key that is not the minted one.
// REDIRECT:   these do not carry a credential — they move the ENDPOINT, which
//             is worse, because the request then never reaches the gateway that
//             would have scoped it. AWS_ENDPOINT_URL and its S3-specific twin
//             are read by every current AWS SDK; the profile/file variables do
//             it indirectly, by pointing the SDK at a file the guest wrote.
export const CELL_CREDENTIAL_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  // The host derives one per sandbox (host-agent cell_operator.go) and a
  // patched celld requires it on its operator routes. A caller-set value would
  // be a token the caller already knows, for an API that reads any Durable
  // Object in the fleet.
  'CELLD_OPERATOR_TOKEN',
] as const;

export const CELL_REDIRECT_ENV_KEYS = [
  // celld's OWN spelling, and the one that is easiest to miss: `celld --help`
  // lists `S3_ENDPOINT  S3-compatible endpoint; same as --endpoint`. Nothing
  // about the name suggests it belongs to celld rather than to the AWS SDK, so
  // it was absent from this list until the binary's help output was read.
  // celld-boot.sh happens to pass --endpoint explicitly and a flag beats an env
  // var, so the hole was covered by accident rather than by design — which is
  // not a property to rely on.
  'S3_ENDPOINT',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_S3',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'CELLD_BUCKET',
  'CELLD_ENDPOINT',
  'CELLD_REGION',
  // Moves celld's internal listener (celld-boot.sh INT_PORT, default 8090) off
  // the ports the platform knows: the expose refusal (CELLD_INTERNAL_PORTS)
  // and the host's /state poll (host-agent cellstate.go) name 8090/8091, so a
  // moved listener could be exposed to the internet and the host would lose
  // the cell's state. 2026-11-18 review.
  'CELLD_INT_BASE_PORT',
] as const;

// A third group, and a different kind of harm again. These do not touch
// credentials or endpoints — they switch off the mechanisms that make a cell
// CORRECT, and celld's own help documents exactly what each one removes:
//
//   CELLD_STORAGE_PROBE  "`0` skips the startup conditional-write test"
//
// That probe is why a bucket that does not enforce If-Match / If-None-Match is
// refused at startup, and celld states the stake in its own refusal: "the store
// accepts If-Match / If-None-Match and does not enforce it, SO TWO NODES CAN OWN
// ONE CELL." Disabling it is not a durability trade a tenant is entitled to make
// on the platform's behalf — it is a route to two writers on one SQLite
// database, which is corruption rather than data loss.
//
// Deliberately NARROW. CELLD_DURABILITY also weakens durability, and it is NOT
// refused: it trades the tenant's own latency against the tenant's own data,
// and the platform documents the trade rather than forbidding it (see
// infra/celld/RUNBOOK.md). The line is whether the setting can corrupt state,
// not whether it can lose it. (CELLD_OUTPUT_GATE was the other such knob; celld
// 0.6 removed it and refuses to start with it — CELLD_REMOVED_ENV_KEYS below.)
export const CELL_CORRECTNESS_ENV_KEYS = [
  'CELLD_STORAGE_PROBE',
] as const;

export const CELL_MANAGED_ENV_KEYS: ReadonlyArray<string> = [
  ...CELL_CREDENTIAL_ENV_KEYS,
  ...CELL_REDIRECT_ENV_KEYS,
  ...CELL_CORRECTNESS_ENV_KEYS,
];

// What celld itself REFUSES TO START with — not a platform policy, a fact about
// the binary the pt-celld template pins (0.6.2, crates/celld/env_vars.rs). Any
// of these in a cell's env, even set to "", and `celld` exits before it reads a
// byte of its bucket: the cell boots, its supervisor restarts celld every lease
// lifetime, and :8080 answers nothing, forever. A 400 that names the
// replacement is the only useful place to say so.
//
// The CELLD_VAR_ prefix is the one users actually hit: it was how a v0.3.0
// Worker got a value (`CELLD_VAR_X` became `env.X`), and upstream removed it
// with the reason that silently ignoring it "reads inside a Worker as a missing
// secret with nothing in the log".
const CELLD_REMOVED_ENV_PREFIX = 'CELLD_VAR_';
export const CELLD_REMOVED_ENV_KEYS: Readonly<Record<string, string>> = {
  CELLD_VARS_FILE: 'set `vars` in the Worker\'s wrangler config',
  CELLD_OUTPUT_GATE: 'remove it; celld always waits for durability proof',
  CELLD_STORAGE_PROBE: 'remove it; celld checks the storage contract before serving',
  CELLD_SHUTDOWN_DRAIN_MS: 'set CELLD_SHUTDOWN_TOTAL_MS instead',
  CELLD_DRAIN_TOKEN_WAIT_MS: 'set CELLD_SHUTDOWN_TOTAL_MS instead',
  CELLD_MAX_LOADED_WORKERS: 'remove it; celld manages Dynamic Worker admission',
  CELLD_WORKER_LOADER: 'declare `worker_loaders` in the wrangler config',
  CELLD_AI_BINDING: 'remove it; call the AI provider from the Worker',
  CELLD_AI_URL: 'remove it; call the AI provider from the Worker',
  CELLD_OTEL_SINK: 'set CELLD_OTEL=1 or CELLD_OTEL=<collector URL>',
  CELLD_EVICTIONS: 'remove it',
  CELLD_PACED_HANDOFF: 'remove it',
  CELLD_LOG_GROUP_COMMIT_MS: 'remove it',
  CELLD_QUEUE_PRODUCER_GROUP_MS: 'remove it',
  CELLD_LOG_BUNDLE: 'remove it',
  CELLD_PRESENCE_SHADOW: 'remove it',
  CELLD_LOG_CAPTURE_WORKERS: 'remove it',
  CELLD_REBALANCE_BATCH_CELLS: 'remove it',
  CELLD_CLOUD_RESTART_ON_DEPLOY: 'remove it',
  CELLD_TEST_OTEL_SWEEP_MS: 'remove it',
};

// WHICH celld a template runs decides whether those names are fatal: a cell on
// a v0.3.0 template reads CELLD_VAR_X as env.X and must keep doing so until it
// is moved (dev: kortix-pi-cell passes ~33 per cell), while the same name on a
// 0.5+ template stops the node. The version is the pin in the template's own
// build spec — the `V=vX.Y.Z` of infra/celld/pt-celld.spec.json's install step
// — so the API refuses exactly where the binary would, with no flag day.
export function templateCelldVersion(buildSpec: unknown): [number, number, number] | null {
  const m = /\bV=v(\d+)\.(\d+)\.(\d+)\b/.exec(JSON.stringify(buildSpec ?? null));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
/** celld 0.5 removed the per-node CELLD_VAR_* override and started refusing the removed names at startup. */
export function templateRefusesRemovedCelldEnv(buildSpec: unknown): boolean {
  const v = templateCelldVersion(buildSpec);
  return v !== null && (v[0] > 0 || v[1] >= 5);
}

// The names in `envVars` celld would refuse to start with, each paired with
// what to do instead. Exact-case, as celld compares them.
export function celldRefusedEnvKeys(
  runtimeKey: string | null | undefined,
  envVars: Record<string, string> | null | undefined,
): Array<{ key: string; instead: string }> {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  if (!storageIsHostManaged(runtime) || !envVars) return [];
  return Object.keys(envVars).sort().flatMap((key) => {
    if (key.startsWith(CELLD_REMOVED_ENV_PREFIX)) {
      return [{ key, instead: `set \`vars\` in the Worker's wrangler config (env.${key.slice(CELLD_REMOVED_ENV_PREFIX.length)})` }];
    }
    const instead = CELLD_REMOVED_ENV_KEYS[key];
    return instead ? [{ key, instead }] : [];
  });
}

// Which runtimes have their storage managed this way. Keyed off the runner
// kind rather than the runtime key, so a second isolate-backed runtime inherits
// the rule instead of quietly not having it.
// Runtimes whose host-loss recovery is a FRESH BOOT, not a rootfs restore.
//
// restorePhantomReaped walks a reaped sandbox back by restoring its backup
// image, and requires `backup_s3_key IS NOT NULL`. A runtime whose storage the
// host manages never has one — its state is not in the rootfs — so it is never
// a candidate and stays down until a human recreates it.
//
// Restoring an image would be the wrong repair anyway: the rootfs of a cell is
// a cache, and everything that matters is already in orgs/<org>/. The right
// recovery is to boot the template again on another host and let the runtime
// read its own state back.
//
// Derived from the same predicate, so a runtime cannot be in one set and not
// the other by an editing mistake.
export const TEMPLATE_RECOVERABLE_RUNTIMES: ReadonlyArray<string> =
  Object.keys(RUNTIMES).filter(storageIsHostManaged);

export function storageIsHostManaged(runtimeKey: string): boolean {
  return RUNTIMES[runtimeKey]?.runnerKind === 'isolate';
}

// celld's lease lifetime, CELLD_TTL_MS, is the tenant's to tune, within bounds.
// A crashed node's objects become writable again after about TTL + takeover:
// 12.2 s at celld's default 10 s and 7.8 s at 5 s (Dev fleet.sh with a real
// SIGKILL, 2026-11-15, 0 acknowledged writes lost either way). Below a floor it
// is not a tuning: celld renews every max(TTL/3, 1 ms), each renewal a
// compare-and-swap on the bucket through this host's SHARED gateway, so
// CELLD_TTL_MS=1 is a tight loop of unmetered bucket writes and a node that
// fences itself every lease. Above a ceiling, a crash leaves the Worker's
// objects unwritable for that long. Not a whole number, celld exits at startup
// and the cell never serves.
export const CELLD_TTL_MS_MIN = 3_000;
export const CELLD_TTL_MS_MAX = 600_000;

// The same class, by name: celld timing knobs whose period drives bucket I/O
// through the shared gateway (celld 0.6.3 sources: wake.rs run_periodic scans
// the bucket every CELLD_WAKER_TICK_MS, default 60 s; the fleet sample and
// rebalance tick every CELLD_REBALANCE_INTERVAL_MS, 0 = off; the managed-plane
// presence heartbeat every CELLD_PRESENCE_HEARTBEAT_MS, default 30 s). A floor
// keeps them tunable and keeps a 1 ms value from becoming a loop.
export const CELLD_TIMING_BOUNDS: ReadonlyArray<{ key: string; min: number; max: number; zeroOff?: boolean; why: string }> = [
  { key: 'CELLD_TTL_MS', min: CELLD_TTL_MS_MIN, max: CELLD_TTL_MS_MAX, why: 'celld renews its lease every third of it, a bucket write each time' },
  { key: 'CELLD_WAKER_TICK_MS', min: 1_000, max: 3_600_000, why: 'each tick scans the bucket for alarms to wake' },
  { key: 'CELLD_REBALANCE_INTERVAL_MS', min: 1_000, max: 3_600_000, zeroOff: true, why: 'each tick reads and writes the fleet sample in the bucket' },
  { key: 'CELLD_PRESENCE_HEARTBEAT_MS', min: 1_000, max: 3_600_000, why: 'each beat is a heartbeat to the managed control plane' },
];

/** Why one of this cell env's celld timing knobs cannot be used, or null. */
export function celldEnvValueRefusal(
  runtimeKey: string | null | undefined,
  envVars: Record<string, string | null> | null | undefined,
): string | null {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  if (!storageIsHostManaged(runtime) || !envVars) return null;
  for (const b of CELLD_TIMING_BOUNDS) {
    if (!Object.prototype.hasOwnProperty.call(envVars, b.key)) continue;
    const raw = envVars[b.key];
    if (raw === null) continue;                        // a PATCH removing it
    const v = String(raw).trim();
    if (!/^[0-9]+$/.test(v)) return `${b.key} must be a whole number of milliseconds, got '${v.slice(0, 32)}'`;
    const n = Number(v);
    if (n === 0 && b.zeroOff) continue;
    if (n < b.min || n > b.max) {
      return `${b.key} must be ${b.min}-${b.max} ms${b.zeroOff ? ' (or 0 for off)' : ''} (${b.why}), got ${n}`;
    }
  }
  return null;
}

// Names in `envVars` that this runtime will not accept. Compared
// case-INSENSITIVELY: `aws_access_key_id` is not read by any current SDK, so
// accepting it would be harmless today and a latent hole the first time one
// starts looking, and there is no legitimate reason to set a differently-cased
// spelling of a variable we manage.
export function rejectedCellEnvKeys(
  runtimeKey: string | null | undefined,
  envVars: Record<string, string> | null | undefined,
): string[] {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  if (!storageIsHostManaged(runtime) || !envVars) return [];
  const managed = new Set(CELL_MANAGED_ENV_KEYS.map((k) => k.toLowerCase()));
  return Object.keys(envVars).filter((k) => managed.has(k.toLowerCase())).sort();
}


// ── the template a cell must run ────────────────────────────────────────────
//
// `runtime: 'cell'` is a CONTRACT: a celld node, listening, replicating to the
// bucket the host points it at. The runtime declares that contract; the
// TEMPLATE provides the binary that honours it. Nothing ties the two together
// automatically, so without this check `runtime: 'cell'` on a plain Ubuntu
// image produces a microVM that runs no celld at all — and every capability the
// registry advertises for a cell becomes a lie the API is telling on its behalf.
//
// The failure would be quiet in the worst way: the box boots, reports running,
// and answers nothing on its port.
//
// An ALLOWLIST rather than a substring match on the template name. "does it
// contain celld" is guessable by any caller who names their template
// `my-celld-thing`, and the point is to know rather than to hope.
const DEFAULT_CELL_TEMPLATES = ['pt-celld'];

export function cellTemplateAllowlist(): string[] {
  const raw = (process.env.PT_CELL_TEMPLATES ?? '').trim();
  if (!raw) return DEFAULT_CELL_TEMPLATES;
  return raw.split(',').map((t) => t.trim()).filter(Boolean);
}

// The template a host-managed runtime gets when the caller names none. A cell's
// runner is managed: the caller picks a Worker, not an image, so create fills in
// the first allowlisted runner template. Without this, no template meant the
// default (pt-base), which cellTemplateRefusal then refused. Null keeps the
// caller's choice: a microVM, a named template, or an inline image.
export function defaultCellTemplate(
  runtimeKey: string | null | undefined,
  template: string | null | undefined,
  image: unknown,
): string | null {
  if (!storageIsHostManaged(runtimeKey || DEFAULT_RUNTIME)) return null;
  if ((template ?? '').trim() || image != null) return null;
  return cellTemplateAllowlist()[0] ?? null;
}

/** A runner template's name without an org-scoped build's `org_X__` prefix. */
export function cellRunnerName(name: string): string {
  const n = name.trim();
  return n.includes('__') ? n.slice(n.lastIndexOf('__') + 2) : n;
}

// Returns null when the pairing is acceptable, or the reason it is not.
export function cellTemplateRefusal(
  runtimeKey: string | null | undefined,
  templateName: string | null | undefined,
): string | null {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  if (!storageIsHostManaged(runtime)) return null;
  const allowed = cellTemplateAllowlist();
  const name = (templateName ?? '').trim();
  if (!name) {
    return `runtime '${runtime}' requires a template that runs a cell runner (one of: ${allowed.join(', ')})`;
  }
  // Templates are addressed by name and by id; an org-scoped inline build is
  // `org_X__<name>`, so compare on the trailing segment as well as the whole.
  const tail = cellRunnerName(name);
  if (allowed.includes(name) || allowed.includes(tail)) return null;
  return `runtime '${runtime}' requires a template that runs a cell runner `
    + `(one of: ${allowed.join(', ')}); got '${name}'`;
}

// CELLD'S INTERNAL LISTENER IS NEVER PUBLISHED.
//
// celld opens two listeners (docs/security.md at v0.6.2, "Separate the
// listeners"): the public one serves the Worker; the internal one serves the
// peer protocol and the operator API, and most of that API authenticates no
// one — /state, /cell/<SCOPE>, /evict/<SCOPE>, /do/<ID> (a direct request to
// any ordinary Durable Object, i.e. its data), POST /shutdown, plus /reload
// and /rebalance/*. Upstream: "Restrict access to trusted operators and fleet
// nodes. Never expose it to the public internet." Inside Platinum it is
// reachable by the fleet's peers (nft peer pairs, src/peerGroups.ts) and the
// host, and by nothing else — unless an expose publishes it, which would hand
// every holder of the preview URL (anyone, for a public one) the fleet's whole
// Durable Object state. celld-boot.sh binds node i's internal listener at
// CELLD_INT_BASE_PORT + i, default 8090, with at most CELLD_NODES=2.
export const CELLD_INTERNAL_PORTS: ReadonlySet<number> = new Set([8090, 8091]);

/** The refusal for exposing a cell's internal listener, or null when the request is fine. */
export function celldInternalPortRefusal(runtimeKey: string | null | undefined, ports: ReadonlyArray<number>): string | null {
  if (!runtimeKey || !storageIsHostManaged(runtimeKey)) return null;
  const hit = ports.filter((p) => CELLD_INTERNAL_PORTS.has(p));
  if (hit.length === 0) return null;
  return `port ${hit.join(', ')} is celld's internal listener on a ${runtimeKey} sandbox: its operator API `
    + `(/do/<id>, /shutdown, /evict) authenticates no one, so it is never exposed. Expose the Worker's port (8080) instead.`;
}
