import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'url' },
  { key: 'events', get: (r) => (r.events || ['*']).join(',') },
  { key: 'status', get: (r) => (r.enabled === false ? paint.yellow('paused') : paint.green('active')) },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List webhooks.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/webhooks'), ctx.output, COLS)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Add a webhook endpoint (secret shown once).' },
  args: { ...GLOBAL_ARGS, url: { type: 'string', required: true, description: 'Endpoint URL (https)' }, events: { type: 'string', description: 'Comma-separated events (default *)' } },
  run: handler(async (ctx, args) => {
    const events = args.events ? String(args.events).split(',').map((s) => s.trim()) : ['*'];
    const r = await ctx.client.post('/v1/webhooks', { url: args.url, events });
    if (ctx.output !== 'table') return render(r, ctx.output);
    const secret = r.secret_returned_once ?? r.secret;
    note(ctx, paint.green('✓') + ` added ${r.url || args.url}`);
    if (secret) { process.stdout.write(secret + '\n'); note(ctx, paint.dim('  signing secret — shown once')); }
  }),
});
const test = defineCommand({
  meta: { name: 'test', description: 'Send a test event.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/webhooks/${args.id}/test`, {}); note(ctx, paint.green('✓') + ' test event sent'); }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a webhook.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/webhooks/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const webhookCommand = defineCommand({
  meta: { name: 'webhook', description: 'Manage webhooks.' },
  subCommands: { list, ls: list, create, test, rm, delete: rm },
});
