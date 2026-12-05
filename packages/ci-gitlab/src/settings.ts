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
//     CUSTOM_ENV_<NAME>: what the job asks for (size, image, ttl, and caches
//     where the operator allows it) and its OIDC id token. A job never chooses
//     where the credentials go: if CUSTOM_ENV_PLATINUM_API_URL were honoured,
//     any project that can push a .gitlab-ci.yml could send the runner's API
//     key to a host it owns.
//
// Nothing a job's variables say about the job itself is evidence: GitLab lets
// a job's own variables override the predefined ones (CI_PROJECT_PATH_SLUG,
// CI_COMMIT_REF_PROTECTED, ...). Which project a job belongs to and whether its
// ref is protected come only from an OIDC token the API accepted, or from the
// operator (PLATINUM_PROTECTED_RUNNER). See JobIdentity and resolveCaches.

export const SIZES = ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'] as const;
export type RunnerSize = (typeof SIZES)[number];
export const IMAGES = ['ubuntu-2404', 'ubuntu-2204'] as const;
export type RunnerImage = (typeof IMAGES)[number];

/** Guest directories no volume (so no cache) may be mounted in: the API's vol/paths.ts BLOCKED_GUEST_PREFIXES. */
const PROTECTED_GUEST_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

/** Equal or nested mount paths collide (the API's vol/paths.ts volumeMountPathsOverlap): one would shadow the other. */
export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The API's guest mount rule (vol/paths.ts validateGuestMountPath), so a bad path fails here with its reason, not as a 400 at create. */
function guestPathProblem(path: string): string | null {
  if (!path.startsWith('/') || path === '/' || path.endsWith('/')) return 'must be an absolute path below /, with no trailing /';
  if (/[\\%\0\r\n\t ]/.test(path) || /[\u0000-\u001f\u007f]/.test(path) || path.normalize('NFC') !== path) return 'contains a character the API refuses';
  if (path.length > 255) return 'is longer than 255 characters';
  if (path.slice(1).split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return 'must not contain empty, . or .. segments';
  return null;
}

export type CacheSpec = { tag: string; path: string; size_gb?: number };
export type PromotePolicy = 'always' | 'protected' | 'never';
/** What a job's own PLATINUM_RUNNER_CACHES may do besides `none`. */
export type JobCachePolicy = 'none' | 'project' | 'any';
/** What a job whose ref is not verified as protected mounts. */
export type UnprotectedCachePolicy = 'read' | 'none';

/** The API's per-runner limit (apps/api runners/apiCaches.ts MAX_CACHES_PER_RUNNER). */
export const MAX_CACHES = 8;

/**
 * What is known about a job from sources the job cannot write: the claims of
 * its OIDC token once the API accepted that token, and the operator's settings.
 */
export type JobIdentity = {
  /** How the job authenticated: its OIDC token, or the executor's key. */
  auth: 'oidc' | 'key';
  /** The token's project_id claim; null under the executor's key. */
  projectId: string | null;
  /** The token's project_path claim as GitLab slugs it (CI_PROJECT_PATH_SLUG), for the job log only; null under the key. */
  projectSlug: string | null;
  /**
   * The token's ref_protected claim said true, or the operator declared
   * PLATINUM_PROTECTED_RUNNER and the token (if any) did not say false.
   */
  refProtected: boolean;
  /** Where refProtected came from, for the job log. */
  protectedBy: 'token' | 'runner' | null;
};

export type Env = Record<string, string | undefined>;

export type Settings = {
  apiUrl: string;
  apiKey: string | null;
  /** The job's OIDC token (id_tokens / CI_JOB_JWT_V2), when it has one. */
  idToken: string | null;
  idTokenSource: string | null;
  size: RunnerSize;
  image: RunnerImage;
  /** The executor's PLATINUM_RUNNER_CACHES, unparsed: `{project}` resolves only against a verified project. */
  operatorCaches: string;
  /** The job's PLATINUM_RUNNER_CACHES, unparsed; null when the job did not set it. */
  jobCaches: string | null;
  jobCachePolicy: JobCachePolicy;
  unprotectedCaches: UnprotectedCachePolicy;
  /** The operator registered this runner as protected in GitLab: it only ever gets protected-ref jobs. */
  protectedRunner: boolean;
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

const isNone = (v: string) => v.trim().toLowerCase() === 'none';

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
 * project's name (projectTag: p<verified project id>), so one executor config
 * can give every project its own cache (caches are per organization, keyed by
 * tag). A null name (the job's project is not verified) refuses `{project}`
 * rather than guess it.
 */
export function parseCaches(v: string, what: string, projectName: string | null): CacheSpec[] {
  const out: CacheSpec[] = [];
  const seenTag = new Set<string>();
  const seenPath = new Set<string>();
  for (const raw of v.split(/[,\n;]/)) {
    const item = raw.trim();
    if (!item) continue;
    const i = item.indexOf(':');
    if (i <= 0) throw new ConfigError(`${what}: '${item}' is not tag:/path[:size_gb]`);
    const rawTag = item.slice(0, i);
    if (rawTag.includes('{project}') && projectName === null) {
      throw new ConfigError(`${what}: '{project}' in '${rawTag}' needs the job's verified project id, and this job has none: ` +
        `only a job that authenticated with an OIDC token carrying project_id has one (a job can set its own CI_PROJECT_PATH_SLUG). ` +
        `Give the job an id token, or name the tag literally`);
    }
    const tag = projectName === null ? rawTag : rawTag.replaceAll('{project}', projectName);
    let path = item.slice(i + 1);
    let size_gb: number | undefined;
    const sm = /^(.*):(\d+)$/.exec(path);
    if (sm) { path = sm[1]!; size_gb = Number(sm[2]); }
    if (!CACHE_TAG_RE.test(tag)) throw new ConfigError(`${what}: cache tag '${tag}' must be 1-63 of [A-Za-z0-9._-], starting with a letter or digit`);
    const bad = guestPathProblem(path);
    if (bad) throw new ConfigError(`${what}: cache path '${path}' ${bad}`);
    const blocked = PROTECTED_GUEST_DIRS.find((d) => path === d || path.startsWith(d + '/'));
    if (blocked) {
      throw new ConfigError(`${what}: cache path '${path}' is under ${blocked}, where the API mounts no volume; ` +
        `use a path such as /ci-cache/npm and point the tool at it (npm_config_cache, GOMODCACHE, ...)`);
    }
    if (size_gb !== undefined && (size_gb < 1 || size_gb > 1000)) {
      throw new ConfigError(`${what}: cache size ${size_gb} GB is out of range (1-1000)`);
    }
    if (seenTag.has(tag)) throw new ConfigError(`${what}: cache tag '${tag}' is listed twice`);
    const nested = [...seenPath].find((q) => pathsOverlap(q, path));
    if (nested) throw new ConfigError(`${what}: cache path '${path}' ${nested === path ? 'is listed twice' : `overlaps '${nested}'`}`);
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
  // (default PLATINUM_ID_TOKEN). The predefined CI_JOB_JWT_V2 / CI_JOB_JWT,
  // which older GitLab versions put in every job whether it asked or not, only
  // when the executor has no key: a job that brings a token is authenticated
  // by it alone (no fallback to the key), and a token the job never asked for
  // must not make every key-authenticated job fail closed.
  const tokenVar = pick(env, 'PLATINUM_ID_TOKEN_VAR') ?? 'PLATINUM_ID_TOKEN';
  let idToken: string | null = null;
  let idTokenSource: string | null = null;
  if (pick(env, 'PLATINUM_OIDC') !== '0') {
    for (const name of apiKey ? [tokenVar] : [tokenVar, 'CI_JOB_JWT_V2', 'CI_JOB_JWT']) {
      const v = jobVar(env, name);
      if (v) { idToken = v; idTokenSource = name; break; }
    }
  }
  if (!apiKey && !idToken) {
    throw new ConfigError(
      `no credentials: set PLATINUM_API_KEY (or PLATINUM_API_KEY_FILE) for the executor, ` +
      `or give the job an OIDC token (id_tokens: { ${tokenVar}: { aud: <your trust's audience> } })`);
  }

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

  // Caches are resolved in prepare (resolveCaches), once the job's identity is
  // known; here only the lists and the policy are read.
  const operatorCaches = pick(env, 'PLATINUM_RUNNER_CACHES') ?? '';
  const jobCaches = jobVar(env, 'PLATINUM_RUNNER_CACHES') ?? null;
  const jobCachePolicy = (pick(env, 'PLATINUM_JOB_CACHES') ?? 'none').toLowerCase();
  if (jobCachePolicy !== 'none' && jobCachePolicy !== 'project' && jobCachePolicy !== 'any') {
    throw new ConfigError(`PLATINUM_JOB_CACHES: '${jobCachePolicy}' must be none, project or any`);
  }
  const unprotectedCaches = (pick(env, 'PLATINUM_CACHE_UNPROTECTED') ?? 'read').toLowerCase();
  if (unprotectedCaches !== 'read' && unprotectedCaches !== 'none') {
    throw new ConfigError(`PLATINUM_CACHE_UNPROTECTED: '${unprotectedCaches}' must be read or none`);
  }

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
  const names = (v: string | null) => !!v && !isNone(v);
  if (template && (names(operatorCaches) || names(jobCaches))) {
    throw new ConfigError('PLATINUM_TEMPLATE runs plain sandboxes, which have no named caches: unset PLATINUM_RUNNER_CACHES (or set it to none)');
  }

  // Promotion needs a protected ref by default: a merge request's job must
  // not write what main builds with. `always` is the operator's explicit say.
  const promoteRaw = (pick(env, 'PLATINUM_CACHE_PROMOTE') ?? 'protected').toLowerCase();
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
    size, image, operatorCaches, jobCaches,
    jobCachePolicy, unprotectedCaches,
    protectedRunner: pick(env, 'PLATINUM_PROTECTED_RUNNER') === '1',
    ttlSeconds: ttl,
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
    buildsDir: pick(env, 'PLATINUM_BUILDS_DIR') ?? '/builds',
    cacheDir: pick(env, 'PLATINUM_CACHE_DIR') ?? '/cache',
  };
}

/** GitLab's CI_PROJECT_PATH_SLUG of a project path: lowercased, [^a-z0-9] -> '-', at most 63 bytes. */
export function projectSlug(path: string): string {
  return path.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 63);
}

/**
 * A JWT's claims, unverified. Only meaningful for a token the API just
 * accepted in an exchange: the API checked the signature of these exact bytes.
 */
export function tokenClaims(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return c && typeof c === 'object' && !Array.isArray(c) ? c : null;
  } catch { return null; }
}

/** The job's identity: from the claims of a token the API accepted, and the operator's PLATINUM_PROTECTED_RUNNER. */
export function jobIdentity(s: Pick<Settings, 'protectedRunner'>, acceptedToken: string | null): JobIdentity {
  const c = acceptedToken ? tokenClaims(acceptedToken) : null;
  const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number') && String(v) !== '' ? String(v) : null;
  const projectId = str(c?.project_id);
  const path = str(c?.project_path);
  const tokenProtected = c?.ref_protected === 'true' || c?.ref_protected === true;
  // A verified "not protected" outranks the operator's word about the runner:
  // a protected runner only ever gets protected refs, so a token saying
  // otherwise means the runner is not what PLATINUM_PROTECTED_RUNNER claims.
  const tokenUnprotected = c?.ref_protected === 'false' || c?.ref_protected === false;
  const byRunner = s.protectedRunner && !tokenUnprotected;
  return {
    auth: acceptedToken ? 'oidc' : 'key',
    projectId: projectId && /^\d+$/.test(projectId) ? projectId : null,
    projectSlug: path ? projectSlug(path) : null,
    refProtected: tokenProtected || byRunner,
    protectedBy: tokenProtected ? 'token' : byRunner ? 'runner' : null,
  };
}

/**
 * What `{project}` becomes: p<verified project id>. Not the path slug: GitLab's
 * slug maps every non-alphanumeric to '-' and cuts at 63 bytes, so distinct
 * projects (grp/sub/app and grp/sub-app) share one, and so would their cache.
 */
export function projectTag(id: Pick<JobIdentity, 'projectId'>): string | null {
  return id.projectId ? `p${id.projectId}` : null;
}

/**
 * The caches this job mounts. The operator's list always applies; a job may
 * turn caches off (`none`), and may name more only as PLATINUM_JOB_CACHES
 * allows: `project` namespaces its tags under its verified project id
 * (p<id>.<tag>), so no project can name another's cache; `any` is the
 * operator trusting every project on this runner with every cache in the org.
 */
export function resolveCaches(s: Settings, id: JobIdentity): CacheSpec[] {
  if (s.jobCaches !== null && isNone(s.jobCaches)) return [];
  if (!id.refProtected && s.unprotectedCaches === 'none') return [];
  const what = 'job variable PLATINUM_RUNNER_CACHES';
  const out = isNone(s.operatorCaches) ? [] : parseCaches(s.operatorCaches, 'PLATINUM_RUNNER_CACHES', projectTag(id));
  if (s.jobCaches !== null) {
    let mine: CacheSpec[];
    if (s.jobCachePolicy === 'none') {
      throw new ConfigError(`${what}: this runner does not let a job choose its caches (PLATINUM_JOB_CACHES=none); ` +
        `it mounts the executor's list. Set the variable to none to run without caches`);
    } else if (s.jobCachePolicy === 'project') {
      if (!id.projectId) {
        throw new ConfigError(`${what}: PLATINUM_JOB_CACHES=project names a job's caches after its verified project, ` +
          `and this job has none: only a job that authenticated with its OIDC token has one`);
      }
      mine = parseCaches(s.jobCaches, what, null).map((c) => ({ ...c, tag: `p${id.projectId}.${c.tag}` }));
      for (const c of mine) {
        if (!CACHE_TAG_RE.test(c.tag)) throw new ConfigError(`${what}: cache tag '${c.tag}' (with this project's p<id>. prefix) is longer than 63 characters`);
      }
    } else {
      mine = parseCaches(s.jobCaches, what, projectTag(id));
    }
    for (const c of mine) {
      const clash = out.find((o) => o.tag === c.tag || pathsOverlap(o.path, c.path));
      if (clash) throw new ConfigError(`${what}: cache ${c.tag}:${c.path} clashes with the executor's cache ${clash.tag}:${clash.path}`);
      out.push(c);
    }
  }
  if (out.length > MAX_CACHES) throw new ConfigError(`${out.length} caches, more than the ${MAX_CACHES} a runner VM can mount`);
  return out;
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
