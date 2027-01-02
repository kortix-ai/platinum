// An app's settings as the API takes them: read from the flags of `pt app create`, `set` and a folder's deploy, with what its
// platinum.toml says (appConfig.ts), and checked in one place as they will be sent, after every default, inferred
// value and normalization.
// No message repeats a value (flags.ts says why).
import { isDeepStrictEqual } from 'node:util';
import { CliError } from '../context';
import { VOLUME_NAME } from './volume';

export type EnvIn = Record<string, { value: string; secret?: boolean }>;

/** The entries of "A,B", or of a list of those. One that has none is refused: something was meant by it. */
export function entriesOf(raw: unknown, flag: string): string[] {
  return (raw === undefined ? [] : [raw].flat()).flatMap((one) => {
    const entries = String(one).split(',').filter(Boolean);
    if (!entries.length) throw new CliError(`--${flag} names nothing`);
    return entries;
  });
}

/** "K=V,K2=V2", or a list of them, as the API's env map. */
export function parseEnv(raw: unknown, flag: string, secret = false): EnvIn {
  const env: EnvIn = {};
  for (const [n, kv] of entriesOf(raw, flag).entries()) {
    const i = kv.indexOf('=');
    if (i < 1) throw new CliError(`--${flag}: entry ${n + 1} is not KEY=value`, 'a comma starts the next entry');
    if (kv.startsWith('__proto__=')) throw new CliError(`--${flag}: entry ${n + 1} has a name no variable can have`);   // it would vanish from the map
    env[kv.slice(0, i)] = { value: kv.slice(i + 1), ...(secret ? { secret: true } : {}) };
  }
  return env;
}

export type Mounts = Record<string, { volume: string; read_only?: true; subdir?: string }>;
/** Each NAME:/mount[:ro][:subdir=/path] as the API's map of mounts. A word given twice, or against another, is refused:
 *  read either way it could mount more than was meant. */
export function appVolumes(flags: string[]): Mounts {
  const out: Mounts = {};
  for (const [n, flag] of flags.entries()) {
    const no = (why: string) => new CliError(`--volume${flags.length > 1 ? ` number ${n + 1}` : ''}: ${why}`, 'NAME:/mount[:ro][:subdir=/path]');
    const [volume = '', path = '', ...words] = flag.split(':');
    if (!VOLUME_NAME.test(volume)) throw no('it starts with the volume\'s name or id');
    if (!path.startsWith('/')) throw no('where to mount it comes after the name');
    if (Object.hasOwn(out, path)) throw no('another volume is mounted at the same place');
    let mode: string | undefined, subdir: string | undefined;
    for (const w of words) {
      if (w === 'ro' || w === 'rw') { if (mode) throw no('give ro or rw once'); mode = w; }
      else if (w.startsWith('subdir=')) { if (subdir !== undefined) throw no('give subdir once'); subdir = w.slice(7); if (!subdir) throw no('subdir needs a folder'); }
      else throw no('an app\'s mount takes ro and subdir, nothing else');
    }
    out[path] = { volume, ...(mode === 'ro' ? { read_only: true } : {}), ...(subdir ? { subdir } : {}) };
  }
  return out;
}

/** Decimal digits, or NaN for the check below to refuse: Number() reads "", 1e2 and 0x10 too. */
const digits = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/** NAME=PORT. */
function extraPort(given: string): Record<string, number> {
  const [name, port, more] = given.split('=');
  if (!name || port === undefined || more !== undefined) throw new CliError(`--extra-port ${JSON.stringify(given)}: write it as NAME=PORT, e.g. admin=9000`);
  return { [name]: digits(port) };
}

