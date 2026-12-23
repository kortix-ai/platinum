import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const list = defineCommand({
  meta: { name: 'list', description: 'List the organizations you belong to. * marks the one this key acts in.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    if (ctx.output !== 'table') return render(await ctx.client.get('/v1/auth/orgs'), ctx.output);
    const [orgs, me] = await Promise.all([ctx.client.get('/v1/auth/orgs'), ctx.client.get('/v1/auth/me')]);
    const cols: Column[] = [
      { key: 'current', header: '', get: (r) => (r.id === me?.orgId ? '*' : ' ') },
      { key: 'name' },
      { key: 'id' },
      { key: 'slug' },
      { key: 'role', get: (r) => r.my_role },
      { key: 'created', get: (r) => String(r.created_at ?? '').slice(0, 10) || '-' },
    ];
    render(orgs, 'table', cols);
    // The API answers such a key with an empty list, not an error.
    if (!me?.userId) note(ctx, paint.dim('  this key is not tied to a user, so it has no list; `pt org current` shows its organization'));
  }),
});

const current = defineCommand({
  meta: { name: 'current', description: 'Show the organization this key acts in, and your role there.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const me = await ctx.client.get('/v1/auth/me');
    render({
      id: me?.activeOrg?.id ?? me?.orgId ?? null,
      name: me?.activeOrg?.name ?? null,
      slug: me?.activeOrg?.slug ?? null,
      role: me?.orgRole ?? null,
    }, ctx.output);
  }),
});

export const orgCommand = defineCommand({
  meta: { name: 'org', description: 'See your organizations.' },
  subCommands: { list, ls: list, current },
});
