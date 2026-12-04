// Runners as compute: a runner VM is an ordinary sandbox the API sizes, images
// and places for CI work (`POST /v1/sandboxes { runner: {...} }`). The server
// fills the template, cpu/ram/disk, pool, lifecycle and egress policy from the
// size and image; the client only names them. Exec, processes and the terminal
// are the sandbox ones — nothing here runs commands.
//
// Named caches: each (org, tag) is a volume. A runner mounts its own fork of it
// at `path`; `runners.finish(id, { success: true })` promotes the forks to the
// next cache version (last writer wins), `success: false` discards them, and
// both delete the VM. A runner that expires or is deleted without a finish
// discards its forks.

/** The runner sizes the API accepts. */
export const RUNNER_SIZES = ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'] as const;
export type RunnerSize = typeof RUNNER_SIZES[number];

/** The runner images the API accepts; `ubuntu-2404` when omitted. */
export const RUNNER_IMAGES = ['ubuntu-2404', 'ubuntu-2204'] as const;
export type RunnerImage = typeof RUNNER_IMAGES[number];

/** Hard lifetime bounds for any sandbox, in seconds (`ttl_seconds`). */
export const TTL_MIN_SECONDS = 60;
export const TTL_MAX_SECONDS = 86_400;
/** A runner's lifetime when the create names none. */
export const RUNNER_DEFAULT_TTL_SECONDS = 3_600;

/** One named cache to mount: the org's cache `tag`, forked for this VM, at `path`. */
export interface RunnerCacheMount {
  tag: string;
  /** Absolute guest path the fork mounts at. */
  path: string;
  /** Size of the cache volume when the create makes it (first use of the tag). */
  size_gb?: number;
}

export interface RunnerCreateOptions {
  size: RunnerSize;
  /** Default `ubuntu-2404`. */
  image?: RunnerImage;
  caches?: RunnerCacheMount[];
  /** Hard lifetime: the VM is deleted (forks discarded) this many seconds
   *  after the create. Default 3600, at most 86400. */
  ttl_seconds?: number;
  /** Ordinary sandbox fields the server keeps on a runner create. */
  name?: string;
  region?: string;
  env?: Record<string, string>;
  /** OpenSSH public keys written to /root/.ssh/authorized_keys. */
  ssh_keys?: string[];
  metadata?: Record<string, unknown>;
}

/** A cache as mounted on one runner. */
export interface RunnerCacheInfo {
  tag: string;
  path: string;
  /** The cache volume (the org's, shared by every runner naming `tag`). */
  volume_id: string;
  /** This VM's own fork, promoted or discarded by `finish`. */
  fork_volume_id: string;
}

/** The `runner` block of a runner create's response. */
export interface RunnerInfo {
  size: RunnerSize;
  image: RunnerImage;
  expires_at: string | null;
  caches: RunnerCacheInfo[];
}

/** `runners.finish()`'s answer. The API owns its shape; the fields named here
 *  are the ones the client reads, the rest pass through. */
export interface RunnerFinishResult {
  success?: boolean;
  deleted?: boolean;
  caches?: Array<{ tag: string; promoted?: boolean; version?: number | string | null } & Record<string, unknown>>;
  [k: string]: unknown;
}

/** One entry of `runners.caches.list()`. */
export interface RunnerCache {
  tag: string;
  /** Bytes the cache holds (the API's used_bytes). */
  size: number | null;
  last_used: string | null;
  versions: number | null;
  [k: string]: unknown;
}

