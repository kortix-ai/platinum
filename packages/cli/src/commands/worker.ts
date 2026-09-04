import { defineCommand } from 'citty';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GLOBAL_ARGS, handler, note, sdk } from '../util';
import { render, paint, type Column } from '../output';
import { CliError } from '../context';
import { parseJsonc } from '@platinum-dev/sdk';

// WORKERS: the folder a cell boots from, deployed through the API — no
// storage credentials, no celld binary. `deploy` reads the project's wrangler
// config and the module it already built; the SDK derives celld's manifest.
const COLS: Column[] = [
  { key: 'name' },
  { key: 'version', get: (r) => r.version || paint.dim('-') },
  { key: 'script', get: (r) => r.script_name || paint.dim('-') },
  { key: 'cells', get: (r) => String(Array.isArray(r.cells) ? r.cells.length : r.cells ?? 0) },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List Workers: active version and cell count.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render((await sdk(ctx).workers.list()).workers, ctx.output, COLS)),
});

const get = defineCommand({
  meta: { name: 'get', description: 'One Worker: active version and the cells serving it.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', description: 'Worker name', required: true } },
  run: handler(async (ctx, args) => render(await sdk(ctx).workers.get(String(args.name)), ctx.output)),
});

function readWrangler(dir: string): any {
  for (const f of ['wrangler.jsonc', 'wrangler.json']) {
    const p = join(dir, f);
    if (existsSync(p)) return parseJsonc(readFileSync(p, 'utf8'));
  }
  throw new CliError('no wrangler config', `expected ${join(dir, 'wrangler.jsonc')} or wrangler.json`);
}

const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Upload the built module for a Worker and activate it.' },
  args: {
    ...GLOBAL_ARGS,
    dir: { type: 'positional', description: 'Project directory (wrangler.json[c] + the built module)', required: false },
    name: { type: 'string', description: 'Worker name (default: the wrangler `name`)' },
    bundle: { type: 'string', description: 'Built module path (default: the wrangler `main`)' },
    'no-activate': { type: 'boolean', description: 'Upload only; print the version' },
  },
  run: handler(async (ctx, args) => {
    const dir = resolve(String(args.dir ?? '.'));
    const wrangler = readWrangler(dir);
    const name = String(args.name ?? wrangler.name ?? '');
    if (!name) throw new CliError('no worker name', 'pass --name or set `name` in wrangler config');
    const bundlePath = resolve(dir, String(args.bundle ?? wrangler.main ?? ''));
    if (!args.bundle && !wrangler.main) throw new CliError('no module to upload', 'pass --bundle <built file> or set `main` in wrangler config');
    if (!existsSync(bundlePath)) throw new CliError('module not built', `${bundlePath} does not exist — build first (esbuild), then deploy`);
    const bundle = new Uint8Array(readFileSync(bundlePath));
    const client = sdk(ctx);
    const { manifestFromWrangler } = await import('@platinum-dev/sdk');
    const v = await client.workers.deployVersion(name, { bundle, manifest: manifestFromWrangler(wrangler) });
    if (args['no-activate']) return render(v, ctx.output);
    const a = await client.workers.activate(name, v.version);
    if (a.restart_required && a.cells.length) note(ctx, `${a.cells.length} cell(s) serve ${name}; on celld 0.3.0 restart them to load ${a.version}: ${a.cells.map((c) => c.id).join(', ')}`);
    render(a, ctx.output);
  }),
});

const activate = defineCommand({
  meta: { name: 'activate', description: 'Point a Worker at an uploaded version.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', description: 'Worker name', required: true }, version: { type: 'positional', description: 'Version (16 hex)', required: true } },
  run: handler(async (ctx, args) => render(await sdk(ctx).workers.activate(String(args.name), String(args.version)), ctx.output)),
});

export const workerCommand = defineCommand({
  meta: { name: 'worker', description: 'Deploy and manage Workers (the folder a cell boots from).' },
  subCommands: { list, ls: list, get, deploy, activate },
});
