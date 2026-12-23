// `pt browser extension …`: the organization's Chrome extensions (POST/GET/DELETE
// /v1/browsers/extensions). Its lines are read strictly (browserStrict.ts).
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note } from '../util';
import { CliError } from '../context';
import { render, paint, termSafe, type Column } from '../output';
import { bytes, morePages } from './browser';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'version' },
  { key: 'restricted', header: 'restricted browsers', get: (r) => (r.restricted_blockers?.length ? 'refuse it' : 'take it') },
  { key: 'size', get: (r) => bytes(Number(r.size_bytes) || 0) },
  { key: 'created_at' },
];
const EXTENSION_ID = { type: 'positional', required: true, description: 'Extension id (bex_…)' } as const;

const upload = defineCommand({
  meta: { name: 'upload', description: 'Upload a Chrome extension: a CRX, or a zip of its folder (manifest_version 3, at most 10 MiB).' },
  args: {
    ...GLOBAL_ARGS,
    file: { type: 'positional', required: true, description: 'The .crx or .zip file' },
    name: { type: 'string', description: 'A name of your own (default: the manifest\'s)' },
    'allow-permissions': { type: 'string', description: 'Comma-separated dangerous permissions you allow it: debugger, nativeMessaging, proxy, privacy. It is refused when it asks for one you do not name' },
  },
  run: handler(async (ctx, args) => {
    const file = String(args.file);
    let data: Uint8Array;
    try { data = readFileSync(file); } catch (e) {
      throw new CliError(`cannot read ${termSafe(file)}: ${(e as Error).message}`, (e as NodeJS.ErrnoException).code === 'EISDIR' ? 'zip the folder and upload the zip' : undefined);
    }
    render(await ctx.client.post('/v1/browsers/extensions', data, { name: args.name, allow_permissions: args['allow-permissions'] }), ctx.output);
  }),
});
const list = defineCommand({
  meta: { name: 'list', description: 'List extensions, newest first.' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Page size (1-200, default 50)' }, offset: { type: 'string', description: 'Rows to skip' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/browsers/extensions', { limit: args.limit, offset: args.offset });
    render(ctx.output === 'table' ? r.rows : r, ctx.output, COLS);
    morePages(ctx, r, args.offset);
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one extension: its permissions, and why a restricted browser would refuse it.' },
  args: { ...GLOBAL_ARGS, id: EXTENSION_ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/browsers/extensions/${args.id}`), ctx.output)),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete an extension. A browser created with it keeps its copy.' },
  args: { ...GLOBAL_ARGS, id: EXTENSION_ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`/v1/browsers/extensions/${args.id}`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

export const browserExtensionCommand = defineCommand({
  meta: { name: 'extension', description: 'Manage your organization\'s Chrome extensions, which a browser loads at create.' },
  subCommands: { upload, list, ls: list, get, rm, delete: rm },
});
