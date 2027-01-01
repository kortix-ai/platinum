import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { checkStoredKeys, storedToken, setNewToken, tokenSource } from '../auth';
import { loadConfig, setProfileSettings } from '../config';
import { ApiError } from '../client';
import { CliError } from '../context';
import { render, paint, termSafe, type Column } from '../output';
import { listing, readStrict, type Typed } from '../flags';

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
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'The new name, 2 to 80 characters. One that starts with a dash goes after --: pt org rename -- "-Name"' } },
  run: handler(async (ctx, args) => {
    const org = await ctx.client.patch('/v1/auth/orgs/current', { name: args.name });
    if (ctx.output !== 'table') return render(org, ctx.output);
    note(ctx, paint.green('✓') + ` renamed "${termSafe(org.previous_name)}" to "${termSafe(org.name)}" (${termSafe(org.id)})`);
  }),
});

const create = defineCommand({
  meta: { name: 'create', description: 'Create an organization you own. --save-profile also gets a key for it and saves that as a CLI profile.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'The name, 2 to 80 characters' },
    'save-profile': { type: 'string', description: 'Save a full-access key for the new organization as this profile. The key is never printed' },
    'idempotency-key': { type: 'string', description: 'Repeat a create whose answer was lost: the same key (8 to 128 characters) finds the first organization and makes no second one' },
  },
  run: handler(async (ctx, args) => {
    const profile = args['save-profile'] as string | undefined;
    // Checked before anything is made: the key is handed over once.
    if (profile !== undefined) {
      if (!/^[A-Za-z0-9][\w.-]*$/.test(profile)) throw new CliError('--save-profile takes a name of letters, numbers, dots, underscores and hyphens, starting with a letter or a number');
      checkStoredKeys(profile);
      if (storedToken(profile)) throw new CliError(`profile "${profile}" already has a key`, `pick another name, or run \`pt logout --profile ${profile}\` first`);
    }
    const given = args['idempotency-key'] as string | undefined;
    if (given !== undefined && !/^[\x21-\x7e]{8,128}$/.test(given)) throw new CliError('--idempotency-key must be 8 to 128 characters, without spaces');
    const once = given ?? `cli-${randomUUID()}`;
    const { api_key: key, ...org } = await ctx.client.request('POST', '/v1/auth/orgs', {
      body: { name: args.name, ...(profile === undefined ? {} : { api_key: { name: `pt on ${hostname()}`.slice(0, 120) } }) },
      headers: { 'idempotency-key': once },
    }).catch((e) => {
      // No answer, or one from in front of the API: the organization can be there all the same.
      if (!(e instanceof ApiError) || (e.status !== 0 && e.status < 500)) throw e;
      throw new CliError(`${e.message}; the organization may have been made`,
        `to go on without making two, run the same command with --idempotency-key ${once}`);
    });
    if (profile === undefined) {
      if (ctx.output !== 'table') return render(org, ctx.output);
      note(ctx, paint.green('✓') + ` created ${termSafe(org.name)}`);
      process.stdout.write(termSafe(org.id) + '\n');
      return note(ctx, paint.dim(`  to use it: pt login --org ${termSafe(org.id)} --profile <name>`));
    }
    const login = `the organization is there; to use it: pt login --org ${termSafe(org.id)} --profile ${profile}`;
    if (key && !key.token) {
      throw new CliError(`${termSafe(org.id)} was made by an earlier try, and its key ${termSafe(key.id)} was in that answer alone`,
        `${login}; then revoke the lost key: pt key rm ${termSafe(key.id)} --profile ${profile}`);
    }
    if (!key?.token) throw new CliError(`created ${termSafe(org.id)}, but this API gave no key for it`, login);
    let storedIn: string;
    try {
      storedIn = setNewToken(profile, key.token, () => {
        // The first profile in the config becomes the default one. A new organization's must not.
        if (!loadConfig().default_profile) setProfileSettings('default', {});
        setProfileSettings(profile, { api_url: ctx.apiUrl });
      });
    } catch (e) {
      throw new CliError(`created ${termSafe(org.id)}, but its key ${termSafe(key.id)} could not be saved: ${(e as Error).message}`, login);
    }
    if (ctx.output !== 'table') render({ ...org, profile, key_id: key.id, expires_at: key.expiresAt, stored_in: storedIn }, ctx.output);
    else {
      note(ctx, paint.green('✓') + ` created ${termSafe(org.name)}, with its key saved as profile "${profile}"` + paint.dim(`  (in ${storedIn})`));
      process.stdout.write(termSafe(org.id) + '\n');
      if (key.expiresAt) note(ctx, paint.dim(`  the key expires ${termSafe(key.expiresAt)}, as the one you used does`));
      note(ctx, paint.dim(`  to use it: pt sandbox list --profile ${profile}`));
    }
    if (tokenSource() === 'env') process.stderr.write(paint.yellow('! ') + 'PLATINUM_API_KEY / PT_TOKEN is set and wins over the saved key; unset it to use the profile\n');
  }),
});

const orgCommand = defineCommand({
  meta: { name: 'org', description: 'See, create and rename your organizations.' },
  subCommands: { list, ls: list, current, create, rename },
});

/** `org` in the list of `pt`'s commands (../flags.ts). */
export const orgListing = listing('org', orgCommand);
/** The `pt org` command a line names, ready to run; null when the line is for another command. */
export const readOrg = (words: string[], others: string[]): Typed | null => readStrict(words, 'org', orgCommand, others);
