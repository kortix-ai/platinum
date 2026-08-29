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
// Deliberately NARROW. CELLD_OUTPUT_GATE and CELLD_DURABILITY also weaken
// durability, and they are NOT refused: they trade the tenant's own latency
// against the tenant's own data, and the platform documents the trade rather
// than forbidding it (see infra/celld/RUNBOOK.md). The line is whether the
// setting can corrupt state, not whether it can lose it.
export const CELL_CORRECTNESS_ENV_KEYS = [
  'CELLD_STORAGE_PROBE',
] as const;

export const CELL_MANAGED_ENV_KEYS: ReadonlyArray<string> = [
  ...CELL_CREDENTIAL_ENV_KEYS,
  ...CELL_REDIRECT_ENV_KEYS,
  ...CELL_CORRECTNESS_ENV_KEYS,
];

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
  const tail = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  if (allowed.includes(name) || allowed.includes(tail)) return null;
  return `runtime '${runtime}' requires a template that runs a cell runner `
    + `(one of: ${allowed.join(', ')}); got '${name}'`;
}
