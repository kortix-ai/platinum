import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note, promptHidden, resourceIdSegment } from '../util';
import { render, paint, termLines, termSafe, type Column } from '../output';
import { openUrl, shownLink } from '../browser';
import { readSecretValue } from './secret';
import { CliError, type Ctx } from '../context';
import { listing, readStrict, type Typed } from '../flags';
import { ApiError } from '../client';
import { dockerfileOf, exposedPort, isFolder, isFolderHere, mustBeFolder, mustBeSent, pack, packStatic, slugOf } from './appFolder';
import { APP_FILE, readAppFile } from './appConfig';
import { appLogTarget } from './appLogTarget';
import { orNoProjects, project } from './appProject';
import { changesTo, checkSettings, entriesOf, isProtected, parseEnv, pathNeedsPort, settingsOf, settingsOfExisting, settleReplicas, type EnvIn, type Mounts } from './appSettings';
import { envFileOf, setFrom } from './appEnvFile';

// Flags are read strictly here (../flags.ts): each command takes what its `args` declare and refuses anything else.

/** A state's colour. Given to a column as `color`: a painted cell value would be made terminal-safe, escapes and all. */
const tone = (s: string) => s === 'running' || s === 'live' || s === 'active' ? paint.green : s === 'sleeping' || s === 'verified' ? paint.cyan : /fail|suspended/.test(s) ? paint.red : paint.yellow;
const stateCol = (key: string, header?: string): Column => ({ key, header, get: (r) => String(r[key] ?? '-'), color: (r) => tone(String(r[key] ?? '-')) });
const COLS: Column[] = [
  { key: 'slug' },
  stateCol('state'),
  { key: 'url', get: (r) => (r.url ? String(r.url).replace(/^https?:\/\//, '') : '-') },
  { key: 'id' },
];

/** Every app of the organization, newest first. An API from before the list had pages gives the newest 200 at most. */
async function allApps(ctx: Ctx): Promise<any[]> {
  const all: any[] = [];
  for (let cursor = ''; ;) {
    const page = await ctx.client.get(`/v1/apps?limit=200${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
    if (Array.isArray(page)) return page;
    all.push(...page.apps);
    if (!page.next_cursor) return all;
    cursor = page.next_cursor;
  }
}

const list = defineCommand({
  meta: { name: 'list', description: 'List apps.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await allApps(ctx), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}`), ctx.output)),
});

const SOURCE_ARGS = {
  image: { type: 'string', description: 'Container image, e.g. nginx:1.27' },
  'image-user': { type: 'string', description: 'User name for the registry of --image, when it asks for a login' },
  'image-token': { type: 'string', description: 'The password or access token of --image-user (or PT_APP_IMAGE_TOKEN, which keeps it out of shell history)' },
  repo: { type: 'string', description: 'Git repository URL, e.g. https://github.com/me/app' },
  branch: { type: 'string', description: 'Branch or tag (default: the repository\'s default branch)' },
  dockerfile: { type: 'string', description: 'Path of the Dockerfile in the repository' },
  subdir: { type: 'string', description: 'Directory of the app in the repository' },
  connection: { type: 'string', description: 'GitHub connection id, for a private repository' },
} as const;

/** The source the flags name, or undefined when they name none. */
export function sourceOf(args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (args.image && args.repo) throw new CliError('--image and --repo are two different sources; give one');
  const username = args['image-user'];
  if (!args.image && (username !== undefined || args['image-token'] !== undefined)) throw new CliError('--image-user and --image-token go with --image');
  if (args['image-token'] !== undefined && username === undefined) throw new CliError('--image-token needs --image-user');
  // The variable is for a login that is named: without --image-user the app keeps the one it has. With it and no password, the API says whether it has one for that user.
  const token = username === undefined ? undefined : args['image-token'] ?? (process.env.PT_APP_IMAGE_TOKEN || undefined);
  const git = { ref: args.branch, dockerfile: args.dockerfile, subdir: args.subdir, connection_id: args.connection };
  if (args.repo) return { kind: 'git', repo: args.repo, ...Object.fromEntries(Object.entries(git).filter(([, v]) => v !== undefined)) };
  if (Object.values(git).some((v) => v !== undefined)) throw new CliError('--branch, --dockerfile, --subdir and --connection go with --repo');
  if (args.image) return { kind: 'image', image: args.image, ...(username === undefined ? {} : { username }), ...(token === undefined ? {} : { token }) };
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
/** An edit and a start leave a source alone whose deploy was cancelled. */
function saySource(ctx: Ctx, r: { source_not_live?: boolean } | null | undefined, app: string): void {
  if (r?.source_not_live) note(ctx, paint.yellow('•') + ` the app keeps the code it runs: its saved source is not live. To deploy that: pt app deploy ${app}`);
}
/**
 * What ended a deploy can say that its release command had been sent. Said even with -q: it decides whether a database
 * operation is safe to repeat.
 */
function warnIfRan(r: { release_cmd_may_have_run?: boolean } | null | undefined): void {
  if (r?.release_cmd_may_have_run) process.stderr.write(`${paint.yellow('!')} its release command had been sent, and may have run: check what it changes before you deploy again\n`);
}
const WAIT_ARG = { wait: { type: 'boolean', description: 'Follow the build and wait until it is live' } } as const;

const SLEEP_ARG = { 'sleep-after': { type: 'string', description: 'Sleep after this many idle minutes (1-1440; 0: always on); the next request wakes it' } } as const;
const WATCH_ARG = { 'watch-path': { type: 'string', repeatable: true, description: 'With --repo: a folder or file, from the top of the repository, that a push has to change to be deployed. Repeatable (at most 20). None: every push deploys' } } as const;
const REPLICAS_ARG = {
  replicas: { type: 'string', description: 'How many VMs run the app (1-10), each of its whole size and billed as one; or a range such as 1-5: as many as its CPU load needs' },
  'replicas-cpu': { type: 'string', description: 'With a range of --replicas: the CPU load, in percent, to stay under (10-90, default 70)' },
} as const;
const VOLUME_ARG = { volume: { type: 'string', alias: 'v', repeatable: true, description: 'Mount a volume: NAME:/mount[:ro][:subdir=/path]. Repeatable. Writing needs a shared volume' } } as const;
const ENV_FILE_ARGS = {
  'env-file': { type: 'string', description: 'A .env file: every variable in it is set, each as a secret. A flag that sets the same one wins' },
  plain: { type: 'string', repeatable: true, description: 'The variables of --env-file that are no secrets, "K,K2": their values can be read again. Repeatable' },
} as const;
const RUNTIME_ARGS = {
  'health-path': { type: 'string', description: 'Health check path (default /); it must answer 2xx or 3xx. none: well while its program runs, as for an app without a port' },
  'health-cmd': { type: 'string', description: 'Command run with sh -c in the app to see whether it is well, in place of the health path, e.g. "pg_isready -q"; it must exit 0 within 5 s' },
  env: { type: 'string', repeatable: true, description: 'Runtime env "K=V,K2=V2". Repeatable' },
  secret: { type: 'string', repeatable: true, description: 'Runtime secrets "K=V,K2=V2" (never shown again). Repeatable' },
  ...ENV_FILE_ARGS,
  'build-env': { type: 'string', repeatable: true, description: 'Build variables "K=V,K2=V2" (in the build\'s RUN steps, not in the image). Repeatable' },
  'release-cmd': { type: 'string', description: 'Command run with sh -c before each release serves, e.g. "npm run migrate"; a failure stops the release' },
  'start-cmd': { type: 'string', description: 'Command the app starts with, run with sh -c, in place of its image\'s own, e.g. "node worker.js"' },
  'extra-port': { type: 'string', description: 'Also answer on another port, at an address of its own: NAME=PORT, e.g. admin=9000. One at most' },
  'start-timeout': { type: 'string', description: 'Minutes the app may take to start before a release is given up: 1-15 (0: the usual 3)' },
  'release-timeout': { type: 'string', description: 'Minutes the release command may run: 1-30 (0: the usual 5)' },
  cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MB' },
  ...REPLICAS_ARG, ...SLEEP_ARG, ...VOLUME_ARG,
  access: { type: 'string', description: 'Who may open the URL: public (default), password, token, or none for an app without an address (a worker, a bot, a database)' },
  'access-secret': { type: 'string', description: 'The password or token, 8+ characters (or PT_APP_ACCESS_SECRET, which keeps it out of shell history)' },
} as const;

/** Settings that came later, and what an API from before one does not support. */
const LATER = [
  ['release_cmd', 'release commands'], ['start_cmd', 'start commands'], ['ports', 'an extra port'], ['health_cmd', 'health commands'],
  ['start_timeout_minutes', '--start-timeout'], ['release_timeout_minutes', '--release-timeout'], ['autoscale', 'a range of --replicas'],
] as const;
/** The address of each port beside the main one. */
const sayPorts = (ctx: Ctx, app: { port_urls?: Record<string, string> } | null | undefined): void => {
  for (const [name, url] of Object.entries(app?.port_urls ?? {})) note(ctx, `  ${name}: ${url}`);
};

/**
 * Create an app and queue its first release from what `source` makes.
 *
 * An app with an access rule or a setting of LATER is created empty, and `source`
 * is not even called before the answer shows it: an API from before one ignores it,
 * and would put the app online for anyone, without its migration, running something
 * else, without its other address, on one VM for good, giving up on it too early, or restarting it for want of an answer over HTTP. An app
 * whose first release could not be queued is deleted again; it never ran.
 *
 * One with no port is made in one request: only a server that knows all of these but the range takes it.
 */
async function createApp(ctx: Ctx, settings: Record<string, unknown>, source: () => Promise<unknown>): Promise<any> {
  settleReplicas(settings, null);
  if (settings.port === undefined || (settings.access_secret === undefined && LATER.every(([k]) => settings[k] === undefined))) {
    const made = await ctx.client.post('/v1/apps', { ...settings, source: await source() });
    if (settings.autoscale && !made.autoscale) note(ctx, paint.yellow('•') + ' this server does not support a range of --replicas: the app runs on one VM');
    return made;
  }
  const app = await ctx.client.post('/v1/apps', settings);
  try {
    if (settings.access_secret !== undefined && (app.access_mode !== settings.access_mode || app.has_access_secret !== true)) {
      throw new CliError('this server does not support --access, so nothing was deployed', 'update the server, or leave --access out for an app anyone can open');
    }
    for (const [k, what] of LATER) {
      if (settings[k] !== undefined && !isDeepStrictEqual(app[k], settings[k])) throw new CliError(`this server does not support ${what}, so nothing was deployed`, 'update the server');
    }
    const r = await ctx.client.post(`/v1/apps/${app.id}/deploy`, { source: await source() });
    return { ...app, deployment: r.deployment };
  } catch (e: any) {
    await ctx.client.del(`/v1/apps/${app.id}`).catch(() => {
      throw new CliError(`${e?.message ?? e}; the app was created empty and could not be removed`, `to remove it: pt app rm ${app.id}`);
    });
    throw e;
  }
}

/** An API from before image logins keeps the image, and drops its login without a word. */
async function mustHaveLogin(ctx: Ctx, id: string, sent: Record<string, unknown> | undefined): Promise<void> {
  if (sent?.kind !== 'image' || sent.token === undefined) return;
  // The release is queued: a read that fails is not a deploy that did.
  const now = await ctx.client.get(`/v1/apps/${id}`).catch(() => null);
  if (now?.source && now.source.has_token !== true) throw new CliError('this server does not support image logins: the release was queued without one, and the password was not stored', 'update the server');
}

/** Which variables --env-file set. Names only. */
function saySet(ctx: Ctx, args: Record<string, any>, fromFile: EnvIn, sent: Record<string, unknown>): void {
  if (args['env-file'] !== undefined) note(ctx, paint.green('✓') + ` set ${setFrom(args['env-file'], fromFile, (sent.runtime_env ?? {}) as EnvIn)}`);
}

const create = defineCommand({
  meta: { name: 'create', description: 'Create an app from a container image or a git repository, and deploy it.' },
  args: {
    ...GLOBAL_ARGS,
    slug: { type: 'positional', required: true, description: 'DNS label (lowercase, hyphens)' },
    ...SOURCE_ARGS,
    port: { type: 'string', description: 'Port the app listens on (0.0.0.0). With --repo it can be left out: the EXPOSE of its Dockerfile, else 3000. An app with --access none needs none' },
    ...WATCH_ARG, ...RUNTIME_ARGS, region: { type: 'string' },
    project: { type: 'string', description: 'Id of the project to put it in (`pt app project ls`)' },
    ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    const source = sourceOf(args);
    if (!source) throw new CliError('give the app a source: --image nginx:1.27 or --repo https://github.com/me/app');
    if (args.port === undefined && source.kind !== 'git' && args.access !== 'none') throw new CliError('which port does the app listen on?', 'give --port 80; only an app from a repository can leave it out, or one that nobody opens: --access none');
    if (args['watch-path'] && !args.repo) throw new CliError('--watch-path goes with --repo: only an app from a repository is deployed by a push');
    const fromFile = envFileOf(args), { source: from, ...settings } = checkSettings({ slug: args.slug, source, ...settingsOf(args, {}, fromFile) });
    if (args.access === 'none' && source.kind !== 'git') pathNeedsPort(settings);
    // Asked first: a server from before projects would make the app, and in none.
    if (args.project !== undefined) await ctx.client.get(`/v1/apps/projects/${resourceIdSegment(args.project, 'project id')}`).catch(orNoProjects);
    const r = await createApp(ctx, settings, async () => from);
    note(ctx, paint.green('✓') + ` created ${r.slug || args.slug} → ${r.id || ''}`);
    saySet(ctx, args, fromFile, settings);
    if (args['watch-path'] && r.watch_paths === undefined) note(ctx, paint.yellow('•') + ' this server does not support --watch-path: every push deploys the app');
    sayPorts(ctx, r);
    await mustHaveLogin(ctx, r.id, source);
    await queued(ctx, args, r.id, r.deployment, 'deploying');
    render(r, ctx.output);
  }),
});
const FOLDER_ONLY = ['port', 'health-path', 'health-cmd', 'env', 'secret', 'env-file', 'plain', 'build-env', 'release-cmd', 'start-cmd', 'extra-port', 'start-timeout', 'release-timeout', 'cpu', 'ram', 'replicas', 'replicas-cpu', 'sleep-after', 'volume', 'access', 'access-secret'] as const;

/** The mounts as the API keeps them: a volume by its id, so that the same one given by name is no change. One that is not
 *  there is told before anything is uploaded. */
async function keptMounts(ctx: Ctx, mounts: Mounts, at: string): Promise<Mounts> {
  const all = Object.entries(mounts);
  return Object.fromEntries(await Promise.all(all.map(async ([path, m], i) => {
    const { id } = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/.test(m.volume) ? { id: m.volume } : await ctx.client.get(`/v1/volumes/${encodeURIComponent(m.volume)}`).catch((e) => {
      if (e?.status === 404) throw new CliError(`${at}--volume${all.length > 1 ? ` number ${i + 1}` : ''}: there is no such volume`, 'see `pt vol list`, or make it with `pt vol create`');
      if (e?.status === 403) return { id: m.volume };   // a key that may not look: the API says whether it may mount
      throw e;
    });
    const subdir = m.subdir ? posix.normalize(m.subdir).replace(/(.)\/$/, '$1') : '/';
    return [path, { volume: id, ...(m.read_only ? { read_only: true } : {}), ...(subdir === '/' ? {} : { subdir }) }];
  })));
}

/** Options that configure a process: a static site runs none. */
const NOT_STATIC = ['dockerfile', 'port', 'health-path', 'health-cmd', 'env-file', 'plain', 'env', 'secret', 'build-env', 'release-cmd', 'start-cmd', 'extra-port', 'start-timeout', 'release-timeout', 'cpu', 'ram', 'replicas', 'replicas-cpu', 'sleep-after', 'volume'] as const;
/** The API asks an app for a port until it has a source that needs none. */
const UNUSED_PORT = 80;
/** What an app deploys from, for a refusal to replace it. */
const deploysFrom = (app: any): string =>
  ({ git: 'a repository', source: 'a folder', static: 'the files of a static site' } as Record<string, string>)[app.source?.kind] ?? 'an image';

/** Pack the folder, upload it and deploy it: to the app it names, which the first deploy creates. The settings are what
 *  its platinum.toml says and the flags say over it; a later deploy changes what differs in the app, in the one release.
 *  With --static the folder's files are the site, served as they are with no VM: no Dockerfile, no port. Without a
 *  Dockerfile Railpack plans the build, from the language's own files. */
async function deployFolder(ctx: Ctx, dir: string, flags: Record<string, any>): Promise<void> {
  if (flags.image || flags['image-user'] || flags['image-token'] || flags.repo || flags.branch || flags.subdir || flags.connection) throw new CliError('a folder is the source; leave --image, --repo and their options out');
  if (flags.spa && !flags.static) throw new CliError('--spa goes with --static', 'to serve this folder\'s files as a single-page app: --static --spa');
  mustBeFolder(dir);
  const file = readAppFile(dir), args: Record<string, any> = { ...file.args, ...flags };
  // The file's percent goes with its range, not with a number a flag gives.
  if (flags.replicas !== undefined && !flags.replicas.includes('-') && flags['replicas-cpu'] === undefined) delete args['replicas-cpu'];
  /** Where the file sets this, when no flag does. */
  const written = (flag: string) => (flags[flag] === undefined && !(flag === 'env' && (flags.secret || flags['env-file'])) ? file.at(flag) : '');
  const slug = args.app ?? slugOf(dir);
  if (args.static) {
    const [given] = NOT_STATIC.filter((k) => args[k] !== undefined || (k === 'env' && Object.keys(file.env).length));
    if (given) throw new CliError(`${written(given) || '--'}${given}: a static site runs no process`, 'leave it out, or deploy the folder without --static');
  }
  const dockerfile = args.static ? '' : dockerfileOf(dir, args.dockerfile, written('dockerfile'));
  // What it deploys from: all that will be sent of it but the upload's key.
  const from = args.static ? { kind: 'static', ...(args.spa ? { spa: true } : {}) } : { kind: 'source', ...(args.dockerfile ? { dockerfile: args.dockerfile } : {}) };
  const fromFile = envFileOf(args);
  let settings = settingsOf(args, file.env, fromFile);
  const app = (await allApps(ctx)).find((a: any) => a.slug === slug || (flags.app && a.id === flags.app));
  if (app) {
    settings = settingsOfExisting(args, file.env, fromFile);
    settleReplicas(settings, app);
    // Left empty by a first deploy that was interrupted.
    const empty = app.source?.kind === 'image' && !app.source.image;
    // An app that deploys from elsewhere and only shares the folder's name is not replaced by accident. The file does
    // not say it is meant: it is in the repository the app may deploy from.
    if (!flags.app && !empty && app.source?.kind !== from.kind) throw new CliError(`the app ${slug} deploys from ${deploysFrom(app)}`, `to replace that with this folder: --app ${slug}; for another app: --app other-name`);
    if (settings.region !== undefined && settings.region !== app.region) throw new CliError(`${written('region')}the region is fixed when an app is created, and this app was not created in that one`, 'leave the region out, or deploy to a new app with --app other-name');
    const secret = Object.keys(file.env).find((k) => app.runtime_env?.[k]?.secret && !(settings.runtime_env as any)[k].secret);
    if (secret) throw new CliError(`${file.at('env', secret)}${secret} is a secret on the app, and would become a plain variable`, `take it out of [env]; if it is meant, remove the secret first: pt app env ${app.id} --unset ${secret}`);
    // An API from before access rules would put the new code online for anyone, one from before release
    // commands without its migration, one from before start commands running something else, one from before extra ports without the address, and none says that it left a setting out.
    for (const [k, what] of Object.entries({ access_mode: '--access', replicas: 'apps on several VMs', sleep_after_minutes: 'apps that sleep', volumes: 'volumes in an app', ...Object.fromEntries(LATER) })) {
      if (settings[k] !== undefined && app[k] === undefined) throw new CliError(`this server does not support ${what}, so nothing was deployed`, 'update the server');
    }
    // Who can open it is as asked already: there is no secret to ask for, and the variable's is for a rule that a flag names.
    if (isProtected(settings.access_mode) && app.access_mode === settings.access_mode && app.has_access_secret && args['access-secret'] === undefined && (flags.access === undefined || settings.access_secret === undefined)) {
      delete settings.access_mode;
      delete settings.access_secret;
    }
  }
  // Nobody opens it, so what it exposes is not taken for a port that answers HTTP: a database exposes one too.
  const noPort = settings.access_mode === 'none' && !args.static;
  const port = args.static ? UNUSED_PORT : noPort ? undefined : exposedPort(dockerfile ?? '', Object.values((settings.ports ?? {}) as Record<string, number>));
  if (!app && !args.port && port === undefined && !noPort) throw new CliError('which port does the app listen on?', dockerfile === null ? 'give --port 3000' : 'give --port 3000, or add EXPOSE to the Dockerfile');
  if (isProtected(settings.access_mode) && settings.access_secret === undefined && process.stdin.isTTY && !ctx.noInput) {
    settings.access_secret = await promptHidden(paint.dim(`the ${settings.access_mode} that opens ${slug} (not echoed): `));
  }
  // All that will be sent; of an app that exists, what differs is.
  const FLAG: Record<string, string> = { slug: 'app', health_path: 'health-path', health_cmd: 'health-cmd', ram_mb: 'ram', sleep_after_minutes: 'sleep-after', access_mode: 'access', volumes: 'volume', start_cmd: 'start-cmd', release_cmd: 'release-cmd', ports: 'extra-port', autoscale: 'replicas', source: 'dockerfile', start_timeout_minutes: 'start-timeout', release_timeout_minutes: 'release-timeout' };
  const body = checkSettings(app ? { ...settings, source: from } : { slug, ...(port === undefined ? {} : { port }), ...settings, source: from }, (k) => written(FLAG[k] ?? k));
  if (!app && noPort) pathNeedsPort(body, written('health-path') || undefined);
  if (settings.volumes) settings.volumes = (body as Record<string, unknown>).volumes = await keptMounts(ctx, settings.volumes as Mounts, written('volume'));
  const { edit, names } = app ? changesTo(app, settings) : { edit: {}, names: [] };
  // One that is named and one that is not differ even when both are `Dockerfile`: only the second may be missing.
  const moved = !args.static && app?.source?.kind === 'source' && (app.source.dockerfile ?? null) !== (args.dockerfile ?? null);
  const said = moved ? [...names, 'dockerfile'] : names;
  if (said.length) note(ctx, paint.yellow('•') + ` this deploy also changes ${said.join(', ')}`);

  if (dockerfile === null) note(ctx, paint.yellow('•') + ' no Dockerfile here: Railpack builds the folder from what it finds in it');
  const site = args.static ? await packStatic(dir) : null, packed = site ?? await pack(dir, (files) => { if (dockerfile !== null) mustBeSent(files, args.dockerfile); }, args['env-file']);
  if (packed.left.length) note(ctx, paint.yellow('•') + ` left out ${packed.left.join(', ')}; ${site ? `env files and ${APP_FILE} are never served` : 'set them with --env-file, --secret or `pt app env`'}`);
  if (site?.links.length) note(ctx, paint.yellow('•') + ` left out ${site.links.join(', ')}; links are not served, copy the file in instead`);
  const upload = async () => {
    const up = site ? await ctx.client.post('/v1/apps/static/presign', { size_bytes: site.bytes.length }) : await ctx.client.post('/v1/templates/from-build/presign', {});
    const put = await fetch(up.upload_url, { method: 'PUT', body: new Uint8Array(packed.bytes) });
    if (!put.ok) throw new CliError(`the upload failed (${put.status})`, 'try again');
    note(ctx, paint.green('✓') + ` uploaded ${packed.files} files (${(packed.bytes.length / 1024 ** 2).toFixed(1)} MB)`);
    return { ...from, ...(site ? { bundle_s3_key: up.key } : { context_s3_key: up.context_s3_key }) };
  };
  let r: any;
  if (!app) {
    const { source: _, ...first } = body as Record<string, unknown>;
    r = await createApp(ctx, first, upload);
  } else {
    const source = await upload();
    // An edit that brings a new source queues the release for both. A stopped app, or one with no release yet, keeps
    // the edit and queues none: the deploy that starts it is then the one release.
    if (names.length) r = await ctx.client.patch(`/v1/apps/${app.id}`, { ...edit, source });
    if (!r?.deployment) r = await ctx.client.post(`/v1/apps/${app.id}/deploy`, names.length ? {} : { source });
  }
  const now = app ?? r, access = settings.access_mode ?? now.access_mode;
  saySet(ctx, args, fromFile, settings);
  await queued(ctx, args, now.id, r.deployment, `${app ? 'deploying' : 'created'} ${slug}`);
  if (now.url && access !== 'none') note(ctx, `  ${now.url}`);
  sayPorts(ctx, r.port_urls ? r : now);
  render(r, ctx.output);
}

const deploy = defineCommand({
  meta: {
    name: 'deploy',
    description: 'Deploy a folder (`pt app deploy .`), or an app again: its source as it is now, or a new one. '
      + `A folder's settings can be in a ${APP_FILE} in it: name, port, extra_port, health_path, health_cmd, cpu, ram (MB), replicas, region, dockerfile, start_cmd, release_cmd, volumes, sleep, access, and plain variables under [env]. No secret goes in it. `
      + 'With --static its files are served as they are, with no VM. '
      + 'A flag wins over the file; what neither says stays as it is on the app. Only folder deploys read the file so far, not builds from a repository.',
  },
  args: {
    ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'A folder (with a Dockerfile or without, or --static), or an app id' }, ...SOURCE_ARGS,
    app: { type: 'string', description: `Folder only: the app to deploy to (default: the name in ${APP_FILE}, else the folder's); created if there is none` },
    port: { type: 'string', description: 'Folder only: port the app listens on (default for a new app: the Dockerfile\'s EXPOSE; none is needed with --access none)' },
    static: { type: 'boolean', description: 'Folder only: serve its files as a static site, with no Dockerfile and no VM' },
    spa: { type: 'boolean', description: 'With --static: a path with no file answers with index.html (single-page apps)' },
    ...RUNTIME_ARGS, ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    // `dist` could be an app's id: with --static it is the folder, when there is one.
    if (isFolder(args.id) || (args.static && isFolderHere(args.id))) return deployFolder(ctx, args.id, args);
    const id = resourceIdSegment(args.id);
    const source = sourceOf(args);
    const only = ['app', 'static', 'spa', ...FOLDER_ONLY].filter((k) => args[k] !== undefined);
    if (only.length) throw new CliError(`${only.map((k) => `--${k}`).join(', ')}: only when deploying a folder`, 'for a folder give its path, e.g. `pt app deploy .`');
    const r = await ctx.client.post(`/v1/apps/${id}/deploy`, source ? { source } : {});
    await mustHaveLogin(ctx, id, source);
    await queued(ctx, args, id, r.deployment, 'queued');
  }, { resourceIds: false }),
});
const ENV_ARGS = {
  set: { type: 'string', repeatable: true, description: '"K=V,K2=V2". Repeatable' },
  secret: { type: 'string', repeatable: true, description: 'A secret (never shown again): KEY asks for its value, or reads it from a pipe. Or "K=V,K2=V2". Repeatable' },
  unset: { type: 'string', repeatable: true, description: '"K,K2". Repeatable' },
  ...ENV_FILE_ARGS,
} as const;
const env = defineCommand({
  meta: { name: 'env', description: 'Set or remove runtime variables. Deploys again; what you do not name stays.' },
  args: {
    ...GLOBAL_ARGS, id: { type: 'positional', required: true },
    ...ENV_ARGS,
    ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    // Read before the API is asked: what is mistyped changes nothing.
    const secrets: string[] = args.secret ?? [], toRead = entriesOf(secrets.filter((s) => !s.includes('=')), 'secret');
    const set = parseEnv(args.set, 'set'), secret = parseEnv(secrets.filter((s) => s.includes('=')), 'secret', true);
    const fromFile = envFileOf(args), gone = Object.fromEntries(entriesOf(args.unset, 'unset').map((k) => [k, null]));
    if (toRead.length > 1) throw new CliError('--secret: only one value can be read at a time', 'run the command once for each KEY');
    for (const key of toRead) {
      checkSettings({ runtime_env: parseEnv(`${key}=`, 'secret') });   // its name, before its value is asked for
      if ([set, secret, gone].some((named) => Object.hasOwn(named, key))) throw new CliError('--secret: the variable to read a value for is named twice', 'name it once');
      secret[key] = { value: await readSecretValue(ctx, 'app env APP_ID --secret KEY'), secret: true };
      checkSettings({ runtime_env: secret });
    }
    if (!args.set && !args.secret && !args.unset && !args['env-file']) return render((await ctx.client.get(`/v1/apps/${args.id}`)).runtime_env, ctx.output);
    const sent = { ...fromFile, ...set, ...secret, ...gone };
    // Only what is named is sent, and the API keeps the rest: a list read here first would remove what someone else adds meanwhile.
    const r = await ctx.client.patch(`/v1/apps/${args.id}`, { env_mode: 'merge', runtime_env: sent });
    saySet(ctx, args, fromFile, { runtime_env: sent });
    saySource(ctx, r, args.id);
    await queued(ctx, args, args.id, r.deployment, 'saved, deploying');
  }),
});
const SET_ARGS = {
  name: { type: 'string', empty: true, description: 'Display name ("" clears it)' },
  port: { type: 'string', description: 'Port the app listens on' },
  'health-path': { type: 'string', description: 'Health check path; it must answer 2xx or 3xx. none: well while its program runs. A health command the app has is still what is asked; --clear-health-cmd takes it away' },
  'health-cmd': RUNTIME_ARGS['health-cmd'],
  'clear-health-cmd': { type: 'boolean', description: 'Ask the health path again, or whether the program runs if it has none' },
  ...REPLICAS_ARG, ...SLEEP_ARG,
  'watch-path': { ...WATCH_ARG['watch-path'], description: 'A folder or file, from the top of the app\'s repository, that a push has to change to be deployed. Repeatable (at most 20); replaces every one the app has' },
  'clear-watch-paths': { type: 'boolean', description: 'Deploy on every push again' },
  volume: { ...VOLUME_ARG.volume, description: 'Mount a volume: NAME:/mount[:ro][:subdir=/path]. Repeatable; replaces every mount the app has' },
  'clear-volumes': { type: 'boolean', description: 'Remove every volume mount' },
  'release-cmd': RUNTIME_ARGS['release-cmd'],
  'clear-release-cmd': { type: 'boolean', description: 'Run no command before a release' },
  'start-cmd': RUNTIME_ARGS['start-cmd'],
  'clear-start-cmd': { type: 'boolean', description: 'Start with the image\'s own command again' },
  'extra-port': RUNTIME_ARGS['extra-port'],
  'clear-extra-port': { type: 'boolean', description: 'Answer on the main port only' },
  project: { type: 'string', description: 'Put it in this project, by id (`pt app project ls`)' },
  'clear-project': { type: 'boolean', description: 'Take it out of its project' },
  'clear-image-login': { type: 'boolean', description: 'Forget the login of the image\'s registry (--image-user), from the next deploy on' },
  'start-timeout': RUNTIME_ARGS['start-timeout'], 'release-timeout': RUNTIME_ARGS['release-timeout'],
  access: { type: 'string', description: 'Who may open the URL: public, password, token, or none for an app without an address (a worker, a bot, a database)' },
  'access-secret': { type: 'string', description: 'The password or token, 8+ characters (or PT_APP_ACCESS_SECRET, which keeps it out of shell history)' },
} as const;
const set = defineCommand({
  meta: { name: 'set', description: 'Change an app\'s settings. A new port, health path, health command, volumes, release command, start command or extra port deploy again; a name, --replicas, --sleep-after, --watch-path, --project or --access needs no redeploy, and --start-timeout and --release-timeout count from the next deploy.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, ...SET_ARGS, ...WAIT_ARG },
  run: handler(async (ctx, args) => {
    if (args.volume && args['clear-volumes']) throw new CliError('--volume and --clear-volumes: give one');
    if (args['watch-path'] && args['clear-watch-paths']) throw new CliError('--watch-path and --clear-watch-paths: give one');
    if (args['release-cmd'] !== undefined && args['clear-release-cmd']) throw new CliError('--release-cmd and --clear-release-cmd: give one');
    if (args['start-cmd'] !== undefined && args['clear-start-cmd']) throw new CliError('--start-cmd and --clear-start-cmd: give one');
    if (args['extra-port'] !== undefined && args['clear-extra-port']) throw new CliError('--extra-port and --clear-extra-port: give one');
    if (args.project !== undefined && args['clear-project']) throw new CliError('--project and --clear-project: give one');
    if (args['health-cmd'] !== undefined && args['clear-health-cmd']) throw new CliError('--health-cmd and --clear-health-cmd: give one');
    const body: Record<string, unknown> = checkSettings({
      ...settingsOfExisting(args), ...(args['clear-volumes'] ? { volumes: {} } : {}), ...(args['clear-watch-paths'] ? { watch_paths: [] } : {}), ...(args['clear-release-cmd'] ? { release_cmd: null } : {}), ...(args['clear-start-cmd'] ? { start_cmd: null } : {}), ...(args['clear-extra-port'] ? { ports: null } : {}),
      ...(args['clear-health-cmd'] ? { health_cmd: null } : {}), ...(args['clear-project'] ? { project_id: null } : {}),
    });
    // No image is named: one read here first would undo a deploy of another that comes meanwhile.
    if (args['clear-image-login']) body.source = { kind: 'image', token: null };
    if (!Object.keys(body).length) throw new CliError('nothing to change', `give ${Object.keys(SET_ARGS).map((k) => `--${k}`).join(', ')}`);
    // Asked first: one from before one of these would save the rest of the edit, and deploy it without.
    const later = LATER.filter(([k]) => k in body), app = later.length || 'replicas' in body ? await ctx.client.get(`/v1/apps/${args.id}`) : null;
    settleReplicas(body, app);
    for (const [k, what] of later) if (app[k] === undefined) throw new CliError(`this server does not support ${what}, so nothing was changed`, 'update the server');
    const r = await ctx.client.patch(`/v1/apps/${args.id}`, body).catch((e) => {
      // One from before asks for the image, and refuses the whole edit.
      throw args['clear-image-login'] && e instanceof ApiError && e.status === 400 && e.message.startsWith('source.image:')
        ? new CliError('this server does not support --clear-image-login, so nothing was changed', 'update the server') : e;
    });
    if ('project_id' in body && r?.project_id !== body.project_id) throw new CliError('this server does not support projects: the app is in none', 'update the server');
    // An API from before access rules ignores them, and the app would stay as open as it was.
    if (body.access_mode && r?.access_mode !== body.access_mode) throw new CliError('this server does not support --access: who can open the app did not change', 'update the server');
    if (args['watch-path'] && r?.watch_paths === undefined) throw new CliError('this server does not support --watch-path: every push still deploys the app', 'update the server');
    // The push webhook's secret is bound to the mounts (apps.ts gitWebhookSecret). The answer does not say whether
    // these are new ones: the same mounts again keep the secret.
    if (body.volumes && r?.source?.kind === 'git') note(ctx, paint.yellow('•') + ` if this changed the mounts, the push webhook has a new secret: \`pt app get ${args.id}\` shows it, and the repository's webhook needs it`);
    if (body.ports) sayPorts(ctx, r);
    saySource(ctx, r, args.id);
    if (r?.redeploy_queued) return queued(ctx, args, args.id, r.deployment, 'saved, deploying');
    const now = Object.keys(body).every((k) => ['name', 'project_id', 'replicas', 'autoscale', 'sleep_after_minutes', 'watch_paths', 'access_mode', 'access_secret'].includes(k));
    note(ctx, paint.green('✓') + (now ? ' saved; no redeploy needed' : ' saved; it takes effect with the next deploy'));
    if ('project_id' in body) note(ctx, paint.dim('  the variables a project shares come and go with the next deploy'));
    // A stopped app neither sleeps nor wakes on a request until it is started.
    if ('sleep_after_minutes' in body) note(ctx, paint.dim((r?.state === 'stopped' ? '  once started: ' : '  ') + (body.sleep_after_minutes ? `sleeps after ${body.sleep_after_minutes} idle minutes; the next request wakes it` : 'always on')));
    if (body.sleep_after_minutes) note(ctx, paint.dim('  background jobs stop while your app sleeps'));
  }),
});
const cancel = defineCommand({
  meta: { name: 'cancel', description: 'Cancel a deployment that has not gone live (default: the one running).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, deployment: { type: 'string', description: 'Deployment id' } },
  run: handler(async (ctx, args) => {
    let d = args.deployment as string | undefined;
    if (!d) d = (await ctx.client.get(`/v1/apps/${args.id}/deployments`)).find((x: Deployment) => !OVER.includes(x.status))?.id;
    if (!d) throw new CliError('nothing is deploying');
    const r = await ctx.client.post(`/v1/apps/${args.id}/deployments/${resourceIdSegment(d, 'deployment id')}/cancel`, {});
    note(ctx, paint.green('✓') + ` cancelled ${d}`);
    warnIfRan(r);
  }),
});
const deployments = defineCommand({
  meta: { name: 'deployments', description: 'List an app\'s deployments (release history).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}/deployments`), ctx.output, [
    { key: 'seq', header: 'release' }, stateCol('status'), { key: 'trigger' },
    { key: 'commit', get: (d) => (d.commit ? `${d.commit.sha.slice(0, 7)}${d.commit.branch ? ` ${d.commit.branch}` : ''}` : '-') },
    { key: 'createdAt', header: 'created', get: (d) => (d.createdAt || d.created_at || '').slice(0, 19).replace('T', ' ') }, { key: 'id' },
  ])),
});
const rollback = defineCommand({
  meta: { name: 'rollback', description: 'Roll back to a previous release (default: the last one).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, release: { type: 'string', description: 'Release number (seq) to roll back to' }, ...WAIT_ARG },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/apps/${args.id}/rollback`, args.release ? { to_release: Number(args.release) } : {});
    warnIfRan(r);
    const gone = [...new Set<string>([...r.no_longer_shared?.runtime_env ?? [], ...r.no_longer_shared?.build_env ?? []])];
    if (gone.length) note(ctx, paint.yellow('•') + ` this release has ${gone.join(', ')} from a project that does not share ${gone.length === 1 ? 'it' : 'them'} any more; the next one will not`);
    await queued(ctx, args, args.id, r.deployment, `rolling back to release ${r.rolling_back_to}`);
    note(ctx, paint.dim('auto-deploy is paused until you deploy by hand'));
  }),
});
/** Of an app on several VMs a command, or a log, is of one. `pt app get` lists them. */
const VM_ARG = { vm: { type: 'string', description: 'Which of the app\'s VMs, by its id (`vms` in `pt app get ID`); without it a healthy one' } } as const;
/** Which VM it was, when there was another it could have been. On stderr: what the app printed is not ours to add to. */
function sayWhichVm(ctx: Ctx, args: { vm?: string }, r: { vm?: string; other_vms?: number }): void {
  if (r.other_vms && !args.vm) note(ctx, paint.dim(`from ${r.vm}, one of ${r.other_vms + 1} VMs; --vm picks another`));
}
/** Where to ask for it: a VM has an address of its own, which an API that cannot choose one does not know, so nothing runs elsewhere. */
const vmPath = (id: string, vm?: string): string => `/v1/apps/${id}${vm === undefined ? '' : `/vms/${resourceIdSegment(vm, 'VM id')}`}`;
/** A VM that does not serve the app: say which do. */
const orWhichVms = (vm?: string) => (e: any): never => {
  // An address it does not know, and an organization that has no apps, get the same answer. An app that is not there has no code.
  if (vm !== undefined && e?.status === 404 && e.body?.code === 'not_found') throw new CliError('this API cannot choose a VM of an app yet, or this organization has no apps; nothing was asked of a VM', 'leave out --vm to see which');
  throw e?.body?.code === 'vm_not_found' && Array.isArray(e.body.vms) ? new CliError('that is not one of the VMs that serve this app now', e.body.vms.length ? `it has ${e.body.vms.join(', ')}` : 'it has none') : e;
};

