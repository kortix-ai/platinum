// `pt config` — view/change non-secret settings + profiles (the API url, region,
// default output). The key itself is managed by `pt login` / `pt configure`.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { loadConfig, saveConfig, setProfileSettings, resolveSettings } from '../config';
import { CliError } from '../context';
import { render, paint } from '../output';

const KEYS: Record<string, 'api_url' | 'web_url' | 'region' | 'output'> = {
  url: 'api_url', 'api-url': 'api_url', api_url: 'api_url',
  web: 'web_url', 'web-url': 'web_url', web_url: 'web_url',
  region: 'region', output: 'output',
};

const url = defineCommand({
  meta: { name: 'url', description: 'Set the API base URL for the current profile.' },
  args: { ...GLOBAL_ARGS, url: { type: 'positional', required: true, description: 'e.g. https://api.platinum.dev' } },
  run: handler(async (ctx, args) => {
    setProfileSettings(ctx.profile, { api_url: String(args.url).replace(/\/+$/, '') });
    note(ctx, paint.green('✓') + ` profile "${ctx.profile}" → ${args.url}`);
  }, { auth: false }),
});

// Dashboard/web origin `pt login` opens (/cli-auth). Defaults from the api url
// (api.<dom> → <dom>, api-<lane>.<dom> → <lane>.<dom>: see defaultWebUrl); set
// it when the dashboard is a different host, e.g. preview.platinum.dev.
const web = defineCommand({
  meta: { name: 'web', description: 'Set the dashboard/web URL for the current profile (used by `pt login`).' },
  args: { ...GLOBAL_ARGS, url: { type: 'positional', required: true, description: 'e.g. https://preview.platinum.dev' } },
  run: handler(async (ctx, args) => {
    setProfileSettings(ctx.profile, { web_url: String(args.url).replace(/\/+$/, '') });
    note(ctx, paint.green('✓') + ` profile "${ctx.profile}" web → ${args.url}`);
  }, { auth: false }),
});

const set = defineCommand({
  meta: { name: 'set', description: 'Set a profile setting: url | web | region | output.' },
  args: { ...GLOBAL_ARGS, key: { type: 'positional', required: true }, value: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const field = KEYS[String(args.key)];
    if (!field) throw new CliError(`unknown setting "${args.key}"`, 'one of: url | web | region | output');
    setProfileSettings(ctx.profile, { [field]: String(args.value) });
    note(ctx, paint.green('✓') + ` ${ctx.profile}.${field} = ${args.value}`);
  }, { auth: false }),
});

const get = defineCommand({
  meta: { name: 'get', description: 'Show the resolved settings for the current profile.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const s = resolveSettings({ profile: ctx.profile });
    render({ profile: s.profile, api_url: s.apiUrl, web_url: s.webUrl, region: s.region ?? '-', output: s.output }, ctx.output);
  }, { auth: false }),
});

const list = defineCommand({
  meta: { name: 'list', description: 'List configured profiles.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const cfg = loadConfig();
    const rows = Object.entries(cfg.profile ?? {}).map(([name, p]) => ({
      profile: name,
      default: name === cfg.default_profile ? paint.green('●') : '',
      api_url: p.api_url ?? '-',
      region: p.region ?? '-',
    }));
    render(rows.length ? rows : [{ profile: 'default', default: paint.green('●'), api_url: '-', region: '-' }], ctx.output);
  }, { auth: false }),
});

// Switch which profile is the default. Each profile carries its own API key
// (org-scoped) + endpoint, so this is how you switch account/org: keep one
// profile per org (`pt login --profile <org>`), then `pt config use <org>`.
const use = defineCommand({
  meta: { name: 'use', description: 'Switch the default profile (its key + org become the CLI default).' },
  args: { ...GLOBAL_ARGS, profile: { type: 'positional', required: true, description: 'Profile name (see `pt config list`)' } },
  run: handler(async (ctx, args) => {
    const name = String(args.profile);
    const cfg = loadConfig();
    if (name !== 'default' && !cfg.profile?.[name]) {
      throw new CliError(`no profile "${name}"`, `see \`pt config list\`, or create it with \`pt login --profile ${name}\``);
    }
    cfg.default_profile = name;
    saveConfig(cfg);
    note(ctx, paint.green('✓') + ` default profile → ${name}`);
  }, { auth: false }),
});

export const configCommand = defineCommand({
  meta: { name: 'config', description: 'View or change CLI settings + profiles.' },
  subCommands: { url, web, set, get, list, use },
});
