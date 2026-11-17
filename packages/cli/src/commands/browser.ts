import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => (r.status === 'running' ? paint.green(r.status) : r.status === 'failed' ? paint.red(r.status) : String(r.status)) },
  { key: 'region', get: (r) => r.region ?? '-' },
];

const ID = { type: 'positional', required: true, description: 'Browser id (brw_…)' } as const;

/** Print the CDP URL alone on stdout in table mode so it pipes; it is a credential. */
function printCdp(ctx: { output: string }, r: any): void {
  if (ctx.output !== 'table') return render(r, ctx.output);
  process.stdout.write(String(r.cdp_url) + '\n');
}

const list = defineCommand({
  meta: { name: 'list', description: 'List browsers.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers', { limit: args.limit, offset: args.offset });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
  }),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a browser and print its CDP URL (a credential).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Browser name' },
    'idle-timeout': { type: 'string', description: 'Minutes idle before auto-pause (0 = never)' },
    region: { type: 'string', description: 'Region' },
    ram: { type: 'string', description: 'Memory in MB: 2048 (default), 4096 or 8192' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.name) body.name = args.name;
    if (args['idle-timeout'] !== undefined) body.idle_timeout_minutes = Number(args['idle-timeout']);
    if (args.region) body.region = args.region;
    if (args.ram) body.ram_mb = Number(args.ram);
    printCdp(ctx, await ctx.client.post('/v1/browsers', body));
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one browser.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/${args.id}`), ctx.output)),
});
const pause = defineCommand({
  meta: { name: 'pause', description: 'Pause a browser. Closes every CDP connection.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/browsers/${args.id}/pause`, {}); note(ctx, paint.green('✓') + ` paused ${args.id}`); }),
});
const resume = defineCommand({
  meta: { name: 'resume', description: 'Resume a browser and print a fresh CDP URL.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => printCdp(ctx, await ctx.client.post(`/v1/browsers/${args.id}/resume`, {}))),
});
const cdpUrl = defineCommand({
  meta: { name: 'cdp-url', description: 'Mint a CDP URL. --rotate invalidates every earlier URL.' },
  args: {
    ...GLOBAL_ARGS,
    id: ID,
    ttl: { type: 'string', description: 'Lifetime in seconds (60-86400, default 3600)' },
    rotate: { type: 'boolean', description: 'Invalidate every earlier CDP URL (browser must be running)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.ttl) body.ttl_seconds = Number(args.ttl);
    if (args.rotate) body.rotate = true;
    printCdp(ctx, await ctx.client.post(`/v1/browsers/${args.id}/cdp-url`, body));
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a browser and its profile permanently.' },
  args: { ...GLOBAL_ARGS, id: ID },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/browsers/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const browserCommand = defineCommand({
  meta: { name: 'browser', description: 'Manage browsers (headless Chromium driven over CDP).' },
  subCommands: { list, ls: list, create, get, pause, resume, 'cdp-url': cdpUrl, rm, delete: rm },
});