/** For an app that exists: it has its rule, so a secret nobody asked to set (the variable's) is not for it. */
export function settingsOfExisting(args: Record<string, any>, env: Record<string, string> = {}, fromFile: EnvIn = {}): Record<string, unknown> {
  const body = settingsOf(args, env, fromFile);
  if (args.access === undefined && args['access-secret'] === undefined) delete body.access_secret;
  return body;
}
/** "3": so many VMs. "1-5": the platform keeps within those by the app's CPU load, which it is to hold under `cpu` percent. */
function replicasOf(replicas: string | undefined, cpu: string | undefined): Record<string, unknown> {
  const range = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(replicas ?? '');
  if (cpu !== undefined && !range) throw new CliError('--replicas-cpu needs a range of --replicas', 'e.g. --replicas 1-5 --replicas-cpu 70');
  if (replicas === undefined) return {};
  return range ? { autoscale: { min: Number(range[1]), max: Number(range[2]), ...(cpu === undefined ? {} : { cpu: digits(cpu) }) } } : { replicas: digits(replicas) };
}
/** `replicas` as it is to be sent to this app; null: to a new one. A range without a percent keeps the one the app has, and
 *  a number given for an app whose number the platform chooses ends that: the API refuses the number alone. */
export function settleReplicas(settings: Record<string, any>, app: any): void {
  if (settings.autoscale) settings.autoscale = { cpu: app?.autoscale?.cpu ?? DEFAULT_CPU, ...settings.autoscale };
  else if (settings.replicas !== undefined && app?.autoscale) settings.autoscale = null;
}
/** The settings the flags name, and nothing else. Which flags there are is the command's to say. `env`: the variables of a
 *  platinum.toml, `fromFile`: those of --env-file, which win over them. A flag wins over both. */
export function settingsOf(args: Record<string, any>, env: Record<string, string> = {}, fromFile: EnvIn = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args.name !== undefined) body.name = args.name.trim() || null;
  if (args.port !== undefined) body.port = digits(args.port);
  if (args['health-path'] !== undefined) body.health_path = args['health-path'].trim() === 'none' ? null : `/${args['health-path'].trim().replace(/^\/+/, '')}`;   // null: none is asked
  if (args.cpu !== undefined) body.cpu = digits(args.cpu);
  if (args.ram !== undefined) body.ram_mb = digits(args.ram);
  Object.assign(body, replicasOf(args.replicas, args['replicas-cpu']));
  if (args['sleep-after'] !== undefined) body.sleep_after_minutes = digits(args['sleep-after']) || (/^0+$/.test(args['sleep-after']) ? null : NaN);   // null: always on
  const files: EnvIn = { ...Object.fromEntries(Object.entries(env).map(([k, value]) => [k, { value }])), ...fromFile };
  if (args.env || args.secret || Object.keys(files).length) body.runtime_env = { ...files, ...parseEnv(args.env, 'env'), ...parseEnv(args.secret, 'secret', true) };
  if (args['build-env']) body.build_env = parseEnv(args['build-env'], 'build-env');
  if (args['watch-path']) body.watch_paths = args['watch-path'];
  if (args.volume) body.volumes = appVolumes(args.volume);
  for (const [flag, field] of [['release-cmd', 'release_cmd'], ['start-cmd', 'start_cmd'], ['health-cmd', 'health_cmd']] as const) if (args[flag] !== undefined) body[field] = ['sh', '-c', args[flag]];
  if (args['extra-port'] !== undefined) body.ports = extraPort(args['extra-port']);
  // 0: the usual time, which the API calls null.
  for (const [flag, field] of [['start-timeout', 'start_timeout_minutes'], ['release-timeout', 'release_timeout_minutes']] as const) if (args[flag] !== undefined) body[field] = digits(args[flag]) || (/^0+$/.test(args[flag]) ? null : NaN);
  if (args.region !== undefined) body.region = args.region;
  if (args.project !== undefined) body.project_id = args.project;
  if (args.access !== undefined) body.access_mode = args.access;
  // The variable is for a rule that needs it: `--access public` and `none` leave it alone, no --access at all is refused below.
  const secret = args['access-secret'] ?? (args.access === 'public' || args.access === 'none' ? undefined : process.env.PT_APP_ACCESS_SECRET || undefined);
  if (secret !== undefined) body.access_secret = secret;
  return body;
}