const logs = defineCommand({
  meta: { name: 'logs', description: 'Show the app\'s own recent output (of one VM, when it runs on several), or a deployment\'s build log.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, deployment: { type: 'string', description: 'Deployment id: its build log, followed until it ends' }, ...VM_ARG },
  run: handler(async (ctx, args) => {
    if (args.deployment && args.vm) throw new CliError('--vm is for the app\'s own output; a build log is of no VM');
    if (args.deployment) { await follow(ctx, args.id, resourceIdSegment(args.deployment, 'deployment id')); return; }
    const r = await ctx.client.get(`${vmPath(args.id, args.vm)}/logs`).catch(orWhichVms(args.vm));
    process.stdout.write((typeof r === 'string' ? r : (r?.logs ?? JSON.stringify(r, null, 2))) + '\n');
    if (r && typeof r === 'object') sayWhichVm(ctx, args, r);
  }),
});

const EXEC_TIMEOUT_S = 30;
const EXEC_ARGS = {
  command: { type: 'positional', required: true, rest: true, description: 'A shell command in quotes, or after -- a program and its arguments, run as they are' },
  cwd: { type: 'string', description: 'Directory to run it in' },
  env: { type: 'string', repeatable: true, description: 'Variables for this command only "K=V,K2=V2". Repeatable' },
  timeout: { type: 'string', description: `Command deadline in seconds (default ${EXEC_TIMEOUT_S}; exits 124 when reached)` },
  ...VM_ARG,
  json: { type: 'boolean', description: 'Print the answer as JSON (same as -o json)' },
} as const;
const exec = defineCommand({
  meta: {
    name: 'exec',
    description: "Run a command in the app's live VM (one of them, never all): `pt app exec ID 'cmd | pipe'` or `pt app exec ID -- cmd arg…`. "
      + `Waits for it (default deadline ${EXEC_TIMEOUT_S}s, --timeout to raise it, about 85s at most). Each of stdout and stderr returns at most 1 MiB.`,
  },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'App id' },
    ...EXEC_ARGS,
  },
  run: (c) => handler(async (ctx, args) => {
    const id = resourceIdSegment(args.id);
    const words: string[] = args._.slice(1);
    // One word is a shell's command line only when no -- says it is a program.
    const body: Record<string, unknown> = { cmd: words.length === 1 && !c.rawArgs.includes('--') ? ['sh', '-c', words[0]] : words };
    if (args.cwd !== undefined) body.cwd = args.cwd;
    if (args.env !== undefined) body.env = Object.fromEntries(Object.entries(parseEnv(args.env, 'env')).map(([k, v]) => [k, v.value]));
    if (args.timeout !== undefined) {
      const s = Number(args.timeout);
      if (!Number.isFinite(s) || s <= 0) throw new CliError('--timeout must be a positive number of seconds');
      body.timeout_ms = Math.max(Math.round(s * 1000), 100);
    }
    const r = await ctx.client.post(`${vmPath(id, args.vm)}/exec`, body).catch((e) => {
      throw e?.body?.state === 'sleeping' ? new CliError('the app is asleep, so nothing was run', `a request to its URL wakes it: pt app open ${id}`) : orWhichVms(args.vm)(e);
    });
    // Not process.exit(): it drops what a pipe has not taken yet, and an answer can be megabytes.
    // A command with no status of its own (-1) did not succeed.
    process.exitCode = r.timed_out ? 124 : r.exit_code >= 0 && r.exit_code <= 255 ? r.exit_code : 1;
    const format = args.json ? 'json' : ctx.output;
    if (format !== 'table') return render(r, format);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.truncated) process.stderr.write(paint.yellow('•') + ' output cut at 1 MiB per stream; write it to a file to read it all\n');
    if (r.timed_out) process.stderr.write(paint.red('✗ ') + `command timed out after ${Number(args.timeout ?? EXEC_TIMEOUT_S)}s\n`);
    else if (r.error && !r.stderr) process.stderr.write(paint.red('✗ ') + termLines(r.error) + '\n');
    sayWhichVm(ctx, args, r);
  }, { resourceIds: false })(c),
});

