import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || '-' },
  { key: 'size_gb', header: 'size(gb)', get: (r) => r.size_gb ?? r.sizeGb ?? '-' },
  { key: 'state', get: (r) => r.state || '-' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/volumes'), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}`), ctx.output)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a volume.' },
  args: { ...GLOBAL_ARGS, size: { type: 'string', required: true, description: 'Size in GB' }, name: { type: 'string', description: 'Name' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post('/v1/volumes', { size_gb: Number(args.size), name: args.name });
    render(r, ctx.output);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/volumes/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes.' },
  subCommands: { list, ls: list, get, create, rm, delete: rm },
});
