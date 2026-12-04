import { readFileSync } from 'node:fs';

// What the executor is told, and by whom.
//
// Two sources, kept apart on purpose:
//
//   * the executor's OWN settings: the gitlab-runner service's environment,
//     plus the KEY=VALUE file named by `--config` (main.ts). Credentials, the
//     API origin, defaults and ceilings. A job cannot change any of it.
//     (config.toml `[[runners]] environment` is NOT this: that reaches the job.)
//   * the job's variables, which gitlab-runner hands a custom executor as
//     CUSTOM_ENV_<NAME>: what the job asks for (size, image, caches, ttl) and
//     its OIDC id token. A job never chooses where the credentials go: if
//     CUSTOM_ENV_PLATINUM_API_URL were honoured, any project that can push a
//     .gitlab-ci.yml could send the runner's API key to a host it owns.

export const SIZES = ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'] as const;
export type RunnerSize = (typeof SIZES)[number];
export const IMAGES = ['ubuntu-2404', 'ubuntu-2204'] as const;
export type RunnerImage = (typeof IMAGES)[number];

/** Guest directories no volume (so no cache) may be mounted in: the API's vol/paths.ts BLOCKED_GUEST_PREFIXES. */
const PROTECTED_GUEST_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

export type CacheSpec = { tag: string; path: string; size_gb?: number };
export type PromotePolicy = 'always' | 'protected' | 'never';

export type Env = Record<string, string | undefined>;

export type Settings = {
  apiUrl: string;
  apiKey: string | null;
  /** The job's OIDC token (id_tokens / CI_JOB_JWT_V2), when it has one. */
  idToken: string | null;
  idTokenSource: string | null;
  size: RunnerSize;
  image: RunnerImage;
  caches: CacheSpec[];
  ttlSeconds: number;
  region: string | null;
  /**
   * Template mode: create a plain sandbox from this template (sized like a
   * runner) instead of using the runner shorthand. For a custom image; no
   * named caches.
   */
  template: string | null;
  pool: string | null;
  promote: PromotePolicy;
  /** URL of the gitlab-runner helper binary (artifacts, caches); null = do not install. */
  helperUrl: string | null;
  startDocker: boolean;
  bootTimeoutMs: number;
  stateDir: string;
  /** Identifies this job across the four stage invocations. */
  jobKey: string;
  jobId: string;
  jobName: string;
  refProtected: boolean;
  buildsDir: string;
  cacheDir: string;
};

export class ConfigError extends Error {}

const SIZE_RANK: Record<RunnerSize, number> = { '2vcpu': 0, '4vcpu': 1, '8vcpu': 2, '16vcpu': 3, '32vcpu': 4 };
const TTL_MIN = 60;
const TTL_MAX = 86_400;
const TTL_DEFAULT = 3_600;
// Margin over GitLab's own job timeout: the VM must outlive the job by enough
// to run after_script, upload artifacts and finish, but not by hours.
const TTL_MARGIN = 900;
// The API's own rule (apps/api runners/apiCaches.ts CACHE_TAG_RE): a longer tag is refused at create.
const CACHE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

