import { defineCommand } from 'citty';
import { GLOBAL_ARGS, forwardsArgs, handler, note, portSegment, resourceIdSegment } from '../util';
import { render, paint, type Column } from '../output';
import { openUrl } from '../browser';
import { CliError, type Ctx } from '../context';
import { dockerfileOf, exposedPort, isFolder, pack, slugOf } from './appFolder';
import { execOutcome } from './sandbox';

const st = (s: string) => s === 'running' || s === 'live' ? paint.green(s) : /fail/.test(s) ? paint.red(s) : paint.yellow(s);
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
/** "K=V,K2=V2" as the API's env map. */
export function parseEnv(raw: unknown, flag: string, secret = false): Record<string, { value: string; secret?: boolean }> {
  const env: Record<string, { value: string; secret?: boolean }> = {};
  for (const kv of String(raw ?? '').split(',').filter(Boolean)) {
    const i = kv.indexOf('=');
    if (i < 1) throw new CliError(`--${flag}: "${kv}" is not KEY=value`);
    env[kv.slice(0, i)] = { value: kv.slice(i + 1), ...(secret ? { secret: true } : {}) };
  }
  return env;
}

const SOURCE_ARGS = {
  image: { type: 'string', description: 'Container image, e.g. nginx:1.27' },
  repo: { type: 'string', description: 'Git repository URL, e.g. https://github.com/me/app' },
  branch: { type: 'string', description: 'Branch or tag (default: the repository\'s default branch)' },
  dockerfile: { type: 'string', description: 'Path of the Dockerfile in the repository' },
  subdir: { type: 'string', description: 'Directory of the app in the repository' },
  connection: { type: 'string', description: 'GitHub connection id, for a private repository' },
} as const;

/** The source the flags name, or undefined when they name none. */
export function sourceOf(args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (args.image && args.repo) throw new CliError('--image and --repo are two different sources; give one');
  if (args.image) return { kind: 'image', image: args.image };
  const git = { ref: args.branch, dockerfile: args.dockerfile, subdir: args.subdir, connection_id: args.connection };
  if (args.repo) return { kind: 'git', repo: args.repo, ...Object.fromEntries(Object.entries(git).filter(([, v]) => v !== undefined)) };
  if (Object.values(git).some((v) => v !== undefined)) throw new CliError('--branch, --dockerfile, --subdir and --connection go with --repo');
  return undefined;
}

type Deployment = { id: string; seq: number; status: string };
const OVER = ['live', 'superseded', 'failed', 'cancelled'];

