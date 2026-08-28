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

export const CELL_MANAGED_ENV_KEYS: ReadonlyArray<string> = [
  ...CELL_CREDENTIAL_ENV_KEYS,
  ...CELL_REDIRECT_ENV_KEYS,
];

// Which runtimes have their storage managed this way. Keyed off the runner
// kind rather than the runtime key, so a second isolate-backed runtime inherits
// the rule instead of quietly not having it.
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
