// Turn the global flags/env/config into one resolved run context that every
// command receives. Also the home of CliError — a user-facing error carrying an
// actionable hint (main.ts prints message + hint and exits non-zero).
import { resolveSettings } from './config';
import { envToken, getToken, storedToken } from './auth';
import { makeClient, type Client } from './client';

export class CliError extends Error {
  constructor(message: string, public hint?: string, public exitCode = 1) { super(message); this.name = 'CliError'; }
}

export interface GlobalArgs {
  profile?: string;
  'api-url'?: string;
  output?: string;
  quiet?: boolean;
  'no-input'?: boolean;
  debug?: boolean;
}

/** citty reads a flag given more than once as a list, which no reader of a global flag expects: a list of profiles names
 *  no profile, and its settings were dropped. The same value again (a wrapper and its caller both pass it) is that value,
 *  put back into `a` for the commands that read the flag there; different values are refused. As in flags.ts,
 *  only an on/off flag has a --no- form (`false`), and after --no-x, --x is a change of mind: the last one counts. */
function once(a: Record<string, unknown>, name: string, onOff = false): unknown {
  const v = a[name], camel = name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  const given = [v, ...(camel !== name && a[camel] !== undefined ? [a[camel]] : [])].flat();   // --apiUrl is read as --api-url
  if (!onOff && given.includes(false)) throw new CliError(`unknown flag --no-${name}`, 'see --help');
  while (given[0] === false && given.length > 1) given.shift();
  if (given.some((x) => x !== given[0])) throw new CliError(`--${name} was given more than once, with different values`, `give --${name} once`);
  return Array.isArray(v) ? (a[name] = given[0]) : v;
}

// Extract the global flags out of a citty-parsed args object.
export function pickGlobalFrom(a: Record<string, unknown>): GlobalArgs {
  return {
    profile: once(a, 'profile') as string | undefined,
    'api-url': once(a, 'api-url') as string | undefined,
    output: once(a, 'output') as string | undefined,
    quiet: once(a, 'quiet', true) as boolean | undefined,
    // citty reads --no-input as input: false and never sets 'no-input' (see util.ts noFlag).
    'no-input': (a['no-input'] === true || a.input === false) || undefined,
    debug: once(a, 'debug', true) as boolean | undefined,
  };
}

export interface Ctx {
  client: Client;
  apiUrl: string;
  webUrl: string;
  region?: string;
  output: string;
  profile: string;
  token: string;
  quiet: boolean;
  noInput: boolean;
  debug: boolean;
}

/** Refuse to act when --profile names a profile with a key of its own and the environment holds another one: the
 *  environment's would be used, in what can be another organization. Only for the flag: PLATINUM_PROFILE is a default. */
export function refuseOtherKey(profileFlag: string | undefined): void {
  const env = envToken(), stored = profileFlag ? storedToken(profileFlag) : undefined;
  if (!env || !stored || stored === env.token.trim()) return;
  throw new CliError(`--profile ${profileFlag} has its own stored key, and ${env.name} holds a different one`,
    `unset ${env.name} to use the profile's key, or drop --profile to use the key in ${env.name}`);
}

// requireAuth=false for commands that don't need a key (configure, completion).
export function resolveCtx(g: GlobalArgs, requireAuth = true): Ctx {
  const s = resolveSettings({ profile: g.profile, apiUrl: g['api-url'], output: g.output });
  if (requireAuth) refuseOtherKey(g.profile);
  let token: string | undefined;
  try { token = getToken(s.profile); } catch (e) { if (requireAuth) throw e; }   // no key needed: unreadable ones are no obstacle
  if (requireAuth && !token) {
    throw new CliError(
      `not authenticated${s.profile !== 'default' ? ` for profile "${s.profile}"` : ''}`,
      'run `pt login` to sign in, or set PLATINUM_API_KEY',
    );
  }
  return {
    client: makeClient({ apiUrl: s.apiUrl, token, debug: g.debug }),
    apiUrl: s.apiUrl,
    webUrl: s.webUrl,
    region: s.region,
    output: s.output,
    profile: s.profile,
    token: token ?? '',
    quiet: !!g.quiet,
    noInput: !!g['no-input'],
    debug: !!g.debug,
  };
}

// Non-interactive guard used by prompts.
export function assertInteractive(ctx: Ctx, what: string): void {
  if (ctx.noInput || !process.stdin.isTTY) {
    throw new CliError(`${what} requires interactive input`, 'pass the value as a flag, or omit --no-input in a TTY');
  }
}
