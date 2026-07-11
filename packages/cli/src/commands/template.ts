import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

const st = (s: string) => s === 'ready' ? paint.green(s) : /fail/.test(s) ? paint.red(s) : paint.yellow(s);
const COLS: Column[] = [
  { key: 'name' },
  { key: 'version', get: (r) => r.version || '-' },
  { key: 'state', get: (r) => st(String(r.state ?? '-')) },
  { key: 'id' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List templates.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/templates'), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one template.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/templates/${args.id}`), ctx.output)),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a template.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/templates/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const templateCommand = defineCommand({
  meta: { name: 'template', description: 'Manage VM templates. (Build via `pt api POST /v1/templates/from-image …`.)' },
  subCommands: { list, ls: list, get, rm, delete: rm },
});
