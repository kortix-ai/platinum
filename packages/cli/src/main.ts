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
import type { Typed } from './flags';
import { CliError } from './context';
import { paint, termLines } from './output';
import { initCommand } from './commands/init';
import { loginCommand, logoutCommand } from './commands/login';
import { configureCommand } from './commands/configure';
import { configCommand } from './commands/config';
import { whoamiCommand } from './commands/whoami';
import { readSandbox, sandboxCommand, shellCommand } from './commands/sandbox';
import { volumeCommand, STDIO_OPERAND } from './commands/volume';
import { templateCommand } from './commands/template';
import { workerCommand } from './commands/worker';
import { regionsCommand } from './commands/regions';
import { appListing, readApp } from './commands/app';
import { memberListing, readMember } from './commands/member';
import { keyCommand } from './commands/key';
import { orgListing, readOrg } from './commands/org';
import { secretCommand } from './commands/secret';
import { webhookCommand } from './commands/webhook';
import { browserListing, readBrowser } from './commands/browserStrict';
import { readRunner, runnerCommand } from './commands/runner';
import { authCommand } from './commands/auth';
import { billingListing, readBilling } from './commands/billing';
import { auditCommand } from './commands/audit';
import { apiCommand } from './commands/api';
import { mcpCommand } from './commands/mcp';
import { openCommand } from './commands/open';
import { completionCommand } from './commands/completion';
import { updateCommand } from './commands/update';
import { deployCommand } from './commands/deploy';
// Internal-only commands (PTXP) are one import; the public build gets null (internal.public.ts).
import { INTERNAL } from './internal';

