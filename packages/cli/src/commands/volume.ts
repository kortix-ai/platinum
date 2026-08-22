import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

// Accept both legacy camelCase rows and the public snake_case projection while
// older control planes roll forward.
const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || '-' },
  { key: 'type', get: (r) => r.type || 'local' },
  { key: 'size_gb', header: 'size(gb)', get: (r) => r.size_gb ?? r.sizeGb ?? '-' },
  { key: 'state', get: (r) => r.state || '-' },
  { key: 'attachments', get: (r) => r.attachment_count ?? r.attachments?.length ?? (r.attachedTo ?? r.attached_to ? 1 : 0) },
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
  meta: { name: 'create', description: 'Create a named Local or Shared Volume.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', required: true, description: 'Unique name within the organization' },
    type: { type: 'string', default: 'local', description: 'local or shared' },
    size: { type: 'string', required: true, description: 'Size in GB (1-500)' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    sandbox: { type: 'string', description: "Pin to this sandbox's host (hot-attaches if it's running)" },
    host: { type: 'string', description: 'Pin to this host id instead' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { name: args.name, type: args.type, size_gb: Number(args.size) };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args.host) body.host_id = args.host;
    render(await ctx.client.post('/v1/volumes', body), ctx.output);
  }),
});
const attach = defineCommand({
  meta: { name: 'attach', description: 'Attach a volume to a running sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    sandbox: { type: 'string', required: true, description: 'Sandbox id to attach to' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    subpath: { type: 'string', description: 'Relative subdirectory (Shared Volume only)' },
    mode: { type: 'string', default: 'rw', description: 'rw or ro (Shared Volume only)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { sandbox_id: args.sandbox };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.subpath) body.subpath = args.subpath;
    if (args.mode) body.mode = args.mode;
    render(await ctx.client.post(`/v1/volumes/${args.id}/attach`, body), ctx.output);
  }),
});
const detach = defineCommand({
  meta: { name: 'detach', description: 'Detach a volume from its sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, sandbox: { type: 'string', description: 'Required when a Shared Volume has multiple attachments' }, 'mount-path': { type: 'string', description: 'Required with --sandbox for a specific attachment' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args['mount-path']) body.mount_path = args['mount-path'];
    render(await ctx.client.post(`/v1/volumes/${args.id}/detach`, body), ctx.output);
  }),
});
const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume without moving its data.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.patch(`/v1/volumes/${args.id}`, { name: args.name }), ctx.output)),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/volumes/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes.' },
  subCommands: { list, ls: list, get, create, rename, attach, detach, rm, delete: rm },
});