function pick(env: Env, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

export function parseSize(v: string, what: string): RunnerSize {
  const s = v.toLowerCase().replace(/\s+/g, '');
  const norm = /^\d+$/.test(s) ? `${s}vcpu` : s;
  if ((SIZES as readonly string[]).includes(norm)) return norm as RunnerSize;
  throw new ConfigError(`${what}: '${v}' is not a runner size (one of ${SIZES.join(', ')})`);
}

export function parseImage(v: string, what: string): RunnerImage {
  if ((IMAGES as readonly string[]).includes(v)) return v as RunnerImage;
  throw new ConfigError(`${what}: '${v}' is not a runner image (one of ${IMAGES.join(', ')})`);
}

/** "1h", "90m", "3600", "3600s" -> seconds. */
export function parseDuration(v: string, what: string): number {
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(v.trim());
  if (!m) throw new ConfigError(`${what}: '${v}' is not a duration (e.g. 3600, 90m, 2h)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  return unit === 'h' ? n * 3600 : unit === 'm' ? n * 60 : n;
}

/**
 * "tag:/path[:size_gb],tag2:/other" -> CacheSpec[]. `{project}` in a tag is the
 * project's path slug, so one executor config can give every project its own
 * cache (caches are per organization, keyed by tag).
 */
export function parseCaches(v: string, what: string, projectSlug: string): CacheSpec[] {
  const out: CacheSpec[] = [];
  const seenTag = new Set<string>();
  const seenPath = new Set<string>();
  for (const raw of v.split(/[,\n;]/)) {
    const item = raw.trim();
    if (!item) continue;
    const i = item.indexOf(':');
    if (i <= 0) throw new ConfigError(`${what}: '${item}' is not tag:/path[:size_gb]`);
    const tag = item.slice(0, i).replaceAll('{project}', projectSlug);
    let path = item.slice(i + 1);
    let size_gb: number | undefined;
    const sm = /^(.*):(\d+)$/.exec(path);
    if (sm) { path = sm[1]!; size_gb = Number(sm[2]); }
    if (!CACHE_TAG_RE.test(tag)) throw new ConfigError(`${what}: cache tag '${tag}' must be 1-63 of [A-Za-z0-9._-], starting with a letter or digit`);
    if (!path.startsWith('/') || path.split('/').includes('..') || path === '/') {
      throw new ConfigError(`${what}: cache path '${path}' must be an absolute path below /`);
    }
    const blocked = PROTECTED_GUEST_DIRS.find((d) => path === d || path.startsWith(d + '/'));
    if (blocked) {
      throw new ConfigError(`${what}: cache path '${path}' is under ${blocked}, where the API mounts no volume; ` +
        `use a path such as /ci-cache/npm and point the tool at it (npm_config_cache, GOMODCACHE, ...)`);
    }
    if (size_gb !== undefined && (size_gb < 1 || size_gb > 1000)) {
      throw new ConfigError(`${what}: cache size ${size_gb} GB is out of range (1-1000)`);
    }
    if (seenTag.has(tag)) throw new ConfigError(`${what}: cache tag '${tag}' is listed twice`);
    if (seenPath.has(path)) throw new ConfigError(`${what}: cache path '${path}' is listed twice`);
    seenTag.add(tag); seenPath.add(path);
    out.push(size_gb === undefined ? { tag, path } : { tag, path, size_gb });
  }
  return out;
}

function sanitizeKeyPart(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}

/** A GitLab job variable as the custom executor sees it. */
export function jobVar(env: Env, name: string): string | undefined {
  return pick(env, `CUSTOM_ENV_${name}`);
}

export function defaultStateDir(env: Env): string {
  const base = pick(env, 'TMPDIR') ?? '/tmp';
  return `${base.replace(/\/+$/, '')}/platinum-gitlab-executor`;
}

export function loadSettings(env: Env, readFile: (p: string) => string = defaultReadFile): Settings {
  const apiUrl = (pick(env, 'PLATINUM_API_URL') ?? 'https://api.platinum.dev').replace(/\/+$/, '');
  try {
    const u = new URL(apiUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
  } catch { throw new ConfigError(`PLATINUM_API_URL: '${apiUrl}' is not an http(s) URL`); }

  let apiKey = pick(env, 'PLATINUM_API_KEY') ?? null;
  const keyFile = pick(env, 'PLATINUM_API_KEY_FILE');
  if (!apiKey && keyFile) {
    try { apiKey = readFile(keyFile).trim() || null; }
    catch (e: any) { throw new ConfigError(`PLATINUM_API_KEY_FILE: cannot read ${keyFile}: ${e?.message ?? e}`); }
  }

  // The job's OIDC token: the id_tokens entry named by PLATINUM_ID_TOKEN_VAR
  // (default PLATINUM_ID_TOKEN), then the predefined CI_JOB_JWT_V2 / CI_JOB_JWT
  // that older GitLab versions inject into every job.
  const tokenVar = pick(env, 'PLATINUM_ID_TOKEN_VAR') ?? 'PLATINUM_ID_TOKEN';
  let idToken: string | null = null;
  let idTokenSource: string | null = null;
  if (pick(env, 'PLATINUM_OIDC') !== '0') {
    for (const name of [tokenVar, 'CI_JOB_JWT_V2', 'CI_JOB_JWT']) {
      const v = jobVar(env, name);
      if (v) { idToken = v; idTokenSource = name; break; }
    }
  }
  if (!apiKey && !idToken) {
    throw new ConfigError(
      `no credentials: set PLATINUM_API_KEY (or PLATINUM_API_KEY_FILE) for the executor, ` +
      `or give the job an OIDC token (id_tokens: { ${tokenVar}: { aud: <your trust's audience> } })`);
  }

  const projectSlug = jobVar(env, 'CI_PROJECT_PATH_SLUG') ?? 'project';

  // Size: the job's request, else the executor default; never above the ceiling.
  const maxSize = parseSize(pick(env, 'PLATINUM_MAX_SIZE') ?? '32vcpu', 'PLATINUM_MAX_SIZE');
  const defSize = parseSize(pick(env, 'PLATINUM_RUNNER_SIZE') ?? '2vcpu', 'PLATINUM_RUNNER_SIZE');
  const jobSize = jobVar(env, 'PLATINUM_RUNNER_SIZE');
  const size = jobSize ? parseSize(jobSize, 'job variable PLATINUM_RUNNER_SIZE') : defSize;
  if (SIZE_RANK[size] > SIZE_RANK[maxSize]) {
    throw new ConfigError(`job variable PLATINUM_RUNNER_SIZE: ${size} is above this runner's ceiling (${maxSize}, PLATINUM_MAX_SIZE)`);
  }

  const jobImage = jobVar(env, 'PLATINUM_RUNNER_IMAGE');
  const image = jobImage
    ? parseImage(jobImage, 'job variable PLATINUM_RUNNER_IMAGE')
    : parseImage(pick(env, 'PLATINUM_RUNNER_IMAGE') ?? 'ubuntu-2404', 'PLATINUM_RUNNER_IMAGE');

  // Caches: a job's list replaces the executor's default list (a job that sets
  // the variable to "none" runs with no cache at all).
  const jobCaches = jobVar(env, 'PLATINUM_RUNNER_CACHES');
  const cacheSrc = jobCaches ?? pick(env, 'PLATINUM_RUNNER_CACHES') ?? '';
  const caches = cacheSrc.trim().toLowerCase() === 'none'
    ? []
    : parseCaches(cacheSrc, jobCaches ? 'job variable PLATINUM_RUNNER_CACHES' : 'PLATINUM_RUNNER_CACHES', projectSlug);

  // TTL: explicit, else GitLab's job timeout plus a margin, else the default;
  // clamped to the API's range.
  const jobTtl = jobVar(env, 'PLATINUM_RUNNER_TTL');
  const exTtl = pick(env, 'PLATINUM_RUNNER_TTL');
  const gitlabTimeout = Number(jobVar(env, 'CI_JOB_TIMEOUT') ?? NaN);
  let ttl = jobTtl ? parseDuration(jobTtl, 'job variable PLATINUM_RUNNER_TTL')
    : exTtl ? parseDuration(exTtl, 'PLATINUM_RUNNER_TTL')
    : Number.isFinite(gitlabTimeout) && gitlabTimeout > 0 ? gitlabTimeout + TTL_MARGIN
    : TTL_DEFAULT;
  ttl = Math.max(TTL_MIN, Math.min(TTL_MAX, Math.floor(ttl)));

  const template = pick(env, 'PLATINUM_TEMPLATE') ?? null;
  if (template && caches.length) {
    throw new ConfigError('PLATINUM_TEMPLATE runs plain sandboxes, which have no named caches: unset PLATINUM_RUNNER_CACHES (or set it to none)');
  }

  const promoteRaw = (pick(env, 'PLATINUM_CACHE_PROMOTE') ?? 'always').toLowerCase();
  if (promoteRaw !== 'always' && promoteRaw !== 'protected' && promoteRaw !== 'never') {
    throw new ConfigError(`PLATINUM_CACHE_PROMOTE: '${promoteRaw}' must be always, protected or never`);
  }

  const helperRaw = pick(env, 'PLATINUM_GITLAB_HELPER_URL');
  const runnerVersion = jobVar(env, 'CI_RUNNER_VERSION');
  const helperUrl = helperRaw === 'none' ? null
    : helperRaw ?? helperDownloadUrl(runnerVersion, pick(env, 'PLATINUM_GITLAB_HELPER_ARCH') ?? 'amd64');

  const bootS = Number(pick(env, 'PLATINUM_BOOT_TIMEOUT') ?? '600');
  if (!Number.isFinite(bootS) || bootS <= 0) throw new ConfigError('PLATINUM_BOOT_TIMEOUT must be a positive number of seconds');

  const jobId = jobVar(env, 'CI_JOB_ID') ?? '';
  if (!jobId) throw new ConfigError('CUSTOM_ENV_CI_JOB_ID is not set: is this running under gitlab-runner\'s custom executor?');
  const server = jobVar(env, 'CI_SERVER_HOST') ?? 'gitlab';
  const runnerId = jobVar(env, 'CI_RUNNER_ID') ?? jobVar(env, 'CI_RUNNER_SHORT_TOKEN') ?? '0';

  return {
    apiUrl, apiKey, idToken, idTokenSource,
    size, image, caches, ttlSeconds: ttl,
    region: pick(env, 'PLATINUM_REGION') ?? null,
    template,
    pool: pick(env, 'PLATINUM_POOL') ?? null,
    promote: promoteRaw,
    helperUrl,
    startDocker: pick(env, 'PLATINUM_START_DOCKER') !== '0',
    bootTimeoutMs: bootS * 1000,
    stateDir: pick(env, 'PLATINUM_STATE_DIR') ?? defaultStateDir(env),
    jobKey: `${sanitizeKeyPart(server)}-${sanitizeKeyPart(runnerId)}-${sanitizeKeyPart(jobId)}`,
    jobId,
    jobName: jobVar(env, 'CI_JOB_NAME') ?? '',
    refProtected: jobVar(env, 'CI_COMMIT_REF_PROTECTED') === 'true',
    buildsDir: pick(env, 'PLATINUM_BUILDS_DIR') ?? '/builds',
    cacheDir: pick(env, 'PLATINUM_CACHE_DIR') ?? '/cache',
  };
}

/** A runner size's VM shape, as runners/labels.ts sizeFor defines it. */
export function shapeFor(size: RunnerSize): { cpu: number; ram_mb: number; disk_gb: number } {
  const vcpu = Number(size.replace('vcpu', ''));
  return { cpu: vcpu, ram_mb: vcpu * 4096, disk_gb: Math.ceil((11 + Math.min(14 * (vcpu / 2), 150) + 3) * 1.05) };
}

/**
 * The helper binary that matches the gitlab-runner driving us (artifacts and
 * cache uploads are done by `gitlab-runner artifacts-uploader` / `cache-archiver`
 * INSIDE the job's environment, so the VM needs one).
 */
export function helperDownloadUrl(runnerVersion: string | undefined, arch: string): string {
  const v = runnerVersion && /^\d+\.\d+\.\d+$/.test(runnerVersion) ? `v${runnerVersion}` : 'latest';
  return `https://gitlab-runner-downloads.s3.amazonaws.com/${v}/binaries/gitlab-runner-linux-${arch}`;
}

function defaultReadFile(p: string): string {
  return readFileSync(p, 'utf8');
}