const open = defineCommand({
  meta: { name: 'open', description: 'Open the app\'s URL in the browser.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const app = await ctx.client.get(`/v1/apps/${args.id}`);
    if (app.access_mode === 'none') throw new CliError('the app has no address: its access is none', `to give it one: pt app set ${args.id} --access public`);
    if (!app.url) throw new CliError('app has no URL yet', 'deploy it first, or check `pt app get`');
    note(ctx, paint.dim('opening ') + shownLink(app.url));
    openUrl(app.url, { quiet: ctx.quiet });
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete an app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`/v1/apps/${args.id}`);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
    warnIfRan(r);
  }),
});

/* ── custom domains ─────────────────────────────────────────────────────── */

type Dns = { txt: { host: string; value: string }; cname: { host: string; target: string }; is_apex?: boolean; apex_note?: string | null };
/** The two records a domain needs, as lines to copy into a DNS provider. */
export function dnsLines(i: Dns | undefined): string[] {
  if (!i) return [];
  const w = Math.max(i.cname.host.length, i.txt.host.length);
  return [`  CNAME  ${i.cname.host.padEnd(w)}  ${i.cname.target}`, `  TXT    ${i.txt.host.padEnd(w)}  ${i.txt.value}`];
}
function sayDns(ctx: Ctx, app: string, d: { id?: string; dns_instructions?: Dns }): void {
  const i = d.dns_instructions;
  if (!i) return;
  note(ctx, 'Add these records at your DNS provider:');
  for (const l of dnsLines(i)) note(ctx, l);
  if (i.is_apex && i.apex_note) note(ctx, paint.yellow('•') + ` ${termLines(i.apex_note)}`);
  if (d.id) note(ctx, paint.dim(`then: pt app domain verify ${app} ${d.id}`));
}
const DOMAIN_COLS: Column[] = [
  { key: 'hostname' }, stateCol('status'),
  { key: 'redirect_to', header: 'redirects to', get: (d) => d.redirect_to ?? '-' },
  { key: 'reason', header: 'dns', get: (d) => d.reason?.code ?? '-' },
  { key: 'verified_at', header: 'verified', get: (d) => (d.verified_at ? String(d.verified_at).slice(0, 19).replace('T', ' ') : '-') }, { key: 'id' },
];
const APP_ID = { id: { type: 'positional', required: true, description: 'App id' } } as const;
const DOMAIN_ID = { domain: { type: 'positional', required: true, description: 'Domain id, from `pt app domain ls`' } } as const;