/** Print a release's log as it comes and return the release once it ended. */
async function follow(ctx: Ctx, app: string, id: string): Promise<any> {
  for (let cursor = 0; ;) {
    const page = await ctx.client.get(`/v1/apps/${app}/deployments/${id}/logs?cursor=${cursor}`);
    if (page.text) process.stderr.write(page.text);
    cursor = page.cursor;
    if (page.done) return ctx.client.get(`/v1/apps/${app}/deployments/${id}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Say a release was queued; with --wait, follow it and fail unless it went live. */
async function queued(ctx: Ctx, args: Record<string, unknown>, app: string, d: Deployment | undefined, what: string): Promise<void> {
  if (!d) return note(ctx, paint.yellow('•') + ` ${what}: nothing to deploy`);
  note(ctx, paint.green('✓') + ` ${what} as release ${d.seq} (${d.id})`);
  if (!args.wait) return;
  const end = await follow(ctx, app, d.id);
  if (end.status === 'live') return note(ctx, paint.green('✓') + ` release ${end.seq} is live`);
  throw new CliError(`release ${end.seq} ${end.status}${end.error ? `: ${end.error.message}` : ''}`, end.error?.hint ?? undefined);
}
const WAIT_ARG = { wait: { type: 'boolean', description: 'Follow the build and wait until it is live' } } as const;

const RUNTIME_ARGS = {
  'health-path': { type: 'string', description: 'Health check path (default /); it must answer 2xx or 3xx' },
  env: { type: 'string', description: 'Runtime env "K=V,K2=V2"' },
  secret: { type: 'string', description: 'Runtime secrets "K=V,K2=V2" (never shown again)' },
  'build-env': { type: 'string', description: 'Build variables "K=V,K2=V2" (in the build\'s RUN steps, not in the image)' },
  cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MB' },
} as const;
/** How a new app runs, from the flags `create` and a folder's first deploy share. */
function firstBody(args: Record<string, any>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args['health-path']) body.health_path = args['health-path'];
  if (args.cpu) body.cpu = Number(args.cpu);
  if (args.ram) body.ram_mb = Number(args.ram);
  if (args.env || args.secret) body.runtime_env = { ...parseEnv(args.env, 'env'), ...parseEnv(args.secret, 'secret', true) };
  if (args['build-env']) body.build_env = parseEnv(args['build-env'], 'build-env');
  return body;
}

const create = defineCommand({
  meta: { name: 'create', description: 'Create an app from a container image or a git repository, and deploy it.' },
  args: {
    ...GLOBAL_ARGS,
    slug: { type: 'positional', required: true, description: 'DNS label (lowercase, hyphens)' },
    ...SOURCE_ARGS,
    port: { type: 'string', required: true, description: 'Port the app listens on (0.0.0.0)' },
    ...RUNTIME_ARGS, region: { type: 'string' },
    ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    const source = sourceOf(args);
    if (!source) throw new CliError('give the app a source: --image nginx:1.27 or --repo https://github.com/me/app');
    const body: Record<string, unknown> = { ...firstBody(args), slug: args.slug, source, port: Number(args.port) };
    if (args.region) body.region = args.region;
    const r = await ctx.client.post('/v1/apps', body);
    note(ctx, paint.green('✓') + ` created ${r.slug || args.slug} → ${r.id || ''}`);
    await queued(ctx, args, r.id, r.deployment, 'deploying');
    render(r, ctx.output);
  }),
});
const FIRST_ONLY = ['port', 'health-path', 'env', 'secret', 'build-env', 'cpu', 'ram'] as const;

/** Pack the folder, upload it and deploy it: to the app it names, which the first deploy creates. */
async function deployFolder(ctx: Ctx, dir: string, args: Record<string, any>): Promise<void> {
  if (args.image || args.repo || args.branch || args.subdir || args.connection) throw new CliError('a folder is the source; leave --image, --repo and their options out');
  const slug = args.app ?? slugOf(dir);
  const dockerfile = dockerfileOf(dir, args.dockerfile);
  const app = (await ctx.client.get('/v1/apps')).find((a: any) => a.slug === slug || (args.app && a.id === args.app));
  const port = args.port ? Number(portSegment(args.port)) : exposedPort(dockerfile);
  if (app) {
    // An app that deploys from elsewhere and only shares the folder's name is not replaced by accident.
    if (!args.app && app.source?.kind !== 'source') throw new CliError(`the app ${slug} deploys from ${app.source?.kind === 'git' ? 'a repository' : 'an image'}`, `to replace that with this folder: --app ${slug}; for another app: --app other-name`);
    const given = FIRST_ONLY.filter((k) => args[k] !== undefined);
    if (given.length) throw new CliError(`${given.map((k) => `--${k}`).join(', ')}: only for an app's first deploy, and ${slug} exists`, 'change variables with `pt app env`, the rest in the app\'s settings');
  } else if (!port) throw new CliError('which port does the app listen on?', 'give --port 3000, or add EXPOSE to the Dockerfile');

  const packed = await pack(dir);
  if (packed.left.length) note(ctx, paint.yellow('•') + ` left out ${packed.left.join(', ')}; set them with --secret or \`pt app env\``);
  const up = await ctx.client.post('/v1/templates/from-build/presign', {});
  const put = await fetch(up.upload_url, { method: 'PUT', body: new Uint8Array(packed.bytes) });
  if (!put.ok) throw new CliError(`the upload failed (${put.status})`, 'try again');
  note(ctx, paint.green('✓') + ` uploaded ${packed.files} files (${(packed.bytes.length / 1024 ** 2).toFixed(1)} MB)`);

  const source = { kind: 'source', context_s3_key: up.context_s3_key, ...(args.dockerfile ? { dockerfile: args.dockerfile } : {}) };
  const r = app ? await ctx.client.post(`/v1/apps/${app.id}/deploy`, { source }) : await ctx.client.post('/v1/apps', { ...firstBody(args), slug, port, source });
  const now = app ?? r;
  await queued(ctx, args, now.id, r.deployment, `${app ? 'deploying' : 'created'} ${slug}`);
  if (now.url) note(ctx, `  ${now.url}`);
  render(r, ctx.output);
}

