#!/usr/bin/env node
// pt — the Platinum CLI. citty gives fast startup + auto-generated usage; each
// command resolves its run-context (profile/auth/output) via handler() and
// funnels errors through fail() for consistent, actionable messages.
//
// We drive citty's runCommand ourselves instead of runMain: runMain treats a
// bare `pt` (or bare namespace like `pt sandbox`) as a red "No command
// specified." error, and it can't suggest fixes for typos. Here: bare/--help
// → usage + examples, exit 0; unknown command → did-you-mean, exit 1.
import { runCommand, showUsage, defineCommand, type CommandDef } from 'citty';
import { VERSION } from './version';
import { updateCheck } from './update';
import { fail } from './util';
import { CliError } from './context';
import { paint } from './output';
import { initCommand } from './commands/init';
import { loginCommand, logoutCommand } from './commands/login';
import { configureCommand } from './commands/configure';
import { configCommand } from './commands/config';
import { whoamiCommand } from './commands/whoami';
import { sandboxCommand, shellCommand } from './commands/sandbox';
import { volumeCommand, STDIO_OPERAND } from './commands/volume';
import { templateCommand } from './commands/template';
import { workerCommand } from './commands/worker';
import { regionsCommand } from './commands/regions';
import { appCommand } from './commands/app';
import { keyCommand } from './commands/key';
import { secretCommand } from './commands/secret';
import { webhookCommand } from './commands/webhook';
import { billingCommand } from './commands/billing';
import { auditCommand } from './commands/audit';
import { apiCommand } from './commands/api';
import { mcpCommand } from './commands/mcp';
import { openCommand } from './commands/open';
import { completionCommand } from './commands/completion';
import { updateCommand } from './commands/update';
import { boxCommand } from './commands/box';
import { localCommand } from './commands/box/link/local';

const main = defineCommand({
  meta: { name: 'pt', version: VERSION, description: 'Platinum — sandboxes, templates & apps from your terminal.' },
  subCommands: {
    init: initCommand,
    login: loginCommand,
    logout: logoutCommand,
    configure: configureCommand,
    config: configCommand,
    whoami: whoamiCommand,
    box: boxCommand,
    local: localCommand,
    sandbox: sandboxCommand,
    shell: shellCommand,
    vol: volumeCommand,
    volume: volumeCommand,
    template: templateCommand,
    worker: workerCommand,
    regions: regionsCommand,
    app: appCommand,
    key: keyCommand,
    secret: secretCommand,
    webhook: webhookCommand,
    billing: billingCommand,
    audit: auditCommand,
    api: apiCommand,
    mcp: mcpCommand,
    open: openCommand,
    completion: completionCommand,
    update: updateCommand,
    upgrade: updateCommand,
  },
});

// Global flags may be typed before the subcommand (git/docker/gh style), but
// citty only binds them on the leaf command. Hoist any leading global flags to
// the end of argv — after the whole subcommand chain — so the leaf parses them.
const VALUE_FLAGS = new Set(['--profile', '--api-url', '--output', '-o']);
function hoistGlobalFlags(argv: string[]): string[] {
  const lead: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--' || !a.startsWith('-')) break;   // `--` or the first bare token (the subcommand)
    lead.push(a); i++;
    if (VALUE_FLAGS.has(a) && i < argv.length && !argv[i].startsWith('-')) { lead.push(argv[i]); i++; }
  }
  if (!lead.length || i >= argv.length) return argv;   // nothing leading, or root-level `--help`/`--version`
  return [...argv.slice(i), ...lead];
}