const domainAdd = defineCommand({
  meta: { name: 'add', description: 'Point a domain you own at the app. Prints the DNS records to add.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, hostname: { type: 'positional', required: true, description: 'e.g. www.example.com' } },
  run: handler(async (ctx, args) => {
    // A pasted URL's scheme and closing slash go; the rest is the API's to read, or to refuse, as typed.
    const hostname = String(args.hostname).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    // An app's domain limit is a 429 that no retry lifts: it is answered at once.
    const d = await ctx.client.request('POST', `/v1/apps/${args.id}/domains`, { body: { hostname }, retry429: false });
    note(ctx, paint.green('✓') + ` added ${d.hostname ?? hostname} (${d.id}), pending`);
    sayDns(ctx, args.id, d);
    render(d, ctx.output);
  }),
});
const domainList = defineCommand({
  meta: { name: 'ls', description: 'List the app\'s custom domains.' },
  args: { ...GLOBAL_ARGS, ...APP_ID },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}/domains`), ctx.output, DOMAIN_COLS)),
});
const domainVerify = defineCommand({
  meta: { name: 'verify', description: 'Check the domain\'s DNS records, and serve the app on it once they are right.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, ...DOMAIN_ID },
  run: handler(async (ctx, args) => {
    const did = resourceIdSegment(args.domain, 'domain id');
    try {
      const d = await ctx.client.post(`/v1/apps/${args.id}/domains/${did}/verify`, {});
      note(ctx, paint.green('✓') + ` ${d.hostname ?? did} is ${d.status ?? 'verified'}`);
      render(d, ctx.output);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.code === 'dns_timeout') throw new CliError(`not verified: ${e.message}`);   // nothing was decided about the records
      if (e.status !== 400 && e.status !== 422) throw e;
      const seen = e.body as { status?: string; dns_instructions?: Dns } | undefined;
      sayDns(ctx, args.id, { dns_instructions: seen?.dns_instructions });
      const serves = seen?.status === 'verified' || seen?.status === 'active';
      throw new CliError(`${serves ? 'the domain still serves, but its DNS is wrong' : 'not verified'}: ${e.message}${e.code ? ` [${e.code}]` : ''}`,
        serves ? 'it is suspended if this stays wrong; run verify again once the records are back' : 'DNS changes can take a few minutes to show; run verify again once the records are in place');
    }
  }),
});
const domainRedirect = defineCommand({
  meta: { name: 'redirect', description: 'Send visitors of one of the app\'s domains to another, with the same path and query (308).' },
  args: { ...GLOBAL_ARGS, ...APP_ID, ...DOMAIN_ID, to: { type: 'positional', required: false, description: 'A verified domain of the app, e.g. www.example.com' }, off: { type: 'boolean', description: 'Serve the app on it again' } },
  run: handler(async (ctx, args) => {
    const did = resourceIdSegment(args.domain, 'domain id');
    if (!args.to === !args.off) throw new CliError(args.to ? '--off takes no hostname' : 'needs the hostname to redirect to', 'pt app domain redirect APP_ID DOMAIN_ID www.example.com, or --off');
    const d = await ctx.client.patch(`/v1/apps/${args.id}/domains/${did}`, { redirect_to: args.off ? null : args.to });
    note(ctx, paint.green('✓') + (d.redirect_to ? ` ${d.hostname} redirects to ${d.redirect_to}` : ` ${d.hostname} serves the app`));
    render(d, ctx.output);
  }),
});
const domainRm = defineCommand({
  meta: { name: 'rm', description: 'Remove a custom domain from the app.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, ...DOMAIN_ID },
  run: handler(async (ctx, args) => {
    const did = resourceIdSegment(args.domain, 'domain id');
    const r = await ctx.client.del(`/v1/apps/${args.id}/domains/${did}`);
    note(ctx, paint.green('✓') + ` removed ${did}`);
    if (ctx.output !== 'table') render(r, ctx.output);
  }),
});
const domain = defineCommand({
  meta: { name: 'domain', description: 'Serve the app on your own domains.' },
  subCommands: { add: domainAdd, ls: domainList, list: domainList, verify: domainVerify, redirect: domainRedirect, rm: domainRm, delete: domainRm },
});

/* ── traces ─────────────────────────────────────────────────────────────── */

type SpanStep = { id: string; parent: string | null; name: string; start_ms: number; ms: number; error?: boolean; message?: string | null; /** A request of its own. */ entry?: boolean };
const MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** `1h` or `250ms` in ms: whole ones, and no more than the API takes. */
const msOf = (flag: string, v: string, most: number, said: string): number => {
  const [, whole, part = '', unit] = /^(\d+)(?:\.(\d+))?(ms|s|m|h|d)$/.exec(v) ?? [];
  // In whole numbers: as a fraction 1000000.5 is as good as 1000000, and 1.001s is not exactly 1001ms.
  const one = BigInt(10) ** BigInt(part.length), all = whole ? BigInt(whole + part) * BigInt(MS[unit]) : BigInt(0);
  if (!all) throw new CliError(`${flag} must be a time, like 1h, 1s or 250ms`);
  if (all % one) throw new CliError(`${flag} must be whole milliseconds, 1ms at least`);
  if (all / one > BigInt(most)) throw new CliError(`${flag} must be ${said}`);
  return Number(all / one);
};
/** A range that began 31 days ago is a moment too long by the time it is there. */
const LONGEST = 31 * MS.d - MS.m, SLOWEST = 99_999_999;
const clock = (t: unknown) => String(t).slice(0, 19).replace('T', ' ');
const took = (ms: unknown): string => (typeof ms !== 'number' ? '-' : ms < 999.5 ? `${ms < 9.95 ? Number(ms.toFixed(1)) : Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);
/** `from A to B, since C`: three times at most. The API ends one that goes on in the future. */
const during = (all: Array<{ since: string; until: string }>, said: (one: any) => string = () => ''): string =>
  all.slice(0, 3).map((s) => said(s) + (Date.parse(s.until) < Date.now() ? `from ${clock(s.since)} to ${clock(s.until)}` : `since ${clock(s.since)}`)).join(', ') + (all.length > 3 ? ` and ${all.length - 3} more` : '');
const orNoTraces = (e: any): never => { throw e?.status === 404 && e.body?.error === 'no such route' ? new CliError('this server has no traces for apps yet', 'update the server') : e; };
const TRACE_COLS: Column[] = [
  { key: 't', header: 'time', get: (r) => clock(r.t) },
  { key: 'name', header: 'request', get: (r) => r.name || '-' },
  { key: 'status', get: (r) => (r.partial ? 'partial' : r.status || (r.error ? 'failed' : '-')), color: (r) => (r.error ? paint.red : undefined) },
  { key: 'ms', header: 'took', get: (r) => took(r.ms) },
  { key: 'spans', header: 'steps', get: (r) => (r.incomplete ? `${r.spans} or more` : r.spans) },
  { key: 'id', header: 'trace' },
];

const traces = defineCommand({
  meta: { name: 'traces', description: 'List the requests the app sent traces of, the newest first.' },
  args: {
    ...GLOBAL_ARGS, ...APP_ID,
    since: { type: 'string', description: 'How far back, like 30m, 6h or 7d (default 1h)' },
    slow: { type: 'string', description: 'Only those that took this long, like 1s or 250ms, the slowest first' },
    errors: { type: 'boolean', description: 'Only those that failed' },
    route: { type: 'string', description: 'Only this route, e.g. "GET /orders/:id"' },
    cursor: { type: 'string', description: 'The next page, as the last one gave it (`older` in -o json). It keeps the time and the order; give the filters again' },
  },
  run: handler(async (ctx, args) => {
    const since = msOf('--since', args.since ?? '1h', LONGEST, 'less than 31 days'), slow = args.slow === undefined ? undefined : msOf('--slow', args.slow, SLOWEST, 'under 28 hours');
    const from = Date.now() - since, match = slow || args.errors || args.route ? ' match' : '';
    const r = await ctx.client.get(`/v1/apps/${args.id}/traces`, {
      ...(args.cursor === undefined ? { since: new Date(from).toISOString(), sort: slow === undefined ? 'new' : 'slow' } : { cursor: args.cursor }),
      min_ms: slow, errors: args.errors ? 'true' : undefined, route: args.route, limit: 50,
    }).catch(orNoTraces);
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (r.capped?.length) note(ctx, paint.yellow('•') + ` the daily limit was used up ${during(r.capped)}: requests of that time can be missing`);
    // On purpose: whole traces are left out while the app is very busy.
    if (r.sampled?.length) note(ctx, paint.dim(during(r.sampled, (s) => `1 in ${s.one_of} traces kept `)));
    const kept = Date.parse(r.kept_since) > from && clock(r.kept_since);
    if (!r.traces.length) return note(ctx, args.cursor !== undefined ? `no more requests${match}` : `no requests with traces ${kept ? `since ${kept}` : `in the last ${args.since ?? '1h'}`}${match}${kept ? ': older ones are not kept' : ''}`);
    if (kept) note(ctx, paint.dim(`kept since ${kept}`));
    render(r.traces, ctx.output, TRACE_COLS);
    if (r.older) note(ctx, paint.dim(`more: the same command with --cursor ${termSafe(r.older)}`));
  }),
});

const grouped = (steps: SpanStep[], by: (s: SpanStep) => string): Map<string, SpanStep[]> => {
  const m = new Map<string, SpanStep[]>();
  for (const s of steps) { const k = by(s), g = m.get(k); if (g) g.push(s); else m.set(k, [s]); }
  return m;
};
/** As many steps as this, side by side, of one name and with none under them, are one line. */
const SAME = 3;
/** Steps deeper than this are not moved further in: a trace can be a chain of thousands. */
const DEEP = 20;
/** The time at least one of them ran: at once, they did not take the sum. */
const covered = (steps: SpanStep[]): number => {
  let sum = 0, end = -Infinity;
  for (const s of steps) { const to = s.start_ms + s.ms; if (to > end) { sum += to - Math.max(s.start_ms, end); end = to; } }
  return sum;
};
/** The steps as lines, each under the one that began it. One whose parent has not arrived stands on its own. */
export function traceLines(spans: SpanStep[]): Array<{ step: string; at: number; ms: number; error: string | null }> {
  const all = [...spans].sort((a, b) => a.start_ms - b.start_ms), ids = new Set(all.map((s) => s.id)), start = all[0]?.start_ms ?? 0;
  const under = grouped(all, (s) => (s.parent && s.parent !== s.id && ids.has(s.parent) ? s.parent : ''));
  const lines: ReturnType<typeof traceLines> = [], seen = new Set<string>();
  // The last is the next: a function that calls itself would run out of stack in a long chain.
  const todo: Array<{ s: SpanStep; depth: number; named: Map<string, SpanStep[]> }> = [];
  const put = (steps: SpanStep[], depth: number) => {
    // Not a request, and not at the top, where steps are that lost theirs.
    const named = grouped(depth ? steps.filter((s) => !s.entry && !under.has(s.id)) : [], (s) => s.name);
    for (const s of [...steps].reverse()) todo.push({ s, depth, named });
  };
  put(all, 0);   // steps that name each other as their parent hang from nothing
  put(under.get('') ?? [], 0);
  for (let next; (next = todo.pop());) {
    const { s, depth, named } = next;
    if (seen.has(s.id)) continue;
    const same = s.entry || under.has(s.id) ? [] : named.get(s.name) ?? [], folded = same.length >= SAME, of = folded ? same : [s];
    for (const x of of) seen.add(x.id);
    const bad = of.find((x) => x.error);
    lines.push({ step: `${'  '.repeat(Math.min(depth, DEEP))}${s.name}${folded ? ` ×${same.length}` : ''}`, at: s.start_ms - start, ms: covered(of), error: bad ? bad.message || 'failed' : null });
    put(under.get(s.id) ?? [], depth + 1);
  }
  return lines;
}
const trace = defineCommand({
  meta: { name: 'trace', description: 'Show one request step by step. Steps that ran again and again are one line; -o json has each.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, trace: { type: 'positional', required: true, description: 'Trace id, from `pt app traces`' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/apps/${args.id}/traces/${resourceIdSegment(args.trace, 'trace id')}`).catch(orNoTraces);
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (r.partial) note(ctx, paint.yellow('•') + ' partial: its first step has not arrived, these are the steps so far');
    if (r.incomplete) note(ctx, paint.yellow('•') + ' some of its steps may be missing');
    if (r.truncated) note(ctx, paint.yellow('•') + ` it has more steps than fit here, ${r.spans.length} are shown`);
    render(traceLines(r.spans), ctx.output, [
      { key: 'step' }, { key: 'at', header: 'starts', get: (l) => took(l.at) }, { key: 'ms', header: 'took', get: (l) => took(l.ms) }, { key: 'error', get: (l) => l.error ?? '', color: () => paint.red },
    ]);
  }),
});

/* ── alerts ─────────────────────────────────────────────────────────────── */

type Alert = { kind: string; on: boolean; threshold?: number | null; unit?: string | null; for_minutes?: number | null; email?: boolean; webhook?: boolean; state?: string };
/** What sets an alert off: `above 90%, 10m`. Nothing for one that goes off at once. */
const alertRule = (a: Alert): string => [a.threshold != null && `above ${a.threshold}${a.unit === '%' ? '%' : a.unit ? ` ${a.unit}` : ''}`, a.for_minutes != null && `${a.for_minutes}m`].filter(Boolean).join(', ');
const alertTold = (a: Alert): string => [a.email && 'email', a.webhook && 'webhook'].filter(Boolean).join(', ');
/** Why the last one is over, in words; a reason from a newer server as it is. */
const ALERT_ENDED: Record<string, string> = { recovered: 'recovered', asleep: 'app fell asleep', stopped: 'app stopped', off: 'alert turned off', deleted: 'app deleted' };
const ALERT_COLS: Column[] = [
  { key: 'kind' },
  { key: 'state', get: (a) => (a.state === 'no_data' ? 'no recent data' : a.state), color: (a) => (a.state === 'firing' ? paint.red : a.state === 'ok' ? paint.green : paint.dim) },
  { key: 'when', get: (a) => alertRule(a) || '-' },
  { key: 'tells', get: (a) => alertTold(a) || 'nobody' },
  { key: 'last', header: 'last fired', get: (a) => (a.last ? String(a.last.fired_at).slice(0, 19).replace('T', ' ') : '-') },
  { key: 'ended', get: (a) => (a.last?.resolved_at ? ALERT_ENDED[a.last.resolution] ?? a.last.resolution ?? 'yes' : '-') },
];
const ALERT_KIND = { kind: { type: 'positional', required: true, description: 'Which one, from `pt app alert ls`, e.g. app_down' } } as const;
const alertPath = (args: { id?: string; kind?: string }): string => `/v1/apps/${args.id}/alerts/${resourceIdSegment(String(args.kind).replaceAll('-', '_'), 'alert kind')}`;
/** Only an address the server does not know is "no such route"; an app or an alert that is not there has its own words. */
const orNoAlerts = (e: any): never => { throw e?.status === 404 && e.body?.error === 'no such route' ? new CliError('this server has no alerts for apps yet', 'update the server') : e; };
const onOff = (flag: string, v: unknown): boolean | undefined => {
  if (v === undefined || v === 'on' || v === 'off') return v === undefined ? undefined : v === 'on';
  throw new CliError(`${flag} is on or off`);
};

const alertList = defineCommand({
  meta: { name: 'ls', description: 'List the app\'s alerts: how each one stands, what sets it off, when it last did and how that ended.' },
  args: { ...GLOBAL_ARGS, ...APP_ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/apps/${args.id}/alerts`).catch(orNoAlerts);
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (!r.alerts.length) return note(ctx, 'this app has no alerts');   // a preview
    // Mail that is not set up tells nobody, and neither does a webhook that is not there.
    render(r.alerts.map((a: Alert) => ({ ...a, email: a.email && r.channels.email, webhook: a.webhook && r.channels.webhook, last: r.events.find((e: any) => e.kind === a.kind) })), ctx.output, ALERT_COLS);
  }),
});
const alertSet = defineCommand({
  meta: { name: 'set', description: 'Turn an alert on or off, or change what sets it off and who is told.' },
  args: {
    ...GLOBAL_ARGS, ...APP_ID, ...ALERT_KIND,
    on: { type: 'boolean', description: 'Turn it on' }, off: { type: 'boolean', description: 'Turn it off' },
    above: { type: 'string', description: 'Go off above this many percent' },
    for: { type: 'string', description: 'Only when it lasts this long: 1m, 2m, 5m, 10m, 15m or 30m' },
    email: { type: 'string', description: 'on or off: email the organization\'s owners and admins' },
    webhook: { type: 'string', description: 'on or off: send it to the organization\'s webhooks' },
  },
  run: handler(async (ctx, args) => {
    if (args.on && args.off) throw new CliError('--on and --off: give one');
    const above = args.above === undefined ? undefined : Number(args.above), minutes = args.for === undefined ? undefined : /^(\d+)m?$/.exec(args.for)?.[1];
    if (above !== undefined && !Number.isFinite(above)) throw new CliError('--above must be a number');
    if (args.for !== undefined && !minutes) throw new CliError('--for must be minutes, like 5m');
    const body = Object.fromEntries(Object.entries({
      on: args.on ? true : args.off ? false : undefined, threshold: above, for_minutes: minutes && Number(minutes), email: onOff('--email', args.email), webhook: onOff('--webhook', args.webhook),
    }).filter(([, v]) => v !== undefined));
    if (!Object.keys(body).length) throw new CliError('nothing to change', 'give --on, --off, --above, --for, --email or --webhook');
    sayAlert(ctx, await ctx.client.put(alertPath(args), body).catch(orNoAlerts));
  }),
});
const alertReset = defineCommand({
  meta: { name: 'reset', description: 'Put an alert back to its default.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, ...ALERT_KIND },
  run: handler(async (ctx, args) => sayAlert(ctx, await ctx.client.del(alertPath(args)).catch(orNoAlerts))),
});
/** The alert as it is now. */
function sayAlert(ctx: Ctx, a: Alert): void {
  const rule = alertRule(a), told = alertTold(a);
  note(ctx, paint.green('✓') + ` ${a.kind} is ${a.on ? 'on' : 'off'}${a.on ? `${rule && ` (${rule})`}, ${told ? `tells by ${told}` : 'tells nobody'}` : ''}`);
  if (ctx.output !== 'table') render(a, ctx.output);
}
const alert = defineCommand({
  meta: { name: 'alert', description: 'See and set the app\'s alerts.' },
  subCommands: { ls: alertList, list: alertList, set: alertSet, reset: alertReset },
});

/* ── templates ──────────────────────────────────────────────────────────── */
type Template = { id: string; name: string; about: string; docs: string; access_mode: string; asks: { key: string; ask: string }[]; note: string | null };
/** The templates of the server, which may be from before there were any. */
const templatesOf = async (ctx: Ctx): Promise<Template[]> => (await ctx.client.get('/v1/apps/templates').catch((e) => {
  throw e?.status === 404 ? new CliError('this server has no app templates yet', 'update the server') : e;
})).templates;

const templateList = defineCommand({
  meta: { name: 'ls', description: 'List programs that are ready to run as an app.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await templatesOf(ctx), ctx.output, [
    { key: 'id' }, { key: 'about' }, { key: 'access_mode', header: 'opened with', get: (t) => (t.access_mode === 'public' ? 'its link' : `its ${t.access_mode}`) },
    { key: 'asks', header: 'needs', get: (t) => t.asks.map((a: Template['asks'][number]) => a.key).join(', ') || '-' },
  ])),
});
const templateDeploy = defineCommand({
  meta: { name: 'deploy', description: 'Make an app from a template and deploy it. From then on it is an app like any other.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Which one, from `pt app template ls`' },
    slug: { type: 'positional', required: true, description: 'The new app\'s name, a DNS label (lowercase, hyphens)' },
    secret: { type: 'string', repeatable: true, description: 'What the template needs, "K=V,K2=V2". Repeatable. Left out, it is asked for without showing it' },
    region: { type: 'string' },
    'access-secret': RUNTIME_ARGS['access-secret'],
    ...WAIT_ARG,
  },
  run: handler(async (ctx, args) => {
    const t = (await templatesOf(ctx)).find((x) => x.id === args.id);
    if (!t) throw new CliError(`there is no template ${args.id}`, 'see `pt app template ls`');
    const given = Object.fromEntries(Object.entries(parseEnv(args.secret, 'secret')).map(([k, v]) => [k, v.value]));
    const other = Object.keys(given).filter((k) => !t.asks.some((a) => a.key === k));
    if (other.length) throw new CliError(`--secret: ${t.id} does not ask for ${other.join(', ')}`, `set other variables once the app is there: pt app env APP_ID --set`);
    for (const { key, ask } of t.asks) {
      if (!given[key] && process.stdin.isTTY && !ctx.noInput) given[key] = (await promptHidden(`${termSafe(key)} (not echoed). ${termSafe(ask)}: `)).trim();
      if (!given[key]) throw new CliError(`${t.id} needs ${key}: ${termSafe(ask)}`, `give --secret ${key}=…, or leave it out in a terminal to be asked`);
    }
    const secret = args['access-secret'] ?? (isProtected(t.access_mode) ? process.env.PT_APP_ACCESS_SECRET || undefined : undefined);
    const body = { slug: args.slug, env: given, ...(args.region ? { region: args.region } : {}), ...(secret ? { access_secret: secret } : {}) };
    const r = await ctx.client.post(`/v1/apps/templates/${resourceIdSegment(t.id, 'template')}/deploy`, body);
    note(ctx, paint.green('✓') + ` created ${r.slug} from ${t.id} → ${r.id}${r.url ? ` at ${r.url}` : ''}`);
    // Before anything that can fail or be interrupted, and with -q too: the server does not say these again. As JSON they are in the answer.
    const once = { ...r.generated.env, ...(r.generated.access_secret ? { [`the ${t.access_mode} that opens it`]: r.generated.access_secret } : {}) };
    if (ctx.output === 'table' && Object.keys(once).length) {
      process.stderr.write(`${paint.yellow('!')} keep these, they are not shown again:\n${Object.entries(once).map(([k, v]) => `  ${termSafe(k)}: ${termSafe(String(v))}\n`).join('')}`);
    } else if (ctx.output !== 'table') render(r, ctx.output);
    if (t.note) note(ctx, `  ${termSafe(t.note)}`);
    await queued(ctx, args, r.id, r.deployment, 'deploying');
  }),
});
const template = defineCommand({
  meta: { name: 'template', description: 'Programs that are ready to run as an app.' },
  subCommands: { ls: templateList, list: templateList, deploy: templateDeploy },
});

/* ── previews of pull requests ──────────────────────────────────────────── */

type PullRequest = {
  number: number; title?: string | null; sha?: string | null; waits?: { message: string } | null;
  preview?: { id: string; url: string; state: string; live_sha?: string | null; deployment?: { status: string; error?: { message: string } | null } | null } | null;
};
/** How its last deployment stands, and once that is live how the app does. One without a preview waits, or had it deleted. */
const pullState = ({ preview: p, waits }: PullRequest): string => (!p ? (waits ? 'waiting' : 'deleted') : p.deployment && p.deployment.status !== 'live' ? p.deployment.status : p.state);
/** Every row of a table is as wide as its longest. */
const cutTitle = (s?: string | null) => { const all = [...(s ?? '')]; return all.length > 50 ? `${all.slice(0, 49).join('')}…` : s; };
const PULL_COLS: Column[] = [
  { key: 'number', header: 'pr', get: (r) => `#${r.number}` },
  { key: 'state', get: pullState, color: (r) => tone(pullState(r)) },
  { key: 'sha', header: 'commit', get: (r) => r.sha?.slice(0, 7) },
  { key: 'serves', get: (r) => r.preview?.live_sha?.slice(0, 7) },
  { key: 'url', get: (r) => r.preview?.url?.replace(/^https?:\/\//, '').replace(/\/$/, '') },
  { key: 'id', get: (r) => r.preview?.id },
  { key: 'title', get: (r) => cutTitle(r.title) },
];
/** Why there are none though they were turned on; a reason from a newer server is not known here. */
const PAUSED: Record<string, string> = {
  moved: ': the app is built from another repository, or through another connection, than when they were turned on',
  disconnected: ': the connection that they were turned on for was removed',
};
/** An older server and an organization that has no apps give the same answer. */
const orNoPreviews = (e: any): never => { throw e?.status === 404 && e.body?.error === 'no such route' ? new CliError('this server has no previews of pull requests yet, or this organization has no apps') : e; };

const hookCreate = defineCommand({
  meta: { name: 'create', description: 'Make the app\'s deploy hook: one POST to it deploys the app. Its key is a secret, shown once.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, replace: { type: 'boolean', description: 'End the hook the app has, and make another' } },
  run: handler(async (ctx, args) => {
    const { deploy_hook: has } = await ctx.client.get(`/v1/apps/${args.id}`);
    if (has === undefined) throw new CliError('this server has no deploy hooks yet', 'update the server');
    if (has && !args.replace) throw new CliError(`the app has a deploy hook, made ${String(has.created_at).slice(0, 19).replace('T', ' ')}`, '--replace makes another, and that one stops working at once');
    const r = await ctx.client.post(`/v1/apps/${args.id}/deploy-hook`, {});
    const at = new URL(ctx.apiUrl.replace(/\/+$/, '') + r.path), url = at.origin + at.pathname, key = at.searchParams.get('key');
    if (ctx.output !== 'table') return render({ url, key, created_at: r.created_at }, ctx.output);
    note(ctx, paint.green('✓') + ' this deploys the app:');
    process.stdout.write(termSafe(`curl -X POST -H "Authorization: Bearer ${key}" ${url}`) + '\n');
    note(ctx, paint.dim('  the key is a secret, shown this once: whoever has it can deploy the app'));
    note(ctx, paint.dim('  a tool that can only call an address takes it there, in place of the header: ?key=KEY'));
  }),
});
const hookRm = defineCommand({
  meta: { name: 'rm', description: 'Remove the app\'s deploy hook. Its address stops working at once.' },
  args: { ...GLOBAL_ARGS, ...APP_ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`/v1/apps/${args.id}/deploy-hook`);
    note(ctx, paint.green('✓') + ` ${args.id} has no deploy hook now`);
    if (ctx.output !== 'table') render(r, ctx.output);
  }),
});
const hook = defineCommand({
  meta: { name: 'hook', description: 'The app\'s deploy hook: a secret address that deploys it, for a tool without an API key.' },
  subCommands: { create: hookCreate, rm: hookRm, delete: hookRm },
});

const previewList = defineCommand({
  meta: { name: 'ls', description: 'List the pull requests that have a preview, wait for one, or had theirs deleted. A preview is an app: `pt app logs`, `open` and `rm` take its id.' },
  args: { ...GLOBAL_ARGS, ...APP_ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/apps/${args.id}/previews`).catch(orNoPreviews), all: PullRequest[] = r.pull_requests;
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (!r.enabled) note(ctx, paint.yellow('•') + (r.paused_by ? ` previews are paused${PAUSED[r.paused_by] ?? ''}` : ' previews are not turned on for this app'));
    else if (!all.length) note(ctx, 'no pull request has a preview, or waits for one');
    if (!all.length) return;
    render(all, ctx.output, PULL_COLS);
    if (r.total > all.length) note(ctx, paint.dim(`the first ${all.length} of ${r.total}`));
    // Many wait for the same: said once.
    const why = new Map<string, string[]>();
    for (const p of all) {
      const said = p.waits?.message ?? p.preview?.deployment?.error?.message;
      if (said) why.set(said, [...(why.get(said) ?? []), `#${p.number}`]);
    }
    for (const [said, of] of why) note(ctx, `${paint.yellow('•')} ${of.join(', ')}: ${termLines(said)}`);
  }),
});
const previewDeploy = defineCommand({
  meta: { name: 'deploy', description: 'Deploy the newest commit of an open pull request, also when its preview was deleted.' },
  args: { ...GLOBAL_ARGS, ...APP_ID, number: { type: 'positional', required: true, description: 'The number of the pull request, e.g. 7' } },
  run: handler(async (ctx, args) => {
    const n = /^#?([1-9]\d{0,8})$/.exec(args.number)?.[1];
    if (!n) throw new CliError('NUMBER is the number of a pull request, like 7');
    const r = await ctx.client.post(`/v1/apps/${args.id}/previews/${n}/deploy`, {}).catch(orNoPreviews);
    note(ctx, paint.green('✓') + ` #${n} is in line to be deployed`);
    note(ctx, paint.dim(`  how it goes: pt app preview ls ${args.id}`));
    if (ctx.output !== 'table') render(r, ctx.output);
  }),
});
const preview = defineCommand({
  meta: { name: 'preview', description: 'See the previews of the app\'s pull requests, and deploy one.' },
  subCommands: { ls: previewList, list: previewList, deploy: previewDeploy },
});

function lifecycle(name: string, verb: string, done: string) {
  return defineCommand({
    meta: { name, description: `${name[0].toUpperCase() + name.slice(1)} an app.` },
    args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
    run: handler(async (ctx, args) => {
      const r = await ctx.client.post(`/v1/apps/${args.id}/${verb}`, {});
      note(ctx, paint.green('✓') + ` ${done} ${args.id}${r?.deployment ? ` (release ${r.deployment.seq} is booting it again)` : ''}`);
      saySource(ctx, r, args.id);
      warnIfRan(r);
    }),
  });
}

export const appCommand = defineCommand({
  meta: { name: 'app', description: 'Manage on-demand apps.' },
  subCommands: {
    list, ls: list, get, create, deploy, set, update: set, env, deployments, cancel, rollback, logs, exec, open,
    start: lifecycle('start', 'start', 'starting'), stop: lifecycle('stop', 'stop', 'stopped'), restart: lifecycle('restart', 'restart', 'restarting'),
    domain, traces, trace, alert, preview, project, template, hook, 'log-target': appLogTarget, rm, delete: rm,
  },
});

export const appListing = listing('app', appCommand);
/** The `pt app` command a line names, ready to run; null when the line is for another command (../flags.ts). */
export const readApp = (words: string[], others: string[]): Typed | null => readStrict(words, 'app', appCommand, others);