const whole = (what: string, min: number, max: number) => (v: any) => (Number.isInteger(v) && v >= min && v <= max ? null : `${what} must be a whole number from ${min} to ${max}`);
const upTo = (what: string, max: number) => (v: any) => ((v ?? '').length <= max ? null : `${what} is ${v.length} characters; the most is ${max}`);
const variables = (what: string) => (env: EnvIn): string | null => {
  for (const [k, { value }] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return `${what}: a variable's name takes letters, digits and _, and does not start with a digit`;
    const long = upTo(`${what}: a variable's name`, 256)(k) ?? upTo(`${what}: a variable's value`, 64 * 1024)(value);
    if (long) return long;
  }
  return null;
};
const extraPorts = (v: Record<string, number> | null, body: Record<string, unknown>): string | null => {
  for (const [name, port] of Object.entries(v ?? {})) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return '--extra-port: its name is part of the address: lowercase letters and digits, with single hyphens between them';
    if (port === body.port) return `--extra-port: ${port} is the main port already`;
    return whole('--extra-port: the port', 1, 65535)(port);
  }
  return null;
};
/** A command for `sh -c`. null: none of its own. */
const shellLine = (what: string) => (v: string[] | null) => (v === null ? null : v[2]!.trim() ? upTo(what, 4096)(v[2]) : `${what} needs a value`);
/** Of one app, and the CPU load a range keeps it under when nobody says. */
const MAX_REPLICAS = 10, DEFAULT_CPU = 70;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const SYSTEM = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];
const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
/** Where a volume may be mounted (apps/api/src/vol/paths.ts validateGuestMountPath). */
function mountProblem(p: string): string | null {
  if (bytes(p) > 1024) return `is ${bytes(p)} bytes long; the most is 1024`;
  if (!/^(\/[^/]+)+$/.test(p) || /[\\%\u0000-\u0020\u007f]/.test(p) || p.normalize('NFC') !== p || p.split('/').some((s) => s === '.' || s === '..')) return 'is not a folder like /data';
  const system = SYSTEM.find((d) => under(p, d));
  return system ? `is in ${system}, which belongs to the system` : null;
}
/** Which folder of a volume may be mounted (vol/paths.ts normalizeVolPath): `..` may not climb out of the volume. */
function folderProblem(p: string): string | null {
  if (!p.startsWith('/')) return 'does not start with /';
  if (bytes(p) > 4096) return `is ${bytes(p)} bytes long; the most is 4096`;
  let depth = 0;
  for (const s of p.split('/')) {
    if (bytes(s) > 255) return 'has a name longer than 255 bytes';
    if (s === '..') { if (--depth < 0) return 'leaves the volume'; } else if (s && s !== '.') depth++;
  }
  return null;
}
function mounts(v: Mounts): string | null {
  const paths = Object.keys(v);
  for (const [i, p] of paths.entries()) {
    const which = `--volume${paths.length > 1 ? ` number ${i + 1}` : ''}`, bad = mountProblem(p), folder = v[p]!.subdir ? folderProblem(v[p]!.subdir!) : null;
    if (bad) return `${which}: the mount path ${bad}`;
    if (folder) return `${which}: subdir ${folder}`;
    if (paths.slice(0, i).some((q) => under(p, q) || under(q, p))) return `${which}: its mount path is inside another's, or the other way round`;
  }
  return paths.length > 64 ? 'an app can mount at most 64 volumes' : null;
}
/** `none`: the app has no address. */
export const isAccess = (mode: unknown) => mode === 'public' || mode === 'none' || isProtected(mode);
export const isProtected = (mode: unknown) => mode === 'password' || mode === 'token';
/** The API's limits (apps/api/src/api/apps.ts CreateBody, PatchBody and accessEdit, apps/env.ts, apps/access.ts), each given its value and the whole body. */
const LIMITS: Record<string, (v: any, body: Record<string, unknown>) => string | null> = {
  slug: (v) => (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(v) ? null : 'an app name is up to 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit'),
  name: upTo('the name', 128),
  port: whole('the port', 1, 65535),
  health_path: upTo('the health path', 512),
  cpu: whole('cpu', 1, 16),
  ram_mb: whole('ram', 384, 32768),
  replicas: whole('--replicas', 1, MAX_REPLICAS),
  autoscale: (v) => (v === null ? null : v.min < 1 || v.max > MAX_REPLICAS || v.min > v.max ? `--replicas takes a range from 1 to ${MAX_REPLICAS}, the smaller number first` : whole('--replicas-cpu', 10, 90)(v.cpu ?? DEFAULT_CPU)),
  sleep_after_minutes: (v) => (v === null ? null : whole('--sleep-after', 0, 1440)(v)),
  watch_paths: (v: string[]) => (v.length > 20 ? `--watch-path: at most 20, and these are ${v.length}` : v.map(upTo('a --watch-path', 200)).find(Boolean) ?? null),
  start_timeout_minutes: (v) => (v === null ? null : whole('--start-timeout', 0, 15)(v)),
  release_timeout_minutes: (v) => (v === null ? null : whole('--release-timeout', 0, 30)(v)),
  region: upTo('the region', 64),
  release_cmd: shellLine('--release-cmd'), start_cmd: shellLine('--start-cmd'), ports: extraPorts, health_cmd: shellLine('--health-cmd'),
  runtime_env: variables('runtime variables'), build_env: variables('build variables'), volumes: mounts,
  access_mode: (v, body) => (!isAccess(v) ? '--access is public, password, token or none'
    : isProtected(v) && body.access_secret === undefined ? `--access ${v} needs the ${v}: give --access-secret, or set PT_APP_ACCESS_SECRET` : null),
  // Refused, never dropped: without a rule that uses it, the app would be created open to anyone.
  access_secret: (v, body) => (!isProtected(body.access_mode) ? '--access-secret, or PT_APP_ACCESS_SECRET, needs --access password or --access token; to leave the app open to anyone, give --access public alone, and to nobody, --access none'
    : v.length < 8 || v.length > 512 ? `the ${body.access_mode} must be 8 to 512 characters`
    : body.access_mode === 'token' && !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(v) ? 'a token is sent in a request header: use printable ASCII, with no space at either end' : null),
  source: (v) => upTo('the Dockerfile\'s path', 256)(v.dockerfile),
};
/** The body, once every setting in it is one the API takes. Call it with what will be sent, before anything is uploaded.
 *  `at` says where a setting was written, when that is a line of a file. */
