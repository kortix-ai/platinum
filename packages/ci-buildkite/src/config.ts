// Scaler configuration: flags first, then environment, then defaults.
//
// Every setting has both a flag and an env name so the same binary runs from a
// shell, a systemd unit (EnvironmentFile=) or a container without a config
// file format of its own.

import { hostname } from 'node:os';

export const RUNNER_SIZES = ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'] as const;
export type RunnerSize = (typeof RUNNER_SIZES)[number];
export const RUNNER_IMAGES = ['ubuntu-2404', 'ubuntu-2204'] as const;
export type RunnerImage = (typeof RUNNER_IMAGES)[number];

/** Runner VM lifetime bounds, mirroring the API's ttl_seconds range. */
export const TTL_MIN_SECONDS = 60;
export const TTL_MAX_SECONDS = 86_400;

/** buildkite-agent release installed in a VM whose image does not ship one. */
export const DEFAULT_AGENT_VERSION = '4.11.0';

export interface CacheSpec {
  /** Cache tag. May contain `{queue}` and, in acquire mode, `{pipeline}`. */
  tag: string;
  path: string;
  size_gb?: number;
}

export type Mode = 'acquire' | 'metrics';

export interface Config {
  platinumUrl: string;
  platinumKey: string;

  agentToken: string;
  /** REST API token (read_builds). Its presence selects acquire mode. */
  apiToken?: string;
  org?: string;
  agentEndpoint: string;
  apiEndpoint: string;
  queue: string;
  mode: Mode;

  size: RunnerSize;
  image: RunnerImage;
  caches: CacheSpec[];
  ttlSeconds: number;
  sshKeys: string[];

  maxRunners: number;
  pollIntervalMs: number;
  /** Metrics mode: a VM younger than this counts as an agent that is still
   *  booting and will take a scheduled job, so it is not double-provisioned. */
  bootGraceSeconds: number;
  /** Metrics mode: an agent that sees no job for this long exits (and its VM
   *  is deleted), so over-provisioning heals itself. */
  idleTimeoutSeconds: number;
  /** Acquire mode: a job whose VM could not take it is not retried for this long. */
  retryCooldownSeconds: number;

  agentVersion: string;
  agentTags: string[];
  agentEnv: Record<string, string>;
  scalerId: string;
  stateFile?: string;
  once: boolean;
  drainOnExit: boolean;
}

export class ConfigError extends Error {}

type Source = Record<string, string | undefined>;

const FLAGS: Record<string, { env: string; kind: 'string' | 'list' | 'bool' }> = {
  'platinum-url':        { env: 'PLATINUM_API_URL', kind: 'string' },
  'platinum-key':        { env: 'PLATINUM_API_KEY', kind: 'string' },
  'agent-token':         { env: 'BUILDKITE_AGENT_TOKEN', kind: 'string' },
  'api-token':           { env: 'BUILDKITE_API_TOKEN', kind: 'string' },
  'org':                 { env: 'BUILDKITE_ORG', kind: 'string' },
  'agent-endpoint':      { env: 'BUILDKITE_AGENT_ENDPOINT', kind: 'string' },
  'api-endpoint':        { env: 'BUILDKITE_API_ENDPOINT', kind: 'string' },
  'queue':               { env: 'BUILDKITE_QUEUE', kind: 'string' },
  'mode':                { env: 'PT_BK_MODE', kind: 'string' },
  'size':                { env: 'PT_BK_SIZE', kind: 'string' },
  'image':               { env: 'PT_BK_IMAGE', kind: 'string' },
  'cache':               { env: 'PT_BK_CACHES', kind: 'list' },
  'ttl':                 { env: 'PT_BK_TTL', kind: 'string' },
  'ssh-key':             { env: 'PT_BK_SSH_KEYS', kind: 'list' },
  'max-runners':         { env: 'PT_BK_MAX_RUNNERS', kind: 'string' },
  'poll-interval':       { env: 'PT_BK_POLL_INTERVAL', kind: 'string' },
  'boot-grace':          { env: 'PT_BK_BOOT_GRACE', kind: 'string' },
  'idle-timeout':        { env: 'PT_BK_IDLE_TIMEOUT', kind: 'string' },
  'retry-cooldown':      { env: 'PT_BK_RETRY_COOLDOWN', kind: 'string' },
  'agent-version':       { env: 'PT_BK_AGENT_VERSION', kind: 'string' },
  'tag':                 { env: 'PT_BK_AGENT_TAGS', kind: 'list' },
  'agent-env':           { env: 'PT_BK_AGENT_ENV', kind: 'list' },
  'scaler-id':           { env: 'PT_BK_SCALER_ID', kind: 'string' },
  'state-file':          { env: 'PT_BK_STATE_FILE', kind: 'string' },
  'once':                { env: 'PT_BK_ONCE', kind: 'bool' },
  'no-drain':            { env: 'PT_BK_NO_DRAIN', kind: 'bool' },
};

