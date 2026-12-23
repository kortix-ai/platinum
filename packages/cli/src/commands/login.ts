// `pt login` / `pt logout`. Default: a zero-paste loopback flow — we open the
// dashboard's /cli-auth page, which (once the user authorizes) mints a scoped
// key and redirects it back to a localhost server we run for the duration. A
// `state` nonce guards against CSRF. Falls back to browser-assisted paste when
// there's no browser (--no-browser / no TTY / --token). `--org` picks which of
// your organizations the key belongs to (see login-org.ts).
import { defineCommand } from 'citty';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { GLOBAL_ARGS, handler, ask, note, noFlag } from '../util';
import { checkStoredKeys, setToken, deleteToken } from '../auth';
import { setProfileSettings, resolveSettings } from '../config';
import { makeClient } from '../client';
import { CliError, type Ctx } from '../context';
import { paint, termSafe } from '../output';
import { cliAuthUrl, orgLabel, orgMatches } from '../login-org';

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try { spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).unref(); } catch { /* headless */ }
}

// Spin a localhost server, open /cli-auth, resolve when the token comes back.
function loopbackLogin(ctx: Ctx, dash: string, org?: string): Promise<string> {
  const state = randomBytes(16).toString('hex');
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); server.close(); } };

    const server = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const token = u.searchParams.get('token');
      const ok = u.searchParams.get('state') === state && !!token;
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html' });
      res.end(`<!doctype html><meta charset=utf8><body style="font-family:ui-monospace,monospace;background:#0a0a0c;color:#e8e8ec;text-align:center;padding-top:5rem">`
        + (ok
          ? `<h2 style="color:#34d399">&#10003; Platinum CLI authorized</h2><p style="color:#a1a1aa">You can close this window and return to your terminal.</p><script>setTimeout(()=>window.close(),1200)</script>`
          : `<h2 style="color:#f87171">Login failed</h2><p style="color:#a1a1aa">State mismatch — re-run <code>pt login</code>.</p>`)
        + `</body>`);
      if (ok) done(() => resolve(token!));
      else done(() => reject(new CliError('login callback failed (state mismatch)')));
    });

    // A browser keeps connections open, some without ever using them. They do not keep the command running once it is done.
    server.on('connection', (socket) => socket.unref());
    server.on('error', (e) => done(() => reject(new CliError(`could not start local login server: ${e.message}`))));
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const cb = `http://127.0.0.1:${port}/callback`;
      const url = cliAuthUrl(dash, cb, state, hostname(), org);
      note(ctx, `Opening ${paint.cyan(dash + '/cli-auth')} to authorize…`);
      note(ctx, paint.dim(`  if your browser didn't open, visit:\n  ${url}`));
      openBrowser(url);
    });
    const timer = setTimeout(() => done(() => reject(new CliError('login timed out after 2 min', 'try `pt login --no-browser` to paste a key'))), 120_000);
  });
}

// The full auth flow (browser loopback / paste / --token), shared by `pt login`
// and `pt init`. Stores the key and returns the verified /v1/auth/me payload.
export async function performLogin(ctx: Ctx, args: any) {
  checkStoredKeys(ctx.profile);
  const profile = ctx.profile;
  const s = resolveSettings({ profile, apiUrl: args['api-url'], output: args.output });
  const dash = s.webUrl;   // dashboard origin (defaults from api url; over/ride with `pt config web`)

  const wantedOrg = ((args.org as string | undefined) ?? '').trim();
  let token = (args.token as string | undefined)?.trim();
  if (!token) {
    const canBrowser = !ctx.noInput && !noFlag(args, 'browser') && !process.env.SSH_CONNECTION;
    if (canBrowser) {
      token = await loopbackLogin(ctx, dash, wantedOrg || undefined);
    } else {
      if (ctx.noInput) throw new CliError('no token provided', 'pass --token pt_live_…, or run in a TTY');
      const keysUrl = `${dash}/dashboard#apikeys`;
      note(ctx, `Create an API key at ${paint.cyan(keysUrl)}, then paste it below.`);
      if (wantedOrg) note(ctx, paint.dim(`  the key must belong to org "${wantedOrg}": switch to it in the dashboard sidebar before creating the key`));
      openBrowser(keysUrl);
      token = (await ask('Paste your pt_live_ key: ')).trim();
    }
  }
  if (!token) throw new CliError('an API key is required');

  const me = await makeClient({ apiUrl: s.apiUrl, token }).get('/v1/auth/me')
    .catch(() => { throw new CliError('that key was rejected', 'copy it whole; check it is not revoked or expired'); });
  // Checked BEFORE the key is stored: a key for another org is refused, not
  // silently used. (`--token` keys are checked the same way.)
  if (wantedOrg && !orgMatches(me, wantedOrg)) {
    throw new CliError(`that key belongs to ${orgLabel(me)}, not "${wantedOrg}"; nothing was saved`,
      'pick the org on the authorize page (or switch to it in the dashboard sidebar), then run `pt login --org` again');
  }
  // An internal build's own check before the key is stored (../internal.ts).
  const { INTERNAL } = await import('../internal');
  await INTERNAL?.checkLogin(me);
  const credPath = setToken(profile, token);
  setProfileSettings(profile, { api_url: args['api-url'] as string | undefined });
  note(ctx, paint.green('✓') + ` logged in as ${termSafe(me?.user?.email ?? me?.userId)} @ ${termSafe(me?.activeOrg?.name ?? me?.orgId)}`
    + paint.dim(`  (key in ${credPath})`));
  return me;
}

export const loginCommand = defineCommand({
  meta: { name: 'login', description: 'Authenticate the CLI (opens the browser; no copy-paste needed).' },
  args: {
    ...GLOBAL_ARGS,
    token: { type: 'string', description: 'Use an existing pt_live_ key instead of the browser flow' },
    'no-browser': { type: 'boolean', description: 'Skip the browser; paste a key created in the dashboard' },
    org: { type: 'string', description: 'Organization the key belongs to (id, slug or name); preselected on the authorize page' },
  },
  run: handler(performLogin, { auth: false }),
});

export const logoutCommand = defineCommand({
  meta: { name: 'logout', description: 'Remove stored credentials for the current profile.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    deleteToken(ctx.profile);
    note(ctx, paint.green('✓') + ` logged out of profile "${ctx.profile}"`);
  }, { auth: false }),
});