// Shown after the auto-generated usage, keyed by command path.
const EXAMPLES: Record<string, [string, string][]> = {
  'pt': [
    ['ptxp', 'the Platinum Experience: move your development onto a cloud box'],
    ['pt init', 'authenticate + print next steps'],
    ['pt sandbox create', "create a sandbox (auto-picks a ready template), wait until running"],
    ["pt sandbox exec <id> 'echo hi'", 'run a command inside it'],
    ['pt sandbox list -o json', 'machine-readable output for scripting'],
    ['pt api /v1/sandboxes', 'authenticated call to any API endpoint'],
  ],
  'pt box': [
    ['ptxp', 'onboarding: agents, logins, configs and repos onto your box'],
    ['ptxp attach', 'this terminal, on your box'],
    ['ptxp fork main exp', 'a second box with the same home, instantly'],
    ['ptxp scale 5', 'five forks of main'],
    ['ptxp resize main --cpu 8 --ram 16384', 'a bigger box'],
    ['ptxp local cp mac:~/Downloads/a.csv .', 'on a box: a file from your computer'],
    ['ptxp doctor', 'check everything you moved works'],
  ],
  'pt sandbox': [
    ['pt sandbox create', 'create + wait until running (--no-wait to return at once)'],
    ["pt sandbox exec <id> 'uname -a'", 'run a shell command inside'],
    ['pt sandbox expose <id> 8080', "expose a port, print its public URL"],
    ['pt sandbox expose <id> 25565 --tcp', "expose a raw TCP port, print host:port"],
    ['pt sandbox cp ./app.py <id>:/workspace/', 'copy files in (or out: <id>:/path ./local)'],
    ['pt sandbox fork <id>', 'fork a running sandbox (snapshot + restore)'],
  ],
  'pt vol': [
    ['pt vol cp -r ./dataset data:/dataset', 'upload a tree (creates `data`; only missing blocks are sent)'],
    ['pt vol cp data:/out/report.pdf .', 'download a file'],
    ['pt vol ls data:/ -r', 'list everything'],
    ['pt vol log data', 'commit history; then `pt vol restore data <ref>` or `pt vol fork data new`'],
    ['pt sandbox create -v data:/data -v ref:/ref:ro', 'mount volumes into a new sandbox'],
    ['pt vol commit /data', 'inside a sandbox: commit now, return once durable'],
  ],
  'pt template': [
    ['pt template build my-tpl --image ubuntu:24.04 --wait', 'build from a container image'],
    ['pt template build my-tpl --repo https://github.com/me/app --wait', 'build from a git repo (Dockerfile)'],
    ['pt template list', 'see what you can `pt sandbox create -t`'],
  ],
  'pt app': [
    ['pt app create my-app --image ghcr.io/me/app:latest --port 8080', 'create an on-demand app'],
    ['pt app logs my-app', 'tail recent logs'],
    ['pt app rollback my-app', 'roll back to the previous release'],
  ],
  'pt key': [
    ['pt key create --name ci --scope sandboxes:read --expires-in 30', 'mint a scoped key (shown once)'],
    ['pt key scopes', 'list available scopes + presets'],
  ],
  'pt secret': [
    ['printf %s "$KEY" | pt secret create search-api --allow api.example.com --header authorization', 'store a credential (value on stdin, never a flag)'],
    ['pt secret bind search-api --sandbox <id> --env-name SEARCH_API', 'let one sandbox spend it'],
    ['pt secret rotate <sec_id>', 'new value, same bindings — no sandbox is recreated'],
    ['pt secret update <sec_id> --allow api.example.com,files.example.com', 'edit name/description/routing (never the value)'],
  ],
  'pt webhook': [
    ['pt webhook create --url https://example.com/hook', 'add an endpoint (secret shown once)'],
    ['pt webhook test <id>', 'send a test event'],
  ],
  'pt mcp': [
    ['pt mcp init claude', 'wire the Platinum MCP server into Claude Code (project .mcp.json)'],
    ['pt mcp init cursor', 'add it to Cursor (~/.cursor/mcp.json; --project for this repo)'],
    ['pt mcp config', 'print the server snippet to paste into any agent'],
  ],
  'pt config': [
    ['pt config get', 'show the resolved settings for the current profile'],
    ['pt config set region eu-west --profile prod', 'set a per-profile default'],
  ],
  'pt api': [
    ['pt api /v1/sandboxes', 'GET is the default method'],
    ['pt api POST /v1/sandboxes -d \'{"template":"pt-base","cpu":2}\'', 'any endpoint, no waiting on the CLI'],
    ['pt api /v1/sandboxes/<id>/metrics -o yaml', 'pick your output format'],
  ],
};

// Resolve the subcommand chain ourselves (citty's resolver is private). Skips
// global value-flags so `pt sandbox --profile prod` doesn't read "prod" as a
// subcommand. Returns where we landed + the first unknown token, if any.
type Walked = { cmd: CommandDef<any>; parent?: CommandDef<any>; path: string[]; badToken?: string };
function nextWord(tokens: string[]): number {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') return -1;
    if (t.startsWith('-')) {
      if (VALUE_FLAGS.has(t) && i + 1 < tokens.length && !tokens[i + 1].startsWith('-')) i++;
      continue;
    }
    return i;
  }
  return -1;
}
function walk(rawArgs: string[]): Walked {
  let cmd: any = main, parent: any;
  const path = ['pt'];
  let rest = rawArgs;
  for (;;) {
    const subs = cmd.subCommands as Record<string, any> | undefined;
    if (!subs) return { cmd, parent, path };
    const i = nextWord(rest);
    if (i === -1) return { cmd, parent, path };
    const name = rest[i];
    if (!subs[name]) return { cmd, parent, path, badToken: name };
    parent = cmd; cmd = subs[name]; path.push(name); rest = rest.slice(i + 1);
  }
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[m][n];
}

function unknownCommand(w: Walked): never {
  const here = w.path.join(' ');
  const subs = Object.keys((w.cmd as any).subCommands ?? {});
  const near = subs
    .map((s) => [s, levenshtein(w.badToken!, s)] as const)
    .filter(([, d]) => d <= 2)
    .sort((a, b) => a[1] - b[1])
    .map(([s]) => s);
  process.stderr.write(paint.red('✗ ') + `unknown command "${w.badToken}" for "${here}"\n`);
  if (near.length) process.stderr.write('  ' + paint.dim('→ did you mean ') + near.map((s) => paint.cyan(`${here} ${s}`)).join(paint.dim(' or ')) + paint.dim('?') + '\n');
  process.stderr.write('  ' + paint.dim(`→ run \`${here} --help\` for the full command list`) + '\n');
  process.exit(1);
}

