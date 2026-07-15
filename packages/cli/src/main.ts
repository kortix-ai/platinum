#!/usr/bin/env node
// pt — the Platinum CLI. citty gives fast startup + auto --help/--version;
// each command resolves its run-context (profile/auth/output) via handler() and
// funnels errors through fail() for consistent, actionable messages.
import { runMain, defineCommand } from 'citty';
import { VERSION } from './version';
import { updateCheck } from './update';
import { initCommand } from './commands/init';
import { loginCommand, logoutCommand } from './commands/login';
import { configureCommand } from './commands/configure';
import { configCommand } from './commands/config';
import { whoamiCommand } from './commands/whoami';
import { sandboxCommand } from './commands/sandbox';
import { templateCommand } from './commands/template';
import { volumeCommand } from './commands/volume';
import { appCommand } from './commands/app';
import { keyCommand } from './commands/key';
import { webhookCommand } from './commands/webhook';
import { apiCommand } from './commands/api';
import { openCommand } from './commands/open';
import { completionCommand } from './commands/completion';

const main = defineCommand({
  meta: { name: 'pt', version: VERSION, description: 'Platinum — sandboxes, templates & apps from your terminal.' },
  subCommands: {
    init: initCommand,
    login: loginCommand,
    logout: logoutCommand,
    configure: configureCommand,
    config: configCommand,
    whoami: whoamiCommand,
    sandbox: sandboxCommand,
    template: templateCommand,
    volume: volumeCommand,
    app: appCommand,
    key: keyCommand,
    webhook: webhookCommand,
    api: apiCommand,
    open: openCommand,
    completion: completionCommand,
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
process.argv = [process.argv[0], process.argv[1], ...hoistGlobalFlags(process.argv.slice(2))];

updateCheck();   // non-blocking; notifies if a newer pt is out
runMain(main);
