import { defineCommand } from 'citty';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { delimiter, join, resolve } from 'node:path';
import { GLOBAL_ARGS, handler, note, sdk } from '../util';
import { render, paint, type Column } from '../output';
import { CliError } from '../context';
import { parseJsonc } from '@platinum-dev/sdk';

// WORKERS: the folder a cell boots from.
//
// `deploy` drives STOCK `celld deploy` against the worker's storage endpoint
// (POST /v1/workers/:name/storage-credentials): every binding, asset, queue
// consumer, cron, Python and Wasm module deploys exactly as it would to a
// self-hosted celld fleet. Without a celld binary it falls back to the API's
// one-module upload, which can express Durable Objects, services and vars —
// and refuses, by name, a project that declares anything else.
export const COLS: Column[] = [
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

/** The project's own wrangler config — celld reads exactly this file. */
export function readWrangler(dir: string): { config: any; file: string } {
  for (const f of ['wrangler.jsonc', 'wrangler.json']) {
    const p = join(dir, f);
    if (existsSync(p)) return { config: parseJsonc(readFileSync(p, 'utf8')), file: p };
  }
  throw new CliError('no wrangler config', `expected ${join(dir, 'wrangler.jsonc')} or wrangler.json (celld does not read wrangler.toml)`);
}

/**
 * The celld `pt worker deploy` drives: PT_CELLD, else `celld` on PATH. The
 * version is celld's to check — it refuses a deployment feature it lacks — so
 * any celld that runs is used.
 */
export function findCelld(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PT_CELLD) return existsSync(env.PT_CELLD) ? env.PT_CELLD : null;
  for (const d of (env.PATH ?? '').split(delimiter)) {
    const p = join(d, 'celld');
    try { if (statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

/**
 * Wrangler keys only `celld deploy` can deploy. The API's one-module upload
 * would drop each of them on the floor — the Worker would deploy, and its
 * env.KV would be undefined at the first request.
 */
export const CELLD_ONLY_KEYS = ['kv_namespaces', 'r2_buckets', 'queues', 'workflows', 'd1_databases', 'assets', 'triggers', 'worker_loaders', 'containers', 'define', 'rules'];
export function celldOnlyKeys(config: any): string[] {
  return CELLD_ONLY_KEYS.filter((k) => config?.[k] !== undefined && !(Array.isArray(config[k]) && config[k].length === 0));
}

/** Run `celld deploy` with the credential in the ENVIRONMENT — never on a command line another user can read. */
export function runCelldDeploy(celld: string, dir: string, cred: { bucket: string; endpoint: string; region: string; access_key_id: string; secret_access_key: string }, extra: string[] = []): Promise<number> {
  // The caller's own AWS setup must not leak into this deploy: an ambient
  // session token would be signed into every request, and an ambient endpoint
  // or profile could point celld somewhere other than the worker.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^AWS_(SESSION_TOKEN|SECURITY_TOKEN|PROFILE|ENDPOINT_URL.*|ENDPOINT|DEFAULT_REGION|WEB_IDENTITY_TOKEN_FILE|ROLE_ARN|CONTAINER_.*)$/.test(k)) delete env[k];
  Object.assign(env, { AWS_ACCESS_KEY_ID: cred.access_key_id, AWS_SECRET_ACCESS_KEY: cred.secret_access_key, AWS_REGION: cred.region });
  return new Promise((resolveExit, reject) => {
    const child = spawn(celld, ['deploy', dir, '--bucket', cred.bucket, '--endpoint', cred.endpoint, '--region', cred.region, ...extra], { stdio: 'inherit', env });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolveExit(code ?? (signal ? 128 : 1)));
  });
}

const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Deploy a wrangler project to a Worker (stock `celld deploy`; it activates the new version).' },
  args: {
    ...GLOBAL_ARGS,
    dir: { type: 'positional', description: 'Project directory (wrangler.json[c])', required: false },
    name: { type: 'string', description: 'Worker name (default: the wrangler `name`)' },
    'dry-run': { type: 'boolean', description: 'Build and check with celld; upload nothing' },
    bundle: { type: 'string', description: 'Without celld only: the built single module to upload (default: the wrangler `main`)' },
    'no-activate': { type: 'boolean', description: 'Without celld only: upload, print the version, do not activate' },
  },
  run: handler(async (ctx, args) => {
    const dir = resolve(String(args.dir ?? '.'));
    const { config: wrangler } = readWrangler(dir);
    const name = String(args.name ?? wrangler.name ?? '');
    if (!name) throw new CliError('no worker name', 'pass --name or set `name` in wrangler config');
    // citty parses --no-activate as activate=false, not no-activate=true.
    const noActivate = args['no-activate'] === true || args.activate === false;
    const client = sdk(ctx);
    const celld = findCelld();
    if (celld) {
      if (noActivate || args.bundle) throw new CliError('--no-activate/--bundle are for the upload without celld', '`celld deploy` builds from the project and moves the pointer itself');
      const cred = await client.workers.storageCredentials(name);
      note(ctx, paint.dim(`celld deploy → worker ${name} (${cred.endpoint})`));
      const code = await runCelldDeploy(celld, dir, cred, args['dry-run'] ? ['--dry-run'] : []);
      if (code !== 0) throw new CliError(`celld deploy exited ${code}`);
      if (args['dry-run']) return;
      return render(await client.workers.get(name), ctx.output);
    }

    const needs = celldOnlyKeys(wrangler);
    if (needs.length) {
      throw new CliError(`this project declares ${needs.join(', ')} — only \`celld deploy\` can deploy ${needs.length === 1 ? 'it' : 'them'}`,
        'install celld v0.6.3 (https://github.com/denoland/celld/releases/tag/v0.6.3) and esbuild on PATH, or set PT_CELLD to its path');
    }
    if (args['dry-run']) throw new CliError('--dry-run needs celld', 'install celld or set PT_CELLD');
    const bundlePath = resolve(dir, String(args.bundle ?? wrangler.main ?? ''));
    if (!args.bundle && !wrangler.main) throw new CliError('no module to upload', 'pass --bundle <built file> or set `main` in wrangler config');
    if (!existsSync(bundlePath)) throw new CliError('module not built', `${bundlePath} does not exist — bundle it into one ESM file first (\`npx esbuild <main> --bundle --format=esm\`)`);
    const bundle = new Uint8Array(readFileSync(bundlePath));
    const { manifestFromWrangler } = await import('@platinum-dev/sdk');
    const v = await client.workers.deployVersion(name, { bundle, manifest: manifestFromWrangler(wrangler) });
    if (noActivate) return render(v, ctx.output);
    render(await client.workers.activate(name, v.version), ctx.output);
  }),
});

const activate = defineCommand({
  meta: { name: 'activate', description: 'Point a Worker at an uploaded version (running cells adopt it within 30 s).' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', description: 'Worker name', required: true }, version: { type: 'positional', description: 'Version (16 hex)', required: true } },
  run: handler(async (ctx, args) => render(await sdk(ctx).workers.activate(String(args.name), String(args.version)), ctx.output)),
});

const credentials = defineCommand({
  meta: { name: 'credentials', description: 'A short-lived S3 credential for a Worker\'s folder, for celld tooling (`celld deploy`, `celld r2`, `celld cell list`).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', description: 'Worker name', required: true },
    ttl: { type: 'string', description: 'Lifetime in seconds (60-43200, default 3600)' },
    env: { type: 'boolean', description: 'Print `export` lines for eval: the credential and the fleet, so celld needs no flags' },
  },
  run: handler(async (ctx, args) => {
    const ttlSeconds = args.ttl === undefined ? undefined : Number(args.ttl);
    if (ttlSeconds !== undefined && !(Number.isInteger(ttlSeconds) && ttlSeconds >= 60 && ttlSeconds <= 43200)) throw new CliError('--ttl is 60-43200 seconds');
    const c = await sdk(ctx).workers.storageCredentials(String(args.name), { ttlSeconds });
    if (!args.env) return render(c, ctx.output);
    process.stdout.write([
      `export AWS_ACCESS_KEY_ID='${c.access_key_id}'`,
      `export AWS_SECRET_ACCESS_KEY='${c.secret_access_key}'`,
      `export AWS_REGION='${c.region}'`,
      // The fleet itself: celld r2, celld cell list and celld deploy read these
      // when no --bucket / --endpoint is given.
      `export CELLD_BUCKET='${c.bucket}'`,
      `export S3_ENDPOINT='${c.endpoint}'`,
      `# celld r2 list <bucket_name> · celld cell list · celld deploy .   (expires ${c.expires_at})`,
      '',
    ].join('\n'));
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a Worker: every version and everything its cells stored. Refused while it has cells.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', description: 'Worker name', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`/v1/workers/${encodeURIComponent(String(args.name))}`) as { name: string; deleted_objects: number };
    note(ctx, paint.green('✓') + ` deleted worker ${r.name} (${r.deleted_objects} objects)`);
  }),
});

export const workerCommand = defineCommand({
  meta: { name: 'worker', description: 'Deploy and manage Workers (the folder a cell boots from).' },
  subCommands: { list, ls: list, get, deploy, activate, credentials, rm, delete: rm },
});
