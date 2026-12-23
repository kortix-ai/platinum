// Shared command plumbing: the global flag set spread into every leaf command,
// a ctx-resolving `handler` wrapper, uniform error rendering, a tiny dependency-
// free spinner, and readline prompts.
import { createInterface } from 'node:readline';
import { defineCommand, type CommandDef } from 'citty';
import { Platinum, PlatinumError } from '@platinum-dev/sdk';
import { CliError, resolveCtx, pickGlobalFrom, type Ctx } from './context';
import { ApiError } from './client';
import { getToken } from './auth';
import { resolveSettings } from './config';
import { readCommand, type Typed } from './flags';
import { paint } from './output';
import { VERSION } from './version';

// citty arg definitions shared by all commands (spread with ...GLOBAL_ARGS).
export const GLOBAL_ARGS = {
  profile: { type: 'string', description: 'Named profile to use' },
  'api-url': { type: 'string', description: 'Override the API base URL' },
  output: { type: 'string', alias: 'o', description: 'Output: table | json | yaml' },
  quiet: { type: 'boolean', alias: 'q', description: 'Minimal output' },
  'no-input': { type: 'boolean', description: 'Never prompt (CI)' },
  debug: { type: 'boolean', description: 'Log HTTP to stderr' },
} as const;

const STABLE_RESOURCE_ID = /^[A-Za-z0-9_-]+$/;
const PORCELAIN_RESOURCE_ARGS = ['id', 'snapshot', 'delivery', 'sandbox'] as const;

/** Validate an opaque API resource id before it is interpolated into a route. */
/** Whether a `--no-<name>` flag was given. citty reads `--no-x` as `x: false`
 *  and never sets `'no-x'`, so a flag read only as `args['no-x']` was silently
 *  ignored: `pt sandbox network <id> --no-internet` sent an empty policy and
 *  left the sandbox open (prod, 2026-11-16). */
export function noFlag(args: Record<string, unknown>, name: string): boolean {
  return args[`no-${name}`] === true || args[name] === false;
}

export function resourceIdSegment(value: unknown, label = 'resource id'): string {
  const id = String(value ?? '');
  if (id.length < 1 || id.length > 128 || !STABLE_RESOURCE_ID.test(id)) {
    throw new CliError(`${label} must be 1-128 characters using only letters, numbers, underscore, or hyphen`);
  }
  return id;
}

export function portSegment(value: unknown): string {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new CliError('port must be an integer from 1 through 65535');
  }
  return String(port);
}

export function validatePorcelainResourceArgs(args: Record<string, unknown>): void {
  for (const key of PORCELAIN_RESOURCE_ARGS) {
    if (args[key] !== undefined) resourceIdSegment(args[key], key.replaceAll('-', ' ') + ' id');
  }
}

export function fail(e: unknown): never {
  if ((e as NodeJS.ErrnoException)?.code === 'EPIPE') process.exit(0);   // the pipe reader left; nothing to report
  if (e instanceof CliError) {
    process.stderr.write(paint.red('✗ ') + e.message + '\n');
    if (e.hint) process.stderr.write('  ' + paint.dim('→ ' + e.hint) + '\n');
  } else if (e instanceof ApiError) {
    // A feature-gated namespace 404s wholesale when the feature is off — turn
    // that into a clear message instead of a bare "no such route".
    const gated = e.status === 404 && /no such route/i.test(e.message) && /^\/v1\/(apps)\b/.exec(e.path || '');
    if (gated) {
      process.stderr.write(paint.red('✗ ') + `the ${gated[1]} feature isn't enabled for this organization\n`);
      process.stderr.write('  ' + paint.dim('→ it is turned on per organization: ask for it to be turned on for yours') + '\n');
      process.exit(1);
    }
    process.stderr.write(paint.red(`✗ (${e.status}) `) + e.message + (e.code ? ' ' + paint.dim(`[${e.code}]`) : '') + '\n');
  } else {
    process.stderr.write(paint.red('✗ ') + ((e as any)?.message ?? String(e)) + '\n');
  }
  process.exit(1);
}

// Wrap a command body: resolve the run context (auth optional) + funnel every
// throw through fail() so errors are consistent + exit non-zero.
export function handler(
  fn: (ctx: Ctx, args: any) => unknown | Promise<unknown>,
  opts: { auth?: boolean; resourceIds?: boolean } = {},
) {
  return async (c: { args: any }) => {
    try {
      if (opts.resourceIds !== false) validatePorcelainResourceArgs(c.args);
      const ctx = resolveCtx(pickGlobalFrom(c.args), opts.auth !== false);
      await fn(ctx, c.args);
    } catch (e) { fail(e); }
  };
}

// ── groups whose command lines are read strictly (flags.ts) ─────────────────

/** Group `name` in the list of `pt`'s commands, and no more than that. citty reads the other commands' lines, and must
 *  never run one of these: a line that readStrict did not take to be the group's is refused here, whatever it says. */
export const listingOf = (name: string, group: CommandDef<any>) => defineCommand({
  meta: group.meta,
  run() { throw new CliError(`this pt ${name} line could not be read`, `write it as pt ${name} COMMAND …; see pt ${name} --help`); },
});

