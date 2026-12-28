// An app's settings as the API takes them: read from the flags of `pt app create`, `set` and a folder's deploy, with what its
// platinum.toml says (appConfig.ts), and checked in one place as they will be sent, after every default, inferred
// value and normalization.
// No message repeats a value (flags.ts says why).
import { isDeepStrictEqual } from 'node:util';
import { CliError, type Ctx } from '../context';
import { readSecretValue } from './secret';
import { VOLUME_NAME } from './volume';

type EnvIn = Record<string, { value: string; secret?: boolean }>;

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

export const ENV_ARGS = {
  set: { type: 'string', repeatable: true, description: '"K=V,K2=V2". Repeatable' },
  secret: { type: 'string', repeatable: true, description: 'A secret (never shown again): KEY asks for its value, or reads it from a pipe. Or "K=V,K2=V2". Repeatable' },
  unset: { type: 'string', repeatable: true, description: '"K,K2". Repeatable' },
} as const;
/** What those flags change, as the API's edit of a map of variables; null: nothing. `command` is how to pipe a secret to it. */
export async function envEdit(ctx: Ctx, args: Record<string, any>, command: string): Promise<Record<string, { value: string; secret?: boolean } | null> | null> {
  // Read before the API is asked: what is mistyped changes nothing.
  const secrets: string[] = args.secret ?? [], toRead = entriesOf(secrets.filter((s) => !s.includes('=')), 'secret');
  const set = parseEnv(args.set, 'set'), secret = parseEnv(secrets.filter((s) => s.includes('=')), 'secret', true);
  const gone = Object.fromEntries(entriesOf(args.unset, 'unset').map((k) => [k, null]));
  if (toRead.length > 1) throw new CliError('--secret: only one value can be read at a time', 'run the command once for each KEY');
  for (const key of toRead) {
    checkSettings({ runtime_env: parseEnv(`${key}=`, 'secret') });   // its name, before its value is asked for
    if ([set, secret, gone].some((named) => Object.hasOwn(named, key))) throw new CliError('--secret: the variable to read a value for is named twice', 'name it once');
    secret[key] = { value: await readSecretValue(ctx, command), secret: true };
    checkSettings({ runtime_env: secret });
  }
  return args.set || args.secret || args.unset ? { ...set, ...secret, ...gone } : null;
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

/** For an app that exists: it has its rule, so a secret nobody asked to set (the variable's) is not for it. */
export function settingsOfExisting(args: Record<string, any>, env: Record<string, string> = {}): Record<string, unknown> {
  const body = settingsOf(args, env);
  if (args.access === undefined && args['access-secret'] === undefined) delete body.access_secret;
  return body;
}
/** The settings the flags name, and nothing else. Which flags there are is the command's to say. `env`: a file's variables; a flag wins. */
export function settingsOf(args: Record<string, any>, env: Record<string, string> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args.name !== undefined) body.name = args.name.trim() || null;
  if (args.port !== undefined) body.port = digits(args.port);
  if (args['health-path'] !== undefined) body.health_path = `/${args['health-path'].trim().replace(/^\/+/, '')}`;
  if (args.cpu !== undefined) body.cpu = digits(args.cpu);
  if (args.ram !== undefined) body.ram_mb = digits(args.ram);
  if (args['sleep-after'] !== undefined) body.sleep_after_minutes = digits(args['sleep-after']) || (/^0+$/.test(args['sleep-after']) ? null : NaN);   // null: always on
  const plain = Object.fromEntries(Object.entries(env).map(([k, value]) => [k, { value }]));
  if (args.env || args.secret || Object.keys(env).length) body.runtime_env = { ...plain, ...parseEnv(args.env, 'env'), ...parseEnv(args.secret, 'secret', true) };
  if (args['build-env']) body.build_env = parseEnv(args['build-env'], 'build-env');
  if (args.volume) body.volumes = appVolumes(args.volume);
  for (const [flag, field] of [['release-cmd', 'release_cmd'], ['start-cmd', 'start_cmd']] as const) if (args[flag] !== undefined) body[field] = ['sh', '-c', args[flag]];
  if (args.region !== undefined) body.region = args.region;
  if (args.project !== undefined) body.project_id = args.project;
  if (args.access !== undefined) body.access_mode = args.access;
  // The variable is for a rule that needs it: `--access public` leaves it alone, no --access at all is refused below.
  const secret = args['access-secret'] ?? (args.access === 'public' ? undefined : process.env.PT_APP_ACCESS_SECRET || undefined);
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
/** A command for `sh -c`. null: none of its own. */
const shellLine = (what: string) => (v: string[] | null) => (v === null ? null : v[2]!.trim() ? upTo(what, 4096)(v[2]) : `${what} needs a value`);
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
export const isProtected = (mode: unknown) => mode === 'password' || mode === 'token';
/** The API's limits (apps/api/src/api/apps.ts CreateBody, PatchBody and accessEdit, apps/env.ts, apps/access.ts), each given its value and the whole body. */
const LIMITS: Record<string, (v: any, body: Record<string, unknown>) => string | null> = {
  slug: (v) => (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(v) ? null : 'an app name is up to 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit'),
  name: upTo('the name', 128),
  port: whole('the port', 1, 65535),
  health_path: upTo('the health path', 512),
  cpu: whole('cpu', 1, 16),
  ram_mb: whole('ram', 384, 32768),
  sleep_after_minutes: (v) => (v === null ? null : whole('--sleep-after', 0, 1440)(v)),
  region: upTo('the region', 64),
  release_cmd: shellLine('--release-cmd'), start_cmd: shellLine('--start-cmd'),
  runtime_env: variables('runtime variables'), build_env: variables('build variables'), volumes: mounts,
  access_mode: (v, body) => (v !== 'public' && !isProtected(v) ? '--access is public, password or token'
    : isProtected(v) && body.access_secret === undefined ? `--access ${v} needs the ${v}: give --access-secret, or set PT_APP_ACCESS_SECRET` : null),
  // Refused, never dropped: without a rule that uses it, the app would be created open to anyone.
  access_secret: (v, body) => (!isProtected(body.access_mode) ? '--access-secret, or PT_APP_ACCESS_SECRET, needs --access password or --access token; to leave the app open to anyone, give --access public alone'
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
      if (k !== 'access_secret') names.push(k === 'ram_mb' ? 'ram' : k === 'access_mode' ? 'access' : k);
      else if (!names.includes('access')) names.push('access secret');
    }
  }
  return { edit, names };
}