const main = defineCommand({
  meta: { name: 'pt', version: VERSION, description: 'Platinum — sandboxes, templates & apps from your terminal.' },
  subCommands: {
    init: initCommand,
    login: loginCommand,
    logout: logoutCommand,
    configure: configureCommand,
    config: configCommand,
    whoami: whoamiCommand,
    ...INTERNAL?.commands,
    sandbox: sandboxCommand,
    shell: shellCommand,
    vol: volumeCommand,
    volume: volumeCommand,
    template: templateCommand,
    worker: workerCommand,
    regions: regionsCommand,
    deploy: deployCommand,
    app: appListing,   // a listing is only for the list of commands: runStrict, below, reads and runs these
    member: memberListing,
    key: keyCommand,
    org: orgListing,
    secret: secretCommand,
    webhook: webhookCommand,
    browser: browserListing,
    runner: runnerCommand,
    auth: authCommand,
    billing: billingListing,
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
  // Before any `--`: what follows it is a command's words (`pt runner run ID -- make`), not flags.
  const rest = argv.slice(i);
  const dd = rest.indexOf('--');
  return dd < 0 ? [...rest, ...lead] : [...rest.slice(0, dd), ...lead, ...rest.slice(dd)];
}

// Shown after the auto-generated usage, keyed by command path.
const EXAMPLES: Record<string, [string, string][]> = {
  'pt': [
    ...(INTERNAL ? [INTERNAL.rootExample] : []),
    ['pt init', 'authenticate + print next steps'],
    ['pt sandbox create', "create a sandbox (auto-picks a ready template), wait until running"],
    ["pt sandbox exec <id> 'echo hi'", 'run a command inside it'],
    ['pt sandbox list -o json', 'machine-readable output for scripting'],
    ['pt api /v1/sandboxes', 'authenticated call to any API endpoint'],
  ],
  ...INTERNAL?.examples,
  'pt deploy': [
    ['pt deploy kubet/kap', 'show what it runs and costs, ask for its keys, start it, print its private link'],
    ['OPENAI_API_KEY=sk-… pt deploy kubet/kap --key OPENAI_API_KEY --yes', 'no terminal: each --key is read from its environment variable, no prompt'],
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
    ['pt app deploy . --access password', 'put this folder online behind the password in PT_APP_ACCESS_SECRET'],
    ['pt app logs my-app', 'tail recent logs'],
    ['pt app rollback my-app', 'roll back to the previous release'],
  ],
  'pt runner': [
    ['pt runner create --size 4vcpu --cache npm:/root/.npm --ttl 1h', 'a CI runner VM; prints its id'],
    ['pt runner run <id> -- npm test', "stream a command; exits with the command's status"],
    ['pt runner finish <id> --success', 'keep its cache writes, delete the VM'],
    ['pt sandbox ttl <id> 2h', 'more time for a long job: deleted 2h from now'],
    ['pt runner caches ls', "the org's named caches"],
    ['pt runner ssh <id>', 'a shell in a runner VM'],
    ['pt runner ssh https://github.com/me/app/actions/runs/123/job/456', 'shell into the VM running (or holding) that GitHub job'],
    ['pt runner runs --status fail --range 7d', 'the GitHub Actions runs that failed this week'],
    ['pt runner runs <run>', "one run's jobs, with their ids"],
    ['pt runner logs <job> --grep error', "the lines of a job's log with this text"],
    ['pt runner rightsize', 'the size each job should ask for, by what it used'],
  ],
  'pt auth': [
    ['pt auth oidc exchange --token "$CI_JOB_JWT_V2"', "store a short-lived key minted from the CI job's OIDC token"],
    ['pt auth oidc exchange --github --audience platinum', 'the same in GitHub Actions (needs id-token: write)'],
    ['pt auth oidc trusts create --issuer https://gitlab.com --audience platinum --subject "project_path:acme/*" --scope sandboxes:write', 'accept those tokens (org admin)'],
  ],
  'pt member': [
    ['pt member list', 'who is in your organization, and their role'],
    ['pt member invite sam@example.com --role admin', 'email an invitation (the default role is member)'],
    ['pt member role sam@example.com member', "change a member's role (owners only)"],
    ['pt member rm sam@example.com', 'remove a member and revoke their API keys (--yes in a script)'],
    ['pt member invites list', 'the invitations it sent'],
    ['pt member invites revoke sam@example.com', 'take back a pending invitation'],
  ],
  'pt key': [
    ['pt key create --name ci --scope sandboxes:read --expires-in 30', 'mint a scoped key (shown once)'],
    ['pt key scopes', 'list available scopes + presets'],
  ],
  'pt org': [
    ['pt org list', 'your organizations; * marks the one this key acts in'],
    ['pt org current -o json', 'the id, name, slug and your role'],
    ['pt org create "Side Project" --save-profile side', 'create one, and save its key as a profile'],
    ['pt org rename "New Name"', 'rename the one this key acts in (owners and admins)'],
    ['pt org rename -- "-Name"', 'a name that starts with a dash goes after --'],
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
// `early`: a flag typed between a group and its command. citty drops it, or runs its value as the command.
type Walked = { cmd: CommandDef<any>; parent?: CommandDef<any>; path: string[]; badToken?: string; early?: string };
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
  let rest = rawArgs, early: string | undefined;
  for (;;) {
    const subs = cmd.subCommands as Record<string, any> | undefined;
    if (!subs) return { cmd, parent, path, early };
    const i = nextWord(rest);
    if (i === -1) return { cmd, parent, path };
    const name = rest[i];
    if (!subs[name]) return { cmd, parent, path, badToken: name };
    early ??= rest.slice(0, i).find((t) => t.startsWith('-'));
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
  // Under `pt browser` the word can be a secret in the wrong place (commands/browserStrict.ts): it is not repeated.
  const plain = w.path[1] === 'browser';
  process.stderr.write(paint.red('✗ ') + (plain ? `unknown ${here} command` : `unknown command "${w.badToken}" for "${here}"`) + '\n');
  if (near.length) process.stderr.write('  ' + paint.dim('→ did you mean ') + near.map((s) => paint.cyan(`${here} ${s}`)).join(paint.dim(' or ')) + paint.dim('?') + '\n');
  else if (plain) process.stderr.write('  ' + paint.dim('→ one of ') + subs.join(', ') + '\n');
  process.stderr.write('  ' + paint.dim(`→ run \`${here} --help\` for the full command list`) + '\n');
  process.exit(1);
}

async function printUsage(w: Walked): Promise<void> {
  const renameUsage = INTERNAL?.renameUsage;
  const log = console.log, write = process.stdout.write.bind(process.stdout);
  const rename = (x: unknown) => (typeof x === 'string' && renameUsage ? renameUsage(x) : x);
  if (renameUsage) {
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
    if (INTERNAL) process.stdout.write(paint.dim(INTERNAL.rootHint) + '\n');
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

/** The commands read strictly, from the words as typed (flags.ts), each by its own reader. Every other command goes through citty, below. */
const STRICT = [
  readSandbox,
  readApp,
  readRunner,
  readBilling,
  readBrowser,
  readMember,
  readOrg,
];
async function runStrict(): Promise<boolean> {
  try {
    const others = Object.keys(main.subCommands as object);
    let t: Typed | null = null;
    for (const read of STRICT) if ((t = read(argv, others))) break;
    if (!t) return false;
    if (t.badToken) unknownCommand(t);
    if (t.args) await t.cmd.run!({ args: t.args as any, rawArgs: argv, cmd: t.cmd });
    else { await printUsage({ ...t, parent: t.parent ?? main }); process.exit(0); }
  } catch (e) { fail(e); }
  return true;
}

(async () => {
  if (rawArgs[0] === '--version' || rawArgs[0] === '-V') { process.stdout.write(VERSION + '\n'); return; }
  if (await runStrict()) return;
  const wantsHelp = rawArgs.includes('--help') || rawArgs.includes('-h');
  // A bare `ptxp` typed by a person is onboarding (internal.ts); scripts and
  // pipes still get the usage text.
  if (INTERNAL && rawArgs.length === 0 && INTERNAL.experience && process.stdin.isTTY && process.stderr.isTTY) {
    try { await INTERNAL.runExperience(); } catch (e) { fail(e); }
    return;
  }
  if (rawArgs.length === 1 && INTERNAL?.bareDefaults[rawArgs[0]]) rawArgs.push(INTERNAL.bareDefaults[rawArgs[0]]);
  const w = walk(rawArgs.filter((a) => a !== '--help' && a !== '-h'));
  if (w.badToken) unknownCommand(w);
  if (wantsHelp || (w.cmd as any).subCommands) { await printUsage(w); process.exit(0); }   // explicit help, or a bare namespace
  if (w.early) fail(new CliError(`${w.early.split('=')[0]} is in the wrong place`, `flags go after the command: ${w.path.join(' ')} …`));
  try {
    await runCommand(main, { rawArgs });
  } catch (e) {
    // handler() already fails command errors; what escapes here is citty's
    // arg parsing (missing/invalid arguments) — show the command's full
    // usage (every argument, examples) so nobody has to re-run with --help.
    if (e instanceof CliError) fail(e);
    await printUsage(w);
    process.stderr.write(paint.red('✗ ') + termLines((e as Error)?.message ?? e) + '\n');
    process.exit(1);
  }
})();