export function checkSettings<T extends Record<string, unknown>>(body: T, at: (setting: string) => string = () => ''): T {
  for (const [k, v] of Object.entries(body)) {
    const bad = LIMITS[k]?.(v, body);
    if (bad) throw new CliError(at(k) + bad);
  }
  return body;
}

/** A health path is asked on a port, and an app that is made with neither an address nor a port has none to ask it on. The API says so too, but only once a folder is uploaded. */
export function pathNeedsPort(body: Record<string, unknown>, at = '--health-path: '): void {
  if (body.port === undefined && typeof body.health_path === 'string') throw new CliError(`${at}which port does the app answer it on?`, 'give --port 3000, or leave the health path out: the app is then well while its program runs');
}

const camel = (k: string) => k.replace(/_(\w)/g, (_, c) => c.toUpperCase());
/**
 * What of `settings` the app (as GET answers it) does not have yet: the edit that gives it that and leaves everything
 * else, and the names of what it changes. A secret cannot be compared, so one that is given is always set.
 */
export function changesTo(app: Record<string, any>, settings: Record<string, unknown>): { edit: Record<string, unknown>; names: string[] } {
  const edit: Record<string, unknown> = {}, names: string[] = [];
  for (const [k, v] of Object.entries(settings)) {
    if (k === 'runtime_env' || k === 'build_env') {
      const was: Record<string, { secret: boolean; value?: string }> = app[k] ?? {};
      const changed = Object.entries(v as EnvIn).filter(([n, x]) => !Object.hasOwn(was, n) || x.secret || was[n]!.secret || was[n]!.value !== x.value);
      if (!changed.length) continue;
      // merge keeps the rest. A control plane from before it replaces instead, and keeps what is named.
      edit.env_mode = 'merge';
      edit[k] = { ...Object.fromEntries(Object.keys(was).map((n) => [n, { keep: true }])), ...Object.fromEntries(changed) };
      names.push(...changed.map(([n]) => (k === 'build_env' ? `${n} (build)` : n)));
    } else if (!isDeepStrictEqual(app[k] ?? app[camel(k)] ?? null, v)) {
      edit[k] = v;
      if (k !== 'access_secret') names.push(k === 'ram_mb' ? 'ram' : k === 'access_mode' ? 'access' : k === 'autoscale' ? 'replicas' : k);
      else if (!names.includes('access')) names.push('access secret');
    }
  }
  return { edit, names: [...new Set(names)] };
}
