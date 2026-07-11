import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { render, paint } from '../output';
import { tokenSource } from '../auth';

export const whoamiCommand = defineCommand({
  meta: { name: 'whoami', description: 'Show the identity + org for the current credentials.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const me = await ctx.client.get('/v1/auth/me');
    const row = {
      user: me?.user?.email ?? me?.userId ?? '-',
      org: me?.activeOrg?.name ?? me?.orgId ?? '-',
      role: me?.orgRole ?? me?.role ?? '-',
      profile: ctx.profile,
      api_url: ctx.apiUrl,
      auth: tokenSource() === 'env' ? 'env (PLATINUM_API_KEY)' : 'stored',
    };
    if (ctx.output !== 'table') return render(me, ctx.output);
    render(row, 'table');
    if (!ctx.quiet) process.stderr.write(paint.dim(`\n✓ authenticated as ${row.user} @ ${row.org}\n`));
  }),
});