export const USAGE = `platinum-buildkite-scaler — one Platinum runner VM per Buildkite job

Required:
  --platinum-key   PLATINUM_API_KEY        Platinum API key
  --agent-token    BUILDKITE_AGENT_TOKEN   Buildkite agent registration token
Acquire mode (recommended; set both):
  --api-token      BUILDKITE_API_TOKEN     REST token with read_builds
  --org            BUILDKITE_ORG           organization slug
Runner shape:
  --queue          BUILDKITE_QUEUE         queue to serve (default platinum)
  --size           PT_BK_SIZE              2vcpu|4vcpu|8vcpu|16vcpu|32vcpu (default 4vcpu)
  --image          PT_BK_IMAGE             ubuntu-2404|ubuntu-2204 (default ubuntu-2404)
  --cache          PT_BK_CACHES            tag:/path[:size_gb], repeatable (env: comma-separated)
  --ttl            PT_BK_TTL               hard VM lifetime, e.g. 90m (default 1h, max 24h)
  --tag            PT_BK_AGENT_TAGS        extra agent tag key=value, repeatable
  --agent-env      PT_BK_AGENT_ENV         extra agent env KEY=VALUE, repeatable
  --ssh-key        PT_BK_SSH_KEYS          OpenSSH public key for debugging, repeatable
Scaling:
  --max-runners    PT_BK_MAX_RUNNERS       concurrent VMs (default 4)
  --poll-interval  PT_BK_POLL_INTERVAL     e.g. 5s (default 5s)
  --mode           PT_BK_MODE              acquire|metrics (default: acquire when --api-token is set)
  --boot-grace     PT_BK_BOOT_GRACE        metrics mode (default 120s)
  --idle-timeout   PT_BK_IDLE_TIMEOUT      metrics mode (default 60s)
  --retry-cooldown PT_BK_RETRY_COOLDOWN    acquire mode (default 60s)
Other:
  --platinum-url   PLATINUM_API_URL        (default https://api.platinum.dev)
  --agent-version  PT_BK_AGENT_VERSION     installed when the image has none (default ${DEFAULT_AGENT_VERSION})
  --state-file     PT_BK_STATE_FILE        resume in-flight VMs after a restart
  --scaler-id      PT_BK_SCALER_ID         (default: hostname)
  --once                                   one scheduling pass, wait for its VMs, exit
  --no-drain                               on SIGTERM exit at once (VMs still expire by TTL)
`;

/** Split argv into flag values. Repeated flags accumulate for list kinds. */
export function parseArgs(argv: string[]): { values: Record<string, string[]>; help: boolean } {
  const values: Record<string, string[]> = {};
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') { help = true; continue; }
    if (!a.startsWith('--')) throw new ConfigError(`unexpected argument: ${a}`);
    let name = a.slice(2);
    let value: string | undefined;
    const eq = name.indexOf('=');
    if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
    const spec = FLAGS[name];
    if (!spec) throw new ConfigError(`unknown flag: --${name}`);
    if (spec.kind === 'bool') {
      values[name] = [value ?? 'true'];
      continue;
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) throw new ConfigError(`--${name} needs a value`);
    }
    (values[name] ??= []).push(value);
  }
  return { values, help };
}

