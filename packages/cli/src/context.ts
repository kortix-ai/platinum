// Turn the global flags/env/config into one resolved run context that every
// command receives. Also the home of CliError — a user-facing error carrying an
// actionable hint (main.ts prints message + hint and exits non-zero).
import { resolveSettings } from './config';
import { envToken, getToken, storedToken } from './auth';
import { makeClient, type Client } from './client';

export class CliError extends Error {
  constructor(message: string, public hint?: string) { super(message); this.name = 'CliError'; }
}

export interface GlobalArgs {
  profile?: string;
  'api-url'?: string;
  output?: string;
  quiet?: boolean;
  'no-input'?: boolean;
  debug?: boolean;
}

// Extract the global flags out of a citty-parsed args object.
export function pickGlobalFrom(a: Record<string, unknown>): GlobalArgs {
  return {
    profile: a.profile as string | undefined,
    'api-url': a['api-url'] as string | undefined,
    output: a.output as string | undefined,
    quiet: a.quiet as boolean | undefined,
    // citty reads --no-input as input: false and never sets 'no-input' (see util.ts noFlag).
    'no-input': (a['no-input'] === true || a.input === false) || undefined,
    debug: a.debug as boolean | undefined,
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
  const token = getToken(s.profile);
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