const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Deploy a folder (`pt app deploy .`), or an app again: its source as it is now, or a new one.' },
  args: {
    ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'A folder with a Dockerfile, or an app id' }, ...SOURCE_ARGS,
    app: { type: 'string', description: 'Folder only: the app to deploy to (default: the folder\'s name); created if there is none' },
    port: { type: 'string', description: 'Folder, first deploy: port the app listens on (default: the Dockerfile\'s EXPOSE)' },
    ...RUNTIME_ARGS, ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    if (isFolder(args.id)) return deployFolder(ctx, args.id, args);
    const id = resourceIdSegment(args.id);
    const source = sourceOf(args);
    const only = ['app', ...FIRST_ONLY].filter((k) => args[k] !== undefined);
    if (only.length) throw new CliError(`${only.map((k) => `--${k}`).join(', ')}: only when deploying a folder`, 'for a folder give its path, e.g. `pt app deploy .`');
    const r = await ctx.client.post(`/v1/apps/${id}/deploy`, source ? { source } : {});
    await queued(ctx, args, id, r.deployment, 'queued');
  }, { resourceIds: false }),
});
const env = defineCommand({
  meta: { name: 'env', description: 'Set or remove runtime variables. Deploys again; what you do not name stays.' },
  args: {
    ...GLOBAL_ARGS, id: { type: 'positional', required: true },
    set: { type: 'string', description: '"K=V,K2=V2"' },
    secret: { type: 'string', description: 'Secrets "K=V,K2=V2" (never shown again)' },
    unset: { type: 'string', description: '"K,K2"' },
    ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    const app = await ctx.client.get(`/v1/apps/${args.id}`);
    if (!args.set && !args.secret && !args.unset) return render(app.runtime_env, ctx.output);
    const kept = Object.fromEntries(Object.keys(app.runtime_env ?? {}).map((k) => [k, { keep: true }]));
    const gone = Object.fromEntries(String(args.unset ?? '').split(',').filter(Boolean).map((k) => [k, null]));
    const r = await ctx.client.patch(`/v1/apps/${args.id}`, { runtime_env: { ...kept, ...parseEnv(args.set, 'set'), ...parseEnv(args.secret, 'secret', true), ...gone } });
    await queued(ctx, args, args.id, r.deployment, 'saved, deploying');
  }),
});
const cancel = defineCommand({
  meta: { name: 'cancel', description: 'Cancel a deployment that has not gone live (default: the one running).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, deployment: { type: 'string', description: 'Deployment id' } },
  run: handler(async (ctx, args) => {
    let d = args.deployment as string | undefined;
    if (!d) d = (await ctx.client.get(`/v1/apps/${args.id}/deployments`)).find((x: Deployment) => !OVER.includes(x.status))?.id;
    if (!d) throw new CliError('nothing is deploying');
    await ctx.client.post(`/v1/apps/${args.id}/deployments/${resourceIdSegment(d, 'deployment id')}/cancel`, {});
    note(ctx, paint.green('✓') + ` cancelled ${d}`);
  }),
});
const deployments = defineCommand({
  meta: { name: 'deployments', description: 'List an app\'s deployments (release history).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}/deployments`), ctx.output, [
    { key: 'seq', header: 'release' }, { key: 'status', get: (d) => st(String(d.status ?? '-')) }, { key: 'trigger' },
    { key: 'commit', get: (d) => (d.commit ? `${d.commit.sha.slice(0, 7)}${d.commit.branch ? ` ${d.commit.branch}` : ''}` : '-') },
    { key: 'createdAt', header: 'created', get: (d) => (d.createdAt || d.created_at || '').slice(0, 19).replace('T', ' ') }, { key: 'id' },
  ])),
});
const rollback = defineCommand({
  meta: { name: 'rollback', description: 'Roll back to a previous release (default: the last one).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, release: { type: 'string', description: 'Release number (seq) to roll back to' }, ...WAIT_ARG },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/apps/${args.id}/rollback`, args.release ? { to_release: Number(args.release) } : {});
    await queued(ctx, args, args.id, r.deployment, `rolling back to release ${r.rolling_back_to}`);
    note(ctx, paint.dim('auto-deploy is paused until you deploy by hand'));
  }),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'Show the app\'s own recent output, or a deployment\'s build log.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, deployment: { type: 'string', description: 'Deployment id: its build log, followed until it ends' } },
  run: handler(async (ctx, args) => {
    if (args.deployment) { await follow(ctx, args.id, resourceIdSegment(args.deployment, 'deployment id')); return; }
    const r = await ctx.client.get(`/v1/apps/${args.id}/logs`);
    process.stdout.write((typeof r === 'string' ? r : (r?.logs ?? JSON.stringify(r, null, 2))) + '\n');
  }),
});
/** The argv `pt app exec` sends: one operand is a shell command line, run as
 *  written; several are a program and its arguments, sent as they are. */
