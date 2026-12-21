// An app's settings as the API takes them: read from the flags of `pt app create`, `set` and a folder's first deploy,
// and checked in one place as they will be sent, after every default, inferred value and normalization.
// No message repeats a value (flags.ts says why).
import { CliError } from '../context';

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

/** Decimal digits, or NaN for the check below to refuse: Number() reads "", 1e2 and 0x10 too. */
const digits = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/** The settings the flags name, and nothing else. Which flags there are is the command's to say. */
export function settingsOf(args: Record<string, any>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args.name !== undefined) body.name = args.name.trim() || null;
  if (args.port !== undefined) body.port = digits(args.port);
  if (args['health-path'] !== undefined) body.health_path = `/${args['health-path'].trim().replace(/^\/+/, '')}`;
  if (args.cpu !== undefined) body.cpu = digits(args.cpu);
  if (args.ram !== undefined) body.ram_mb = digits(args.ram);
  if (args['sleep-after'] !== undefined) body.sleep_after_minutes = digits(args['sleep-after']) || (/^0+$/.test(args['sleep-after']) ? null : NaN);   // null: always on
  if (args.env || args.secret) body.runtime_env = { ...parseEnv(args.env, 'env'), ...parseEnv(args.secret, 'secret', true) };
  if (args['build-env']) body.build_env = parseEnv(args['build-env'], 'build-env');
  if (args.region !== undefined) body.region = args.region;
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
/** The API's limits (apps/api/src/api/apps.ts CreateBody and PatchBody, apps/env.ts). */
const LIMITS: Record<string, (v: any) => string | null> = {
  slug: (v) => (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(v) ? null : 'an app name is up to 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit'),
  name: upTo('the name', 128),
  port: whole('the port', 1, 65535),
  health_path: upTo('the health path', 512),
  cpu: whole('--cpu', 1, 16),
  ram_mb: whole('--ram', 128, 32768),
  sleep_after_minutes: (v) => (v === null ? null : whole('--sleep-after', 0, 1440)(v)),
  region: upTo('the region', 64),
  runtime_env: variables('--env or --secret'), build_env: variables('--build-env'),
  source: (v) => upTo('the Dockerfile\'s path', 256)(v.dockerfile),
};
/** The body, once every setting in it is one the API takes. Call it with what will be sent, before anything is uploaded. */
export function checkSettings<T extends Record<string, unknown>>(body: T): T {
  for (const [k, v] of Object.entries(body)) {
    const bad = LIMITS[k]?.(v);
    if (bad) throw new CliError(bad);
  }
  return body;
}