async function printUsage(w: Walked): Promise<void> {
  // Under ptxp, `pt box` is the top level: name it that way in the usage text.
  const ptxp = process.env.PT_PROGRAM === 'ptxp';
  const log = console.log, write = process.stdout.write.bind(process.stdout);
  const rename = (x: unknown) => (typeof x === 'string' ? x.replace(/pt box\b/g, 'ptxp') : x);
  if (ptxp) {
    console.log = (...a: unknown[]) => log(...a.map(rename));
    process.stdout.write = ((c: any, ...rest: any[]) => write(rename(c) as any, ...rest)) as typeof process.stdout.write;
  }
  try { await showUsage(w.cmd, w.parent); } finally { console.log = log; process.stdout.write = write; }
  const ex = EXAMPLES[w.path.join(' ')];
  if (ex) {
    const pad = Math.max(...ex.map(([c]) => c.length)) + 3;
    process.stdout.write('EXAMPLES\n\n' + ex.map(([c, d]) => `  ${paint.cyan(c.padEnd(pad))}${paint.dim(d)}`).join('\n') + '\n\n');
  }
  if (w.path.length === 1) {
    process.stdout.write(paint.dim('Cloud-first development? Run ') + paint.cyan('ptxp') + '\n');
    process.stdout.write(paint.dim('New here? Run ') + paint.cyan('pt init') + paint.dim(' · Docs: ') + paint.cyan('https://platinum.dev/docs') + paint.dim(' · Dashboard: ') + paint.cyan('pt open') + '\n\n');
  }
}

// citty's parser swallows a bare `-`, so volume cp carries stdio operands
// through as a sentinel. API data uses the explicit --data=- form instead.
const argv = process.argv.slice(2);
const volCp = (argv[0] === 'vol' || argv[0] === 'volume') && argv[1] === 'cp';
const rawArgs = hoistGlobalFlags(volCp ? argv.map((a) => (a === '-' ? STDIO_OPERAND : a)) : argv);
if (rawArgs[0] === 'api') {
  for (let i = 1; i < rawArgs.length && rawArgs[i] !== '--'; i++) {
    if ((rawArgs[i] === '-d' || rawArgs[i] === '--data') && rawArgs[i + 1] === '-') {
      rawArgs.splice(i, 2, '--data=-');
    }
  }
}
updateCheck();   // non-blocking; notifies if a newer pt is out
// A reader that exits early (`pt vol list -o json | head -1`) closes the pipe.
// That is the reader's choice, not a failure: stop quietly instead of dumping
// an EPIPE stack trace.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e?.code === 'EPIPE') process.exit(0);
  throw e;
});

(async () => {
  if (rawArgs[0] === '--version' || rawArgs[0] === '-V') { process.stdout.write(VERSION + '\n'); return; }
  const wantsHelp = rawArgs.includes('--help') || rawArgs.includes('-h');
  // A bare `ptxp` typed by a person is the Platinum Experience (src/ptxp.ts);
  // scripts and pipes still get the usage text. `pt box` alone is the box status.
  if (rawArgs.length === 0 && process.env.PT_EXPERIENCE === '1' && process.stdin.isTTY && process.stderr.isTTY) {
    await runExperience();
    return;
  }
  if (rawArgs.length === 1 && rawArgs[0] === 'box') rawArgs.push('status');
  const w = walk(rawArgs.filter((a) => a !== '--help' && a !== '-h'));
  if (w.badToken) unknownCommand(w);
  if (wantsHelp || (w.cmd as any).subCommands) { await printUsage(w); process.exit(0); }   // explicit help, or a bare namespace
  try {
    await runCommand(main, { rawArgs });
  } catch (e) {
    // handler() already fails command errors; what escapes here is citty's
    // arg parsing (missing/invalid arguments) — show the command's full
    // usage (every argument, examples) so nobody has to re-run with --help.
    if (e instanceof CliError) fail(e);
    await printUsage(w);
    process.stderr.write(paint.red('✗ ') + ((e as Error)?.message ?? String(e)) + '\n');
    process.exit(1);
  }
})();

async function runExperience(): Promise<void> {
  const { resolveCtx } = await import('./context');
  const { getToken } = await import('./auth');
  const { interactiveOnboarding, BANNER } = await import('./commands/box/onboard');
  try {
    let ctx = resolveCtx({}, false);
    if (!getToken(ctx.profile)) {
      process.stderr.write(BANNER + '\n  first, sign in to Platinum.\n\n');
      const { performLogin } = await import('./commands/login');
      await performLogin(ctx, {});
      ctx = resolveCtx({}, true);
    }
    // Before onboarding reads or creates anything: PTXP is only for an org that has it.
    const { requirePtxp } = await import('./commands/box/gate');
    await requirePtxp(ctx);
    await interactiveOnboarding(ctx);
  } catch (e) { fail(e); }
}
