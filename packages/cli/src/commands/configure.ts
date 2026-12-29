// `pt configure` — set the API key + defaults for a profile without the browser
// flow (the AWS/doctl paste path, and the way to manage named profiles / CI).
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, ask, note } from '../util';
import { checkStoredKeys, setToken } from '../auth';
import { setProfileSettings, resolveSettings } from '../config';
import { makeClient } from '../client';
import { CliError } from '../context';
import { paint } from '../output';
import { signedInAs } from '../login-org';

export const configureCommand = defineCommand({
  meta: { name: 'configure', description: 'Set credentials + defaults for a profile.' },
  args: {
    ...GLOBAL_ARGS,
    token: { type: 'string', description: 'API key (pt_live_…). Omit to be prompted.' },
    region: { type: 'string', description: 'Default region for this profile' },
  },
  // auth:false — this command SETS auth, so it must not require it first.
  run: handler(async (ctx, args) => {
    checkStoredKeys(ctx.profile);
    const profile = ctx.profile;
    let token = (args.token as string | undefined)?.trim();
    if (!token) {
      if (ctx.noInput) throw new CliError('no token provided', 'pass --token pt_live_… or run in a TTY');
      token = (await ask(`Platinum API key (pt_live_…) for profile "${profile}": `)).trim();
    }
    if (!token) throw new CliError('an API key is required');
    if (!token.startsWith('pt_live_')) note(ctx, paint.yellow('! that does not look like a pt_live_ key — continuing anyway'));

    // Verify the key before saving so we never persist a dud.
    const s = resolveSettings({ profile, apiUrl: args['api-url'], output: args.output });
    const me = await makeClient({ apiUrl: s.apiUrl, token }).get('/v1/auth/me')
      .catch(() => { throw new CliError('that key was rejected', 'check it was copied whole, and not revoked/expired'); });

    const credPath = setToken(profile, token);
    setProfileSettings(profile, { api_url: args['api-url'] as string | undefined, region: args.region as string | undefined });
    note(ctx, paint.green('✓') + ` saved profile "${profile}" (key in ${credPath})`);
    note(ctx, paint.dim(`  ${signedInAs(me)} @ ${me?.activeOrg?.name ?? me?.orgId ?? ''}`));
  }, { auth: false }),
});
