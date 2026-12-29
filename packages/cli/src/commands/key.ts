import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const COLS: Column[] = [
  { key: 'name', get: (r) => r.name || '-' },
  { key: 'prefix', get: (r) => (r.prefix || '') + '…' },
  { key: 'scopes', get: (r) => (r.scopes && r.scopes.length ? r.scopes : ['*']).join(',') },
  { key: 'expires', get: (r) => (r.expiresAt ? String(r.expiresAt).slice(0, 10) : 'never') },
  { key: 'last_used', header: 'last used', get: (r) => (r.lastUsedAt ? String(r.lastUsedAt).slice(0, 10) : 'never') },
  { key: 'status', get: (r) => (r.revokedAt ? paint.red('revoked') : paint.green('active')) },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List API keys.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/auth/api-keys'), ctx.output, COLS)),
});

/** What a key bound to an app can do that its scope does not say. The dashboard's key form says the same. */
export const APP_KEY_CAN = 'it can run commands in the app, so it can read all its variables, secret ones too, and all that is on its disks; and it can raise the app\'s machine size and number of VMs, within the organization\'s limits';

const create = defineCommand({
  meta: { name: 'create', description: 'Mint an API key (the secret is shown once).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', required: true, description: 'Key name' },
    scope: { type: 'string', description: 'Comma-separated scopes (e.g. "sandboxes:read,templates:*"); default *. "app:<id or name>" binds the key to that app and nothing else: it deploys, edits and runs commands in it. "app:<id or name>:read" only reads it' },
    'expires-in': { type: 'string', description: 'Days until the key expires' },
  },
  run: handler(async (ctx, args) => {
    const scopes = args.scope ? String(args.scope).split(',').map((s) => s.trim()).filter(Boolean) : ['*'];
    const body: Record<string, unknown> = { name: args.name, scopes };
    if (args['expires-in']) body.expires_at = new Date(Date.now() + Number(args['expires-in']) * 86400000).toISOString();
    const r = await ctx.client.post('/v1/auth/api-keys', body);
    if (ctx.output !== 'table') return render(r, ctx.output);
    process.stdout.write(r.token + '\n');
    note(ctx, paint.dim(`  save it now — shown once · scopes: ${(r.scopes || []).join(',')}`));
    if ((r.scopes || []).some((s: string) => /^app:[^:]+$/.test(s))) note(ctx, `  ${paint.yellow('•')} ${APP_KEY_CAN}`);
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Revoke an API key.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del('/v1/auth/api-keys/' + args.id); note(ctx, paint.green('✓') + ` revoked ${args.id}`); }),
});

const scopes = defineCommand({
  meta: { name: 'scopes', description: 'Show the available scopes + presets.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/auth/scopes'), ctx.output === 'table' ? 'json' : ctx.output)),
});

export const keyCommand = defineCommand({
  meta: { name: 'key', description: 'Manage API keys.' },
  subCommands: { list, ls: list, create, rm, delete: rm, scopes },
});
