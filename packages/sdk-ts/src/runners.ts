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

/** A cache tag the API accepts: 1-63 of `[A-Za-z0-9._-]`, starting with a
 *  letter or digit (the API's CACHE_TAG_RE, runners/apiCaches.ts). */
export const CACHE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/** Named caches one runner may mount. */
export const MAX_CACHES_PER_RUNNER = 8;
/** Largest `size_gb` a cache mount may ask for. */
export const CACHE_SIZE_GB_MAX = 1000;
/** What a finish does with each cache copy: `promoting` becomes the cache's
 *  next version once the VM's mount has saved (unless a later finish already
 *  won); `discarding` is dropped, and `reason` says why. */
export const RUNNER_FINISH_OUTCOMES = ['promoting', 'discarding'] as const;
export type RunnerFinishOutcome = typeof RUNNER_FINISH_OUTCOMES[number];

/** One named cache to mount: the org's cache `tag`, forked for this VM, at `path`. */
export interface RunnerCacheMount {
  /** The org's cache name: 1-63 of `[A-Za-z0-9._-]`, starting with a letter or digit. */
  tag: string;
  /** Absolute guest path the fork mounts at. */
  path: string;
  /** Size in GB (1-1000) of the cache volume when this create makes it (first use of the tag). */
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
  /** The cache version this VM's fork started from; null when the cache had
   *  none yet (first use: the fork started empty). */
  volume_id: string | null;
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

/** One cache copy in a finish's answer. */
export interface RunnerFinishCache {
  tag: string;
  path: string | null;
  fork_volume_id: string | null;
  outcome: RunnerFinishOutcome;
  /** Why the copy is discarded (`outcome: 'discarding'`), e.g. a clean stop that failed. */
  reason?: string;
}

/** `runners.finish()`'s answer (the API's RunnerFinished). `success` echoes
 *  the request; what happened to each cache is its `outcome`, which can be
 *  `discarding` even for `success: true` (the VM was not running, or its
 *  caches did not stop cleanly). `deleted: false` with `code: 'delete_failed'`
 *  means the verdict stands but the VM is still there until its ttl. */
export interface RunnerFinishResult {
  id: string;
  success: boolean;
  deleted: boolean;
  finished_at?: string;
  caches: RunnerFinishCache[];
  error?: string;
  code?: string;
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
  /** The minted key's id. */
  key_id: string;
  expires_at: string;
  org_id: string;
  scopes: string[];
  /** The trust that matched. */
  trust_id: string;
}

/** Options of an OIDC exchange. */
export interface OidcExchangeOptions {
  /** Which organization, when the token matches trusts of more than one (the
   *  API answers 409 `ambiguous_org` without it). */
  org_id?: string;
}

/** The POST /v1/auth/oidc/exchange body. */
export function oidcExchangeBody(token: unknown, opts?: OidcExchangeOptions): { token: string; org_id?: string } {
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('oidcExchange needs the OIDC token (a JWT)');
  const body: { token: string; org_id?: string } = { token: token.trim() };
  if (opts?.org_id !== undefined) {
    if (typeof opts.org_id !== 'string' || !opts.org_id.trim()) throw new TypeError('org_id must be a non-empty string');
    body.org_id = opts.org_id.trim();
  }
  return body;
}

/** An `Idempotency-Key` as the API reads it: trimmed, then 8-255
 *  characters (a header value loses its outer whitespace on the wire, and the
 *  API trims it again before its length check). Returns the trimmed key. */
export function checkIdempotencyKey(key: unknown): string {
  const k = typeof key === 'string' ? key.trim() : '';
  if (k.length < 8 || k.length > 255) {
    throw new RangeError('idempotencyKey must be 8-255 characters (outer whitespace not counted)');
  }
  return k;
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
    if (opts.caches.length > MAX_CACHES_PER_RUNNER) throw new RangeError(`a runner mounts at most ${MAX_CACHES_PER_RUNNER} caches`);
    const seenPaths = new Set<string>();
    const seenTags = new Set<string>();
    runner.caches = opts.caches.map((c, i) => {
      if (!isPlainObject(c) || typeof c.tag !== 'string' || !c.tag || typeof c.path !== 'string' || !c.path.startsWith('/')) {
        throw new TypeError(`caches[${i}] needs a tag and an absolute path`);
      }
      checkCacheTag(c.tag, `caches[${i}].tag`);
      if (seenTags.has(c.tag)) throw new TypeError(`caches[${i}]: tag ${c.tag} is named twice`);
      seenTags.add(c.tag);
      if (seenPaths.has(c.path)) throw new TypeError(`caches[${i}]: ${c.path} is mounted twice`);
      seenPaths.add(c.path);
      const out: Record<string, unknown> = { tag: c.tag, path: c.path };
      if (c.size_gb !== undefined) {
        if (!Number.isInteger(c.size_gb) || c.size_gb < 1 || c.size_gb > CACHE_SIZE_GB_MAX) {
          throw new RangeError(`caches[${i}].size_gb must be a whole number from 1 to ${CACHE_SIZE_GB_MAX}`);
        }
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

/** A cache tag the API can hold (CACHE_TAG_PATTERN), or a TypeError naming the rule. */
export function checkCacheTag(tag: unknown, field = 'cache tag'): string {
  if (typeof tag !== 'string' || !CACHE_TAG_PATTERN.test(tag)) {
    throw new TypeError(`${field}: a cache tag is 1-63 of A-Z a-z 0-9 . _ -, starting with a letter or digit`);
  }
  return tag;
}

/** A cache tag as one URL segment. A tag outside the API's rule is refused
 *  here: the API would answer it 404 "cache not found", which reads as if
 *  the cache were gone. */
export function cacheTagSegment(tag: unknown): string {
  return encodeURIComponent(checkCacheTag(tag));
}