/** "90", "90s", "15m", "1h", "1d" → seconds. */
export function parseDuration(raw: string, what: string): number {
  const m = /^\s*(\d+)\s*(s|m|h|d)?\s*$/i.exec(raw);
  if (!m) throw new ConfigError(`${what}: '${raw}' is not a duration (e.g. 90s, 15m, 1h)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  return n * ({ s: 1, m: 60, h: 3600, d: 86_400 } as Record<string, number>)[unit]!;
}

const CACHE_TAG = /^[A-Za-z0-9._{}-]{1,100}$/;

/** "tag:/abs/path[:size_gb]" */
export function parseCache(raw: string): CacheSpec {
  const parts = raw.trim().split(':');
  if (parts.length < 2 || parts.length > 3) throw new ConfigError(`--cache '${raw}': want tag:/path[:size_gb]`);
  const [tag, path, size] = parts as [string, string, string | undefined];
  if (!CACHE_TAG.test(tag)) throw new ConfigError(`--cache '${raw}': tag must be 1-100 of [A-Za-z0-9._-] (placeholders {queue} {pipeline} allowed)`);
  if (!path.startsWith('/') || path === '/') throw new ConfigError(`--cache '${raw}': path must be absolute and not /`);
  const spec: CacheSpec = { tag, path };
  if (size !== undefined) {
    const n = Number(size);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new ConfigError(`--cache '${raw}': size_gb must be an integer 1-1000`);
    spec.size_gb = n;
  }
  return spec;
}

function positiveInt(raw: string, what: string, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new ConfigError(`${what}: '${raw}' must be an integer 1-${max}`);
  return n;
}

function keyValue(raw: string, what: string, sep: '=' ): [string, string] {
  const i = raw.indexOf(sep);
  if (i <= 0) throw new ConfigError(`${what}: '${raw}' must be KEY${sep}VALUE`);
  return [raw.slice(0, i), raw.slice(i + 1)];
}

export function loadConfig(argv: string[], env: Source = process.env): Config {
  const { values } = parseArgs(argv);
  const one = (flag: string): string | undefined => {
    const v = values[flag];
    if (v && v.length) return v[v.length - 1];
    const e = env[FLAGS[flag]!.env];
    return e === undefined || e === '' ? undefined : e;
  };
  const list = (flag: string): string[] => {
    const v = values[flag];
    if (v && v.length) return v;
    const e = env[FLAGS[flag]!.env];
    // SSH keys contain spaces and no commas; everything else is comma-separated.
    if (!e) return [];
    const sep = flag === 'ssh-key' ? /\n/ : /[,\n]/;
    return e.split(sep).map((s) => s.trim()).filter(Boolean);
  };
  const bool = (flag: string): boolean => {
    const v = one(flag);
    return v !== undefined && /^(1|true|yes|on)$/i.test(v);
  };

  const platinumKey = one('platinum-key');
  if (!platinumKey) throw new ConfigError('PLATINUM_API_KEY (or --platinum-key) is required');
  const agentToken = one('agent-token');
  if (!agentToken) throw new ConfigError('BUILDKITE_AGENT_TOKEN (or --agent-token) is required');

  const apiToken = one('api-token');
  const org = one('org');
  const modeRaw = one('mode') ?? (apiToken ? 'acquire' : 'metrics');
  if (modeRaw !== 'acquire' && modeRaw !== 'metrics') throw new ConfigError(`--mode must be acquire or metrics, not '${modeRaw}'`);
  const mode: Mode = modeRaw;
  if (mode === 'acquire' && (!apiToken || !org)) {
    throw new ConfigError('acquire mode needs BUILDKITE_API_TOKEN and BUILDKITE_ORG (or use --mode metrics)');
  }

  const size = one('size') ?? '4vcpu';
  if (!(RUNNER_SIZES as readonly string[]).includes(size)) throw new ConfigError(`--size must be one of ${RUNNER_SIZES.join('|')}`);
  const image = one('image') ?? 'ubuntu-2404';
  if (!(RUNNER_IMAGES as readonly string[]).includes(image)) throw new ConfigError(`--image must be one of ${RUNNER_IMAGES.join('|')}`);

  const caches = list('cache').map(parseCache);
  const seenPaths = new Set<string>();
  for (const c of caches) {
    if (seenPaths.has(c.path)) throw new ConfigError(`--cache: path ${c.path} is mounted twice`);
    seenPaths.add(c.path);
    if (mode === 'metrics' && c.tag.includes('{pipeline}')) {
      throw new ConfigError(`--cache '${c.tag}': {pipeline} needs acquire mode (metrics mode does not know which job a VM will take)`);
    }
  }

  const ttlSeconds = parseDuration(one('ttl') ?? '1h', '--ttl');
  if (ttlSeconds < TTL_MIN_SECONDS || ttlSeconds > TTL_MAX_SECONDS) {
    throw new ConfigError(`--ttl must be between ${TTL_MIN_SECONDS}s and ${TTL_MAX_SECONDS}s`);
  }

  const agentVersion = one('agent-version') ?? DEFAULT_AGENT_VERSION;
  if (!/^\d+\.\d+\.\d+$/.test(agentVersion)) throw new ConfigError(`--agent-version '${agentVersion}' must be X.Y.Z`);

  const agentTags = list('tag');
  for (const t of agentTags) {
    if (!/^[A-Za-z0-9_.-]+=[^,\s]+$/.test(t)) throw new ConfigError(`--tag '${t}' must be key=value with no commas or spaces`);
    if (t.startsWith('queue=')) throw new ConfigError('--tag queue=… is set from --queue');
  }
  const agentEnv: Record<string, string> = {};
  for (const kv of list('agent-env')) {
    const [k, v] = keyValue(kv, '--agent-env', '=');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ConfigError(`--agent-env '${k}' is not a valid variable name`);
    if (k === 'BUILDKITE_AGENT_TOKEN') throw new ConfigError('--agent-env cannot set BUILDKITE_AGENT_TOKEN; use --agent-token');
    agentEnv[k] = v;
  }

  const queue = one('queue') ?? 'platinum';
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(queue)) throw new ConfigError(`--queue '${queue}' is not a valid queue name`);

  return {
    platinumUrl: (one('platinum-url') ?? env.PT_API_URL ?? 'https://api.platinum.dev').replace(/\/+$/, ''),
    platinumKey,
    agentToken,
    apiToken,
    org,
    agentEndpoint: (one('agent-endpoint') ?? 'https://agent.buildkite.com/v3').replace(/\/+$/, ''),
    apiEndpoint: (one('api-endpoint') ?? 'https://api.buildkite.com/v2').replace(/\/+$/, ''),
    queue,
    mode,
    size: size as RunnerSize,
    image: image as RunnerImage,
    caches,
    ttlSeconds,
    sshKeys: list('ssh-key'),
    maxRunners: positiveInt(one('max-runners') ?? '4', '--max-runners', 1000),
    pollIntervalMs: parseDuration(one('poll-interval') ?? '5s', '--poll-interval') * 1000 || 1000,
    bootGraceSeconds: parseDuration(one('boot-grace') ?? '120s', '--boot-grace'),
    idleTimeoutSeconds: Math.max(1, parseDuration(one('idle-timeout') ?? '60s', '--idle-timeout')),
    retryCooldownSeconds: parseDuration(one('retry-cooldown') ?? '60s', '--retry-cooldown'),
    agentVersion,
    agentTags,
    agentEnv,
    scalerId: one('scaler-id') ?? hostname(),
    stateFile: one('state-file'),
    once: bool('once'),
    drainOnExit: !bool('no-drain'),
  };
}

/** Fill `{queue}` / `{pipeline}` in cache tags, then sanitize to the tag charset. */
export function resolveCaches(caches: CacheSpec[], vars: { queue: string; pipeline?: string }): CacheSpec[] {
  return caches.map((c) => {
    const tag = c.tag
      .replaceAll('{queue}', vars.queue)
      .replaceAll('{pipeline}', vars.pipeline ?? 'unknown')
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .slice(0, 100);
    return { ...c, tag };
  });
}