const FORMATS = ['table', 'json', 'yaml'];
/** The command of group `name` a line names, ready to run; null when the line is for another command. */
export function readStrict(words: string[], name: string, group: CommandDef<any>, others: string[]): Typed | null {
  const t = readCommand(words, name, group, others, GLOBAL_ARGS);
  if (!t?.args) return t;
  const { profile, output } = resolveSettings({ profile: t.args.profile, output: t.args.output });
  if (!FORMATS.includes(output)) throw new CliError(`${t.args.output ? '--output' : 'the default output'} is not table, json or yaml`, t.args.output ? undefined : 'it comes from PLATINUM_OUTPUT or the profile');
  if (!getToken(profile)) throw new CliError(`not authenticated${t.args.profile ? ' for the profile given with --profile' : ''}`, 'run `pt login` to sign in, or set PLATINUM_API_KEY');
  return t;
}

// Minimal spinner (no dep). No-ops when stderr isn't a TTY so CI logs stay clean.
export function spinner(text: string) {
  if (!process.stderr.isTTY || process.env.NO_COLOR) {
    process.stderr.write(text + '…\n');
    return { update() {}, stop(_final?: string) {} };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0, label = text;
  const iv = setInterval(() => process.stderr.write(`\r${paint.cyan(frames[i = (i + 1) % frames.length])} ${label} `), 80);
  return {
    update(s: string) { label = s; },
    stop(final?: string) { clearInterval(iv); process.stderr.write('\r\x1b[K' + (final ? final + '\n' : '')); },
  };
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await new Promise<string>((res) => rl.question(question, res))).trim(); }
  finally { rl.close(); }
}

// Prompt for a value WITHOUT echoing it. Raw-mode keypress reader rather than
// readline: readline echoes, and the usual workaround overrides a private node
// internal (`_writeToOutput`) that no runtime guarantees. Prompt and newline go
// to stderr so `pt … > file` never captures them.
// The echo goes off BEFORE the question is written, or what is typed the moment
// it appears still shows; and it comes back on every way out.
export async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void; isRaw?: boolean };
  const hide = (on: boolean) => { try { stdin.setRawMode?.(on); } catch { /* not a TTY, or not any more */ } };
  let buf = '';
  return await new Promise<string>((resolve, reject) => {
    const finish = (fn: () => void) => {
      hide(false);
      stdin.pause();
      stdin.removeListener('data', onData).removeListener('error', onError).removeListener('end', onEnd);
      process.stderr.write('\n');
      fn();
    };
    const onError = (e: Error) => finish(() => reject(e));
    const onEnd = () => finish(() => reject(new CliError('cancelled')));               // the terminal went away
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      // The first line of a pasted key is not the key.
      if (/[\r\n]+[^\r\n]/.test(text)) return finish(() => reject(new CliError('that is more than one line, so none of it was used', 'pipe a value of several lines instead')));
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') return finish(() => resolve(buf));
        if (ch === '\u0004') return finish(() => resolve(buf));                      // Ctrl-D
        if (ch === '\u0003') return finish(() => reject(new CliError('cancelled'))); // Ctrl-C
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }   // backspace
        if (ch < ' ') continue;                                                       // other control keys
        buf += ch;
      }
    };
    hide(true);
    if (!stdin.isRaw) return reject(new CliError('this terminal cannot hide what is typed, so nothing was asked', 'pipe the value instead'));
    try {
      process.stderr.write(question);
      stdin.on('data', onData).on('error', onError).on('end', onEnd);
      stdin.resume();
    } catch (e) { onError(e as Error); }
  });
}

export async function confirm(question: string, def = false): Promise<boolean> {
  const a = (await ask(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  return a === '' ? def : a === 'y' || a === 'yes';
}

/** A `--ttl` value in seconds: a bare number of seconds, or a number with an
 *  s/m/h/d unit (`90s`, `30m`, `1h`, `1d`). The API takes 60..86400. */
export function parseTtl(raw: unknown, flag = '--ttl'): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(String(raw ?? ''));
  if (!m) throw new CliError(`${flag} must be seconds or a duration like 90s, 30m, 1h, 1d`);
  const secs = Math.round(Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86_400 } as Record<string, number>)[m[2].toLowerCase()]);
  if (secs < 60 || secs > 86_400) throw new CliError(`${flag} must be between 1m and 24h (60-86400 seconds)`);
  return secs;
}

// non-error status line to stderr, silenced by --quiet
export function note(ctx: Ctx, msg: string): void {
  if (!ctx.quiet) process.stderr.write(msg + '\n');
}

// ── going through the SDK instead of the raw HTTP client ────────────────────
//
// Credential-adjacent commands route through @platinum-dev/sdk (the CLI bundles
// it — see tsup.config.ts `noExternal`) rather than ctx.client, because the SDK
// projects every secrets response onto known metadata fields. That gives ONE
// implementation of "a value never comes back out", shared by both clients: a
// command built this way cannot print a credential even if something upstream
// starts returning one. `pt api` is still there for whoever wants the raw body.

/** SDK client for this run context, tagged with the CLI's user-agent so these
 *  calls are still attributable server-side. */
export function sdk(ctx: Ctx): Platinum {
  const tagged: typeof fetch = (url: any, init: any = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'user-agent': `platinum-cli/${VERSION}` } });
  return new Platinum({ url: ctx.apiUrl, token: ctx.token, fetch: tagged });
}

/** Re-shape an HTTP failure from the SDK into the CLI's ApiError, so these
 *  commands print the same `✗ (403) message [code]` line as every other
 *  command. Client-side refusals (status 0 — e.g. a wildcard host) pass
 *  through untouched and print as a plain message. */
export async function viaSdk<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PlatinumError && e.status > 0) {
      const body = e.body as { error?: string; message?: string } | undefined;
      throw new ApiError(e.status, String(body?.error ?? body?.message ?? e.message), e.code, e.body);
    }
    throw e;
  }
}
