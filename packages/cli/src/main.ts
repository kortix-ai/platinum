#!/usr/bin/env node
// pt — the Platinum CLI. citty gives fast startup + auto --help/--version;
// each command resolves its run-context (profile/auth/output) via handler() and
// funnels errors through fail() for consistent, actionable messages.
import { runMain, defineCommand } from 'citty';
import { VERSION } from './version';
import { loginCommand, logoutCommand } from './commands/login';
import { configureCommand } from './commands/configure';
import { whoamiCommand } from './commands/whoami';
import { sandboxCommand } from './commands/sandbox';
import { templateCommand } from './commands/template';
import { volumeCommand } from './commands/volume';
import { appCommand } from './commands/app';
import { keyCommand } from './commands/key';
import { webhookCommand } from './commands/webhook';
import { apiCommand } from './commands/api';
import { completionCommand } from './commands/completion';

const main = defineCommand({
  meta: { name: 'pt', version: VERSION, description: 'Platinum — sandboxes, templates & apps from your terminal.' },
  subCommands: {
    login: loginCommand,
    logout: logoutCommand,
    configure: configureCommand,
    whoami: whoamiCommand,
    sandbox: sandboxCommand,
    template: templateCommand,
    volume: volumeCommand,
    app: appCommand,
    key: keyCommand,
    webhook: webhookCommand,
    api: apiCommand,
    completion: completionCommand,
  },
});

runMain(main);