export function appExecCmd(args: { _?: unknown[]; command?: unknown }): string[] {
  const words = (Array.isArray(args._) ? args._ : []).slice(1).map(String);
  return words.length <= 1 ? ['sh', '-c', String(args.command)] : words;
}

/** A flag's values, [] when it was not given. Given bare it reads as '' (`--no-x` as
 *  false): refused, or the command would run without what was asked for. */
function flagValues(args: Record<string, unknown>, name: string): string[] {
  if (args[name] === undefined) return [];
  const all = [args[name]].flat();
  if (all.some((v) => typeof v !== 'string' || v === '')) throw new CliError(`--${name} needs a value`);
  return all as string[];
}
function flagValue(args: Record<string, unknown>, name: string): string | undefined {
  const all = flagValues(args, name);
  if (all.length > 1) throw new CliError(`--${name} was given ${all.length} times; give it once`);
  return all[0];
}

/** Refuses `--cwd=` and the like before the `--`: the parser gives an empty
 *  assignment the NEXT word, so `--cwd= echo whoami` ran whoami in echo/. */
export function refuseEmptyAssignments(rawArgs: string[]): void {
  const dd = rawArgs.indexOf('--');
  const bare = (dd < 0 ? rawArgs : rawArgs.slice(0, dd)).find((a) => /^-[^=]+=$/.test(a));
  if (bare) throw new CliError(`${bare.slice(0, -1)} needs a value`);
}

/** `--env "K=V,K2=V2"`, repeatable, as the plain map /exec takes. */
export function execEnv(args: Record<string, unknown>): Record<string, string> | undefined {
  const all = flagValues(args, 'env');
  if (!all.length) return undefined;
  const env = Object.entries(parseEnv(all.join(','), 'env')).map(([k, v]) => [k, v.value]);
  if (!env.length) throw new CliError('--env needs KEY=value');
  return Object.fromEntries(env);
}

/** `--timeout` seconds as the API's `timeout_ms` (undefined = its default, 30 s). */
export function execTimeout(args: Record<string, unknown>): number | undefined {
  const raw = flagValue(args, 'timeout');
  if (raw === undefined) return undefined;
  const secs = Number(raw);
  if (!Number.isFinite(secs) || secs <= 0) throw new CliError('--timeout must be a positive number of seconds');
  return Math.max(Math.round(secs * 1000), 100);
}