/** POST /v1/auth/oidc/exchange's answer: a short-lived key scoped by the trust that matched. */
export interface OidcExchangeResult {
  api_key: string;
  expires_at: string;
  org_id: string;
  scopes: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate a `ttl_seconds` before it is sent: a whole number of seconds in
 *  60..86400. The API checks too; refusing here names the field. */
export function checkTtlSeconds(ttl: unknown, field = 'ttl_seconds'): number {
  const n = Number(ttl);
  if (!Number.isInteger(n) || n < TTL_MIN_SECONDS || n > TTL_MAX_SECONDS) {
    throw new RangeError(`${field} must be a whole number of seconds from ${TTL_MIN_SECONDS} to ${TTL_MAX_SECONDS}`);
  }
  return n;
}

/** The POST /v1/sandboxes body for a runner create. Rebuilt field by field so
 *  a misspelt key is an error here rather than silently dropped by the API. */
export function runnerCreateBody(opts: RunnerCreateOptions): Record<string, unknown> {
  if (!isPlainObject(opts)) throw new TypeError('runners.create needs an options object with a size');
  if (!(RUNNER_SIZES as readonly string[]).includes(opts.size as string)) {
    throw new RangeError(`size must be one of ${RUNNER_SIZES.join(', ')}`);
  }
  if (opts.image !== undefined && !(RUNNER_IMAGES as readonly string[]).includes(opts.image as string)) {
    throw new RangeError(`image must be one of ${RUNNER_IMAGES.join(', ')}`);
  }
  const runner: Record<string, unknown> = { size: opts.size };
  if (opts.image !== undefined) runner.image = opts.image;
  if (opts.caches !== undefined) {
    if (!Array.isArray(opts.caches)) throw new TypeError('caches must be an array of { tag, path, size_gb? }');
    const seenPaths = new Set<string>();
    runner.caches = opts.caches.map((c, i) => {
      if (!isPlainObject(c) || typeof c.tag !== 'string' || !c.tag || typeof c.path !== 'string' || !c.path.startsWith('/')) {
        throw new TypeError(`caches[${i}] needs a tag and an absolute path`);
      }
      if (seenPaths.has(c.path)) throw new TypeError(`caches[${i}]: ${c.path} is mounted twice`);
      seenPaths.add(c.path);
      const out: Record<string, unknown> = { tag: c.tag, path: c.path };
      if (c.size_gb !== undefined) {
        if (!Number.isInteger(c.size_gb) || c.size_gb < 1) throw new RangeError(`caches[${i}].size_gb must be a positive whole number`);
        out.size_gb = c.size_gb;
      }
      return out;
    });
  }
  if (opts.ttl_seconds !== undefined) runner.ttl_seconds = checkTtlSeconds(opts.ttl_seconds);
  const body: Record<string, unknown> = { runner };
  for (const k of ['name', 'region', 'env', 'ssh_keys', 'metadata'] as const) {
    if (opts[k] !== undefined) body[k] = opts[k];
  }
  return body;
}

/** The cache list from GET /v1/runners/caches, whether it arrives bare or as `{ caches }`. */
const firstNumber = (...vs: unknown[]): number | null => (vs.find((v) => typeof v === 'number') as number | undefined) ?? null;

export function toRunnerCaches(raw: unknown): RunnerCache[] {
  const rows = Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.caches) ? raw.caches : [];
  return rows.filter(isPlainObject).map((r) => ({
    ...r,
    tag: String(r.tag ?? ''),
    // The API sends used_bytes and last_used_at (api/runnerCaches.ts); size / last_used are the SDK's names.
    size: firstNumber(r.size, r.used_bytes, r.size_bytes),
    last_used: typeof r.last_used === 'string' ? r.last_used : typeof r.last_used_at === 'string' ? r.last_used_at : null,
    versions: typeof r.versions === 'number' ? r.versions : null,
  }));
}

/** A cache tag as one URL segment. The API owns the tag rules; this refuses
 *  only what could not be one segment (empty, `/`, `.`/`..`, control chars). */
export function cacheTagSegment(tag: unknown): string {
  const t = typeof tag === 'string' ? tag : '';
  // eslint-disable-next-line no-control-regex
  if (!t || t.length > 128 || t === '.' || t === '..' || /[/\\\u0000-\u001f\u007f]/.test(t)) {
    throw new TypeError('cache tag must be 1-128 characters with no slash or control characters');
  }
  return encodeURIComponent(t);
}
