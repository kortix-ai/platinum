// `pt init` — the get-started entry point advertised on the landing page
// (`npx @platinum-dev/cli init`). Authenticates if needed (same flow as
// `pt login`), then prints what to run next. Safe to re-run any time.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { getToken } from '../auth';
import { refuseOtherKey } from '../context';
import { performLogin } from './login';
import { paint, termSafe } from '../output';
import { signedInAs } from '../login-org';

/** What to run next. A key that is bound to one app can do nothing but with that app. */
function quickstart(app?: { id: string; may: 'read' | 'write' }): string {
  const cmd = (c: string, what: string) => `  ${paint.cyan(c.padEnd(app ? 50 : 30))} ${paint.dim(what)}`;
  const id = app && termSafe(app.id);
  const steps = app ? [
    ...(app.may === 'write' ? [cmd(`pt app deploy ${id}`, 'deploy the app this key is for again, or a new source of it')] : []),
    cmd(`pt app deployments ${id}`, 'list its releases'),
    cmd(`pt app logs ${id}`, 'see what it prints'),
  ] : [
    cmd('pt sandbox create', "create a sandbox (auto-picks a ready template; waits until running)"),
    cmd('pt sandbox list', 'see your sandboxes'),
    cmd('pt template list', 'list available VM templates'),
    cmd('pt open', 'open the dashboard'),
  ];
  return ['', 'Next steps:', ...steps, '', `Run ${paint.cyan('pt --help')} for the full command list.`].join('\n');
}

export const initCommand = defineCommand({
  meta: { name: 'init', description: 'Get set up: authenticate if needed, then show what to run next.' },
  args: {
    ...GLOBAL_ARGS,
    token: { type: 'string', description: 'Use an existing pt_live_ key instead of the browser flow' },
    'no-browser': { type: 'boolean', description: 'Skip the browser; paste a key created in the dashboard' },
  },
  run: handler(async (ctx, args) => {
    if (!args.token) refuseOtherKey(args.profile);
    // Already authenticated with a working key? Don't drag the user through login again.
    let me = getToken(ctx.profile) && !args.token
      ? await ctx.client.get('/v1/auth/me').catch(() => null)
      : null;
    if (me) {
      note(ctx, paint.green('✓') + ` already logged in as ${signedInAs(me)} @ ${me?.activeOrg?.name ?? me?.orgId}`
        + paint.dim('  (use `pt login` to switch accounts)'));
    } else {
      me = await performLogin(ctx, args);
    }
    note(ctx, quickstart(me?.app));
  }, { auth: false }),
});