const exec = forwardsArgs(defineCommand({
  meta: {
    name: 'exec',
    description: "Run a command in the app's live VM: `pt app exec ID 'cmd | pipe'` or `pt app exec ID -- cmd arg…`. "
      + 'Waits for it (default deadline 30s, --timeout to raise it, about 85s at most). Each of stdout and stderr returns at most 1 MiB.',
  },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'App id' },
    // Checked in run, so that a word an empty flag took is not reported as a missing command.
    command: { type: 'positional', required: false, description: 'A shell command (one quoted string), or a program and its arguments (put -- first when they have flags)' },
    cwd: { type: 'string', description: 'Directory to run it in' },
    env: { type: 'string', description: 'Variables for this command only "K=V,K2=V2". Repeatable' },
    timeout: { type: 'string', description: 'Command deadline in seconds (default 30; exits 124 when reached)' },
    json: { type: 'boolean', description: 'Print the answer as JSON (same as -o json)' },
  },
  run: handler(async (ctx, args, rawArgs) => {
    refuseEmptyAssignments(rawArgs);
    const id = resourceIdSegment(args.id);
    if (args.command === undefined) throw new CliError('which command?', "e.g. `pt app exec ID 'ls /app'` or `pt app exec ID -- ls -la /app`");
    const body: Record<string, unknown> = { cmd: appExecCmd(args) };
    const cwd = flagValue(args, 'cwd'), env = execEnv(args), timeoutMs = execTimeout(args);
    if (cwd !== undefined) body.cwd = cwd;
    if (env) body.env = env;
    if (timeoutMs !== undefined) body.timeout_ms = timeoutMs;
    const raw = await ctx.client.post(`/v1/apps/${id}/exec`, body);
    const r = execOutcome(raw);
    // Not process.exit(): it drops what a pipe has not taken yet, and an answer can be megabytes.
    process.exitCode = r.exit_code;
    const format = args.json ? 'json' : ctx.output;
    if (format !== 'table') return render(raw, format);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (raw?.truncated) process.stderr.write(paint.yellow('•') + ' output cut at 1 MiB per stream; write it to a file to read it all\n');
    if (r.timed_out) process.stderr.write(paint.red('✗ ') + `command timed out after ${Math.round((timeoutMs ?? 30_000) / 1000)}s\n`);
    else if (r.error && !r.stderr) process.stderr.write(paint.red('✗ ') + r.error + '\n');
  }, { resourceIds: false }),
}));

const open = defineCommand({
  meta: { name: 'open', description: 'Open the app\'s URL in the browser.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const app = await ctx.client.get(`/v1/apps/${args.id}`);
    if (!app.url) throw new CliError('app has no URL yet', 'deploy it first, or check `pt app get`');
    note(ctx, paint.dim('opening ') + app.url);
    openUrl(app.url);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete an app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/apps/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

function lifecycle(name: string, verb: string, done: string) {
  return defineCommand({
    meta: { name, description: `${name[0].toUpperCase() + name.slice(1)} an app.` },
    args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
    run: handler(async (ctx, args) => {
      const r = await ctx.client.post(`/v1/apps/${args.id}/${verb}`, {});
      note(ctx, paint.green('✓') + ` ${done} ${args.id}${r?.deployment ? ` (release ${r.deployment.seq} is booting it again)` : ''}`);
    }),
  });
}

export const appCommand = defineCommand({
  meta: { name: 'app', description: 'Manage on-demand apps.' },
  subCommands: {
    list, ls: list, get, create, deploy, env, deployments, cancel, rollback, logs, exec, open,
    start: lifecycle('start', 'start', 'starting'), stop: lifecycle('stop', 'stop', 'stopped'), restart: lifecycle('restart', 'restart', 'restarting'),
    rm, delete: rm,
  },
});
