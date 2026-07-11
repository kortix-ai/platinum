import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const st = (s: string) => s === 'running' ? paint.green(s) : /fail/.test(s) ? paint.red(s) : paint.yellow(s);
const COLS: Column[] = [
  { key: 'slug' },
  { key: 'state', get: (r) => st(String(r.state ?? '-')) },
  { key: 'url', get: (r) => (r.url ? String(r.url).replace(/^https?:\/\//, '') : '-') },
  { key: 'id' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List apps.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/apps'), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}`), ctx.output)),
});
const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Trigger a new deployment.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/apps/${args.id}/deploy`, {}); note(ctx, paint.green('✓') + ` deploy queued for ${args.id}`); }),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'Show recent app logs.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/apps/${args.id}/logs`);
    process.stdout.write(typeof r === 'string' ? r : (r?.logs ?? JSON.stringify(r, null, 2)) + '\n');
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete an app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/apps/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const appCommand = defineCommand({
  meta: { name: 'app', description: 'Manage on-demand apps.' },
  subCommands: { list, ls: list, get, deploy, logs, rm, delete: rm },
});
