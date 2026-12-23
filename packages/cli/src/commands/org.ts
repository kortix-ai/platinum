import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { CliError } from '../context';
import type { Typed } from '../flags';
import { readStrict } from '../strict';
import { render, paint, termSafe, type Column } from '../output';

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

const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename the organization this key acts in. Owners and admins only.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'The new name, 2 to 80 characters' } },
  run: handler(async (ctx, args) => {
    const org = await ctx.client.patch('/v1/auth/orgs/current', { name: args.name });
    if (ctx.output !== 'table') return render(org, ctx.output);
    note(ctx, paint.green('✓') + ` renamed ${termSafe(org.id)} to ${termSafe(org.name)}`);
  }),
});

const orgCommand = defineCommand({
  meta: { name: 'org', description: 'See and rename your organizations.' },
  subCommands: { list, ls: list, current, rename },
});

/** `org` in the list of `pt`'s commands, and no more: its lines are read by readOrg, and citty must never run one. */
export const orgListing = defineCommand({
  meta: orgCommand.meta,
  run() { throw new CliError('this pt org line could not be read', 'write it as pt org COMMAND …; see pt org --help'); },
});

/** The `pt org` command a line names, ready to run; null when the line is for another command (../strict.ts). */
export const readOrg = (words: string[], others: string[]): Typed | null => readStrict('org', orgCommand, words, others);
