// Shared command plumbing: the global flag set spread into every leaf command,
// a ctx-resolving `handler` wrapper, uniform error rendering, a tiny dependency-
// free spinner, and readline prompts.
import { createInterface } from 'node:readline';
import { CliError, resolveCtx, pickGlobalFrom, type Ctx } from './context';
import { ApiError } from './client';
import { paint } from './output';

// citty arg definitions shared by all commands (spread with ...GLOBAL_ARGS).
export const GLOBAL_ARGS = {
  profile: { type: 'string', description: 'Named profile to use' },
  'api-url': { type: 'string', description: 'Override the API base URL' },
  output: { type: 'string', alias: 'o', description: 'Output: table | json | yaml' },
  quiet: { type: 'boolean', alias: 'q', description: 'Minimal output' },
  'no-input': { type: 'boolean', description: 'Never prompt (CI)' },
  debug: { type: 'boolean', description: 'Log HTTP to stderr' },
} as const;

export function fail(e: unknown): never {
  if (e instanceof CliError) {
    process.stderr.write(paint.red('✗ ') + e.message + '\n');
    if (e.hint) process.stderr.write('  ' + paint.dim('→ ' + e.hint) + '\n');
  } else if (e instanceof ApiError) {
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
  opts: { auth?: boolean } = {},
) {
  return async (c: { args: any }) => {
    try {
      const ctx = resolveCtx(pickGlobalFrom(c.args), opts.auth !== false);
      await fn(ctx, c.args);
    } catch (e) { fail(e); }
  };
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

export async function confirm(question: string, def = false): Promise<boolean> {
  const a = (await ask(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  return a === '' ? def : a === 'y' || a === 'yes';
}

// non-error status line to stderr, silenced by --quiet
export function note(ctx: Ctx, msg: string): void {
  if (!ctx.quiet) process.stderr.write(msg + '\n');
}
