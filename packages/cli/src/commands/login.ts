// `pt login` / `pt logout`. v1 = browser-assisted paste: open the dashboard's
// API-keys page, user creates a scoped key, pastes it; we verify + store it.
// (The zero-paste loopback flow — dashboard mints a key and posts it back to a
// localhost callback — lands next, once the /cli-auth page ships.)
import { defineCommand } from 'citty';
import { spawn } from 'node:child_process';
import { GLOBAL_ARGS, handler, ask, note } from '../util';
import { setToken, deleteToken } from '../auth';
import { setProfileSettings, resolveSettings } from '../config';
import { makeClient } from '../client';
import { CliError } from '../context';
import { paint } from '../output';

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try { spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).unref(); } catch { /* headless */ }
}

// api.platinum.dev → platinum.dev; localhost stays as-is.
function dashboardUrl(apiUrl: string): string {
  return apiUrl.replace(/^(https?:\/\/)api\./, '$1').replace(/\/+$/, '');
}

export const loginCommand = defineCommand({
  meta: { name: 'login', description: 'Authenticate the CLI (opens the dashboard to create a key).' },
  args: { ...GLOBAL_ARGS, token: { type: 'string', description: 'Paste an existing pt_live_ key instead of the browser flow' } },
  run: handler(async (ctx, args) => {
    const profile = ctx.profile;
    const s = resolveSettings({ profile, apiUrl: args['api-url'], output: args.output });
    let token = (args.token as string | undefined)?.trim();
    if (!token) {
      if (ctx.noInput) throw new CliError('no token provided', 'pass --token pt_live_…, or run in a TTY');
      const keysUrl = `${dashboardUrl(s.apiUrl)}/dashboard#apikeys`;
      note(ctx, `Opening ${paint.cyan(keysUrl)}\n  Create an API key there, then paste it below.`);
      openBrowser(keysUrl);
      token = (await ask('Paste your pt_live_ key: ')).trim();
    }
    if (!token) throw new CliError('an API key is required');
    const me = await makeClient({ apiUrl: s.apiUrl, token }).get('/v1/auth/me')
      .catch(() => { throw new CliError('that key was rejected', 'copy it whole; check it is not revoked or expired'); });
    const where = setToken(profile, token);
    setProfileSettings(profile, { api_url: args['api-url'] as string | undefined });
    note(ctx, paint.green('✓') + ` logged in as ${me?.user?.email ?? me?.userId} @ ${me?.activeOrg?.name ?? me?.orgId}`
      + paint.dim(`  (key in ${where === 'keychain' ? 'OS keychain' : 'credentials file'})`));
  }, { auth: false }),
});

export const logoutCommand = defineCommand({
  meta: { name: 'logout', description: 'Remove stored credentials for the current profile.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    deleteToken(ctx.profile);
    note(ctx, paint.green('✓') + ` logged out of profile "${ctx.profile}"`);
  }, { auth: false }),
});
