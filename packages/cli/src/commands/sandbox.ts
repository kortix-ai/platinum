import { defineCommand } from 'citty';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join, posix } from 'node:path';
import { ProcessHandle, Sandbox } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, spinner, note, noFlag, parseTtl, portSegment, resourceIdSegment, sdk, viaSdk } from '../util';
import { render, paint, termLines, termSafe, type Column } from '../output';
import { openUrl, shownLink } from '../browser';
import { CliError, type Ctx } from '../context';
import { ApiError } from '../client';
import { readStrict, type Typed } from '../flags';
import { resolveSandboxId } from '../resolve';
import { mountHandle, repeated, reportCommit, volumeFlagsToMap } from './volume';

// citty parses `--no-wait` as the NEGATION of a `wait` flag (args.wait === false)
// rather than setting args['no-wait'], so reading only the latter silently
// ignored the flag and every create blocked until running. Accept both spellings.
const noWait = (args: Record<string, unknown>): boolean =>
  args['no-wait'] === true || args.wait === false;

const AGE = (iso?: string | number) => {
  if (!iso) return '-';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
const stateColor = (s: string) => s === 'running' ? paint.green(s) : /fail|error/.test(s) ? paint.red(s) : paint.yellow(s);

// Ready templates visible to the current key's org. Used to resolve a default
// (don't hardcode `pt-base` — templates are org-scoped, so it may not exist) and
// to show a real list when a template name is wrong.
async function readyTemplates(ctx: Ctx): Promise<any[]> {
  const r = await ctx.client.get('/v1/templates').catch(() => []);
  const rows = Array.isArray(r) ? r : (r?.rows ?? []);
  return rows.filter((t: any) => t.state === 'ready');
}

/** A template with the NVIDIA driver, by its name: GPU_TEMPLATE_NAME in apps/api/src/gpuTemplate.ts. */
export const GPU_TEMPLATE_NAME = /^(cuda|cuda-pytorch|(own-)?cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8})$/i;

// The template a create names when -t is absent: pt-base or another ready one,
// else none (undefined), and the API builds its default image on that create.
// With GPUs it names none: the API boots its template with the NVIDIA driver.
async function defaultTemplate(ctx: Ctx, given: string | undefined, gpus = 0): Promise<string | undefined> {
  if (given) return given;
  if (gpus > 0) return undefined;
  // Browsers on, the list also holds the images the browser service builds for itself.
  // A GPU template is 20 GB of driver and CUDA for nothing without a GPU.
  const ready = (await readyTemplates(ctx)).filter((t) => !/^(headful-)?browser-[0-9a-f]{8}-[0-9a-f]{8}$/.test(String(t.name)) && !GPU_TEMPLATE_NAME.test(String(t.name)));
  if (!ready.length) {
    note(ctx, paint.dim('no ready template yet: this first create builds the default one (a few minutes)'));
    return undefined;
  }
  const template = String((ready.find((t) => t.name === 'pt-base') ?? ready[0]).name);
  note(ctx, paint.dim(`using template ${paint.cyan(template)}  (no -t given; ${ready.length} ready)`));
  return template;
}

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || paint.dim('-') },
  { key: 'state', get: (r) => stateColor(String(r.state ?? '-')) },
  { key: 'template', get: (r) => r.templateName || r.template_name || r.template || '-' },
  { key: 'region', get: (r) => r.region || '-' },
  // Only a non-default runtime is worth a cell: every sandbox was a microVM before runtimes existed.
  { key: 'runtime', get: (r) => (r.runtime && r.runtime !== 'microvm') ? r.runtime : paint.dim('-') },
  { key: 'age', header: 'age', get: (r) => AGE(r.createdAt || r.created_at) },
];

// citty gives a string for one --secret and an array for several. Commas split
// too, because a secret name and a `sec_…` id can never contain one (both are
// [a-z0-9_-] / Crockford base32), so there is no ambiguity to trade away.
// `name=ENV` names the variable a placeholder-mode secret is delivered as
// (`--secret openai=OPENAI_API_KEY`); `=` can appear in neither a name nor an id.
export const secretRefs = (v: unknown): Array<string | { secret: string; env: string }> =>
  (v === undefined ? [] : (Array.isArray(v) ? v : [v]))
    .flatMap((s) => String(s).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf('=');
      return i > 0 ? { secret: s.slice(0, i), env: s.slice(i + 1) } : s;
    });

// Any *fail*/*error* state (failed, failed-start, error, boot-error…), a lost
// host, or a delete is terminal — bail immediately instead of polling until the
// timeout. Same set as the SDKs.
const isDoomed = (s: string) => s === 'deleted' || s === 'lost' || /fail|error/i.test(String(s || ''));

// Poll a sandbox until it reaches `state` (or a terminal-failure state), or the
// deadline elapses. The killer feature for a sandbox CLI.
//
// The first look is immediate and the next ones come quickly, backing off to
// 1.5 s: a create or resume lands in ~0.2-0.6 s, and a fixed 1.5 s step answered
// every wait ~0.75 s late on average (prod 2026-10-31: running 0.49 s after the
// create, seen by the CLI at 1.83 s).
export const WAIT_POLL_START_MS = 150;
export const WAIT_POLL_MAX_MS = 1500;
export const nextWaitPoll = (ms: number) => Math.min(WAIT_POLL_MAX_MS, Math.round(ms * 1.6));
//
// As in the SDK's waitState: `paused` is the `stopped` the API reports, and with
// `failFastSettled` (`pt sandbox wait`) a wait for running on a box settled
// stopped or archived fails at once — it will not start by itself.
export const SANDBOX_STATES = [
  'pending', 'provisioning', 'starting', 'running', 'stopping', 'stopped', 'resuming', 'restoring', 'migrating',
  'archiving', 'archived', 'unarchiving', 'failed-provision', 'failed-start', 'lost', 'deleted',
] as const;
export const waitTarget = (s: string) => (s === 'paused' ? 'stopped' : s);
export async function waitFor(ctx: Ctx, id: string, wanted: string, timeoutMs: number,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
  opts: { failFastSettled?: boolean } = {}): Promise<any> {
  const state = waitTarget(wanted);
  const deadline = Date.now() + timeoutMs;
  const sp = spinner(`waiting for ${id} → ${state}`);
  let step = WAIT_POLL_START_MS;
  try {
    for (;;) {
      const sb = await ctx.client.get(`/v1/sandboxes/${id}`);
      if (sb.state === state) return sb;
      if (isDoomed(sb.state)) throw new CliError(`sandbox ${id} → ${sb.state}${sb.errorMessage ? `: ${sb.errorMessage}` : ''} (waiting for ${state})`, 'check `pt sandbox get` — the host may be unhealthy');
      if (opts.failFastSettled && state === 'running' && (sb.state === 'stopped' || sb.state === 'archived')) {
        throw new CliError(`sandbox ${id} is ${sb.state}, not starting`, `start it first: \`pt sandbox start ${id}\``);
      }
      if (Date.now() > deadline) throw new CliError(`timed out waiting for ${id} → ${state} (last: ${sb.state})`, 'raise --timeout, or check `pt sandbox get`');
      sp.update(`waiting for ${id} → ${state}  (now ${sb.state})`);
      await sleep(step);
      step = nextWaitPoll(step);
    }
  } finally { sp.stop(); }
}

// `create` waits on the server (the same event-driven wait the SDK uses), not by
// polling: the reply comes the moment the sandbox is running. A wait that runs
// out answers with the sandbox still starting, and waitFor takes over.
export function createWaitQuery(args: { 'no-wait'?: unknown; timeout?: unknown }): Record<string, string | number> | undefined {
  if (noWait(args as any)) return undefined;
  return { wait_for_state: 'running', wait_timeout_ms: Math.min(Number(args.timeout || 120) * 1000, 180_000) };
}

const list = defineCommand({
  meta: { name: 'list', description: 'List sandboxes.' },
  args: {
    ...GLOBAL_ARGS,
    state: { type: 'string', description: 'Filter by state (running, stopped, …)' },
    runtime: { type: 'string', description: 'Filter by runtime (microvm, cell, …)' },
    worker: { type: 'string', description: "Filter by a cell's Worker (folder under the org prefix)" },
    parent: { type: 'string', description: 'Only children of this sandbox' },
    roots: { type: 'boolean', description: 'Only top-level sandboxes (no parent)' },
    limit: { type: 'string', description: 'Max rows (default 50)' },
  },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { paginated: 'true', limit: args.limit || '50' };
    if (args.state) q.state = args.state;
    if (args.runtime) q.runtime = args.runtime;
    if (args.worker) q.worker = args.worker;
    // --roots and --parent are the same server-side filter; 'none' is the
    // sentinel the API takes for "no parent".
    if (args.roots) q.parent_id = 'none';
    else if (args.parent) q.parent_id = args.parent;
    const r = await ctx.client.get('/v1/sandboxes', q);
    renderSandboxes(ctx, r.rows ?? r);
  }),
});

// The tree view. Separate from `list --parent` because this goes through the
// server's /children route, which 404s on a sandbox you don't own instead of
// returning an empty list — so a wrong id reads as "not yours", not "no kids".
// A child is a sandbox created with parent_id. A fork is not a child: it names
// its source in forked_from_id instead.
const children = defineCommand({
  meta: { name: 'children', description: 'List the child sandboxes (created with parent_id) of a sandbox. Forks are not children; they carry forked_from_id.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Parent sandbox id' } },
  run: handler(async (ctx, args) => {
    renderSandboxes(ctx, await ctx.client.get(`/v1/sandboxes/${args.id}/children`));
  }),
});

/** The user-facing view of a sandbox. The API row also carries placement and
 *  storage bookkeeping (host ids, guest IP, vsock CID, object-store buckets and
 *  keys, snapshot capture tokens, lifecycle claims) and the env values, which
 *  may be credentials; none of that is printed. */
export function publicSandbox(s: any): Record<string, unknown> {
  const pick = (...keys: string[]) => { for (const k of keys) if (s?.[k] !== undefined) return s[k]; return null; };
  const out: Record<string, unknown> = {
    id: pick('id'),
    name: pick('name'),
    state: pick('state'),
    template: pick('templateName', 'template_name'),
    template_id: pick('templateId', 'template_id'),
    region: pick('region'),
    runtime: pick('runtime'),
    cpu: pick('cpu'),
    ram_mb: pick('ramMb', 'ram_mb'),
    disk_gb: pick('diskGb', 'disk_gb'),
    exposed_ports: pick('exposedPorts', 'exposed_ports'),
    auto_stop_minutes: pick('autoStopMinutes', 'auto_stop_minutes'),
    auto_archive_days: pick('autoArchiveDays', 'auto_archive_days'),
    auto_delete_days: pick('autoDeleteDays', 'auto_delete_days'),
    auto_resume: pick('autoResume', 'auto_resume'),
    metadata: pick('metadata'),
    parent_id: pick('parentId', 'parent_id'),
    forked_from_id: pick('forkedFromId', 'forked_from_id'),
    error: pick('errorMessage', 'error_message'),
    backup_state: pick('backupState', 'backup_state'),
    last_backup_at: pick('lastBackupAt', 'last_backup_at'),
    created_at: pick('createdAt', 'created_at'),
    started_at: pick('startedAt', 'started_at'),
    stopped_at: pick('stoppedAt', 'stopped_at'),
  };
  const gpus = pick('gpus');
  if (gpus) out.gpus = gpus;
  const gpuType = pick('gpuType', 'gpu_type');
  if (gpuType) out.gpu_type = gpuType;
  // Host pool: only for a sandbox that asked for one, so the common view is unchanged.
  const pool = pick('pool');
  if (pool) { out.pool = pool; out.placed_pool = pick('placedPool', 'placed_pool'); }
  const mounts = pick('volume_mounts', 'volumeMounts');
  if (mounts) out.volume_mounts = mounts;
  if (s?.recoverable) out.recoverable = true;
  // Whether the latest stop saved memory: false = the next start cold-boots and every
  // process is gone. Only once a stop reported it, so a running sandbox's view is unchanged.
  const memorySaved = pick('memory_saved', 'memorySaved');
  if (typeof memorySaved === 'boolean') out.memory_saved = memorySaved;
  return out;
}

/** Sandbox rows as a table, or, for -o json/yaml, the same user-facing view
 *  (and snake_case field names) that `get` prints. */
function renderSandboxes(ctx: Ctx, rows: unknown): void {
  if ((ctx.output !== 'json' && ctx.output !== 'yaml') || !Array.isArray(rows)) return render(rows, ctx.output, COLS);
  render(rows.map(publicSandbox), ctx.output);
}

const get = defineCommand({
  meta: { name: 'get', description: 'Show one sandbox (by id or name).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id or name' } },
  run: handler(async (ctx, args) => {
    const id = await resolveSandboxId(ctx, args.id);
    render(publicSandbox(await ctx.client.get(`/v1/sandboxes/${id}`)), ctx.output);
  }, { resourceIds: false }),
});

const create = defineCommand({
  meta: { name: 'create', description: 'Create a sandbox (waits until running unless --no-wait).' },
  args: {
    ...GLOBAL_ARGS,
    template: { type: 'string', alias: 't', description: 'Template name or id (default: a ready template in your org)' },
    image: { type: 'string', description: 'Start from this image instead of a template (pinned: node:22, ghcr.io/o/app:1.2). The first create builds it, later ones reuse the build' },
    name: { type: 'string', description: 'Human name' },
    cpu: { type: 'string', description: 'vCPUs' },
    ram: { type: 'string', description: 'RAM in MB' },
    disk: { type: 'string', description: 'Disk in GB' },
    gpus: { type: 'string', description: 'Whole GPUs to attach (needs GPU access for your organization)' },
    'gpu-type': { type: 'string', description: 'With --gpus: the GPU model, e.g. h100, l40s, rtx-4090, or a PCI id like 10de:2330; default: any' },
    region: { type: 'string', description: 'Region' },
    runtime: { type: 'string', description: 'Execution backend (see `pt api /v1/runtimes`); default microvm' },
    worker: { type: 'string', description: "A cell's Worker: its folder under the org's storage prefix. Only with --runtime cell" },
    parent: { type: 'string', description: 'Create as a child of this sandbox' },
    pool: { type: 'string', description: "Host pool to place on (e.g. fast); default: the general fleet" },
    'pool-fallback': { type: 'string', description: "With --pool: 'any' (default) falls back to the general fleet when the pool is full, 'none' fails instead" },
    ttl: { type: 'string', description: 'Hard lifetime: deleted (not stopped) after this long. Seconds or 30m, 1h, 1d (max 24h)' },
    'auto-stop': { type: 'string', description: 'Stop after this long with no activity: minutes or 30m, 2h, 1d; 0 never stops' },
    expose: { type: 'string', description: 'Expose these ports once it runs, each behind a private link: 8080 or 8080,3000. Prints the links' },
    env: { type: 'string', description: 'Env vars "K=V,K2=V2"' },
    secret: { type: 'string', description: 'Org secret to attach (name or sec_… id; name=ENV_VAR for a placeholder-mode secret). Repeatable; comma-separated also works' },
    volume: { type: 'string', alias: 'v', description: 'Mount a volume: NAME:/mount[:ro][:subdir=/path]. Repeatable' },
    'no-wait': { type: 'boolean', description: 'Return immediately, do not wait for running' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 120)' },
    'residential-proxy': { type: 'string', description: "Exit through a residential IP: 'on', or a country code (us, de, ...) for the exit country" },
    'residential-bypass': { type: 'string', description: 'With --residential-proxy: comma-separated hosts dialed directly (package registries already are)' },
  },
  run: handler(async (ctx, args) => {
    // Resolve the template. No --template? Pick a real ready one from the org
    // (prefer pt-base if present, else the first) rather than assuming pt-base
    // exists — it's org-scoped and often doesn't. With none at all, name none:
    // the API builds its default image into a template on that first create.
    if (args.image && args.template) throw new CliError('--image and --template both name what to start from', 'pass one of them');
    const template = args.image ? undefined : await defaultTemplate(ctx, args.template as string | undefined, Number(args.gpus ?? 0));
    const body: Record<string, unknown> = {};
    if (template) body.template = template;
    if (args.image) body.image = { base_image: String(args.image) };
    if (args['auto-stop'] !== undefined) body.auto_stop_minutes = parseMinutes(args['auto-stop'], '--auto-stop');
    const ports = args.expose === undefined ? [] : parsePorts(args.expose);
    if (ports.length && noWait(args)) throw new CliError('--expose opens its ports once the sandbox runs, so it waits', 'drop --no-wait, or expose later with `pt sandbox expose`');
    if (ports.length) body.expose = ports.map((port) => ({ port }));
    if (args.name) body.name = args.name;
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.disk) body.disk_gb = Number(args.disk);
    if (args.gpus) body.gpus = Number(args.gpus);
    if (args['gpu-type']) body.gpu_type = args['gpu-type'];
    if (args.region || ctx.region) body.region = args.region || ctx.region;
    if (args.runtime) body.runtime = args.runtime;
    if (args.worker) body.worker = args.worker;
    if (args.parent) body.parent_id = args.parent;
    if (args.pool) body.pool = args.pool;
    if (args['pool-fallback']) body.pool_fallback = args['pool-fallback'];
    if (args.ttl !== undefined) body.ttl_seconds = parseTtl(args.ttl);
    if (args.env) {
      const env: Record<string, string> = {};
      for (const kv of String(args.env).split(',')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); }
      body.envVars = env;
    }
    // Attach org secrets before the box boots. The egress each one needs (its
    // allowed hostnames, and the header the value lands in) is DERIVED by the
    // control plane and applied to the interface before first boot — so the
    // sandbox is never up with the destination reachable and the credential
    // absent. A name that does not resolve fails the create rather than
    // producing a box that cannot spend what it was created with.
    //
    // Nothing lands in the guest: no env var, no file, no placeholder. See what
    // is attached with `pt sandbox secrets <id>`.
    const secrets = secretRefs(args.secret);
    if (secrets.length) body.secrets = secrets;
    const volumes = volumeFlagsToMap(repeated(args.volume));
    if (volumes) body.volumes = volumes;
    const residential = residentialFlag(args);
    if (residential !== undefined) body.network = { residential_proxy: residential };
    const sp = spinner(args.image ? 'creating sandbox (a new image builds first, 1 to 3 minutes)' : 'creating sandbox');
    let sb: any;
    try {
      sb = await createRetryingBuild(ctx, body, createWaitQuery(args));
    } catch (e: any) {
      sp.stop();
      // If the template the caller named was the problem, show what exists in
      // this org. With no template named the server chose, so its error stands.
      if (template && /template/i.test(String(e?.message ?? e))) {
        const names = (await readyTemplates(ctx).catch(() => [])).map((t) => t.name);
        throw new CliError(`template "${template ?? 'default'}" not usable: ${e?.message ?? e}`,
          names.length ? `available in this org: ${names.join(', ')}` : 'no ready templates — build one with `pt template build`');
      }
      throw e;
    }
    sp.stop();
    if (!noWait(args) && sb.state !== 'running') {
      sb = await waitFor(ctx, sb.id, 'running', Number(args.timeout || 120) * 1000);
    }
    // Ports the create could not open (it answered before running) are opened now.
    const links: any[] = Array.isArray(sb.exposed) && sb.exposed.length === ports.length ? sb.exposed
      : await Promise.all(ports.map((port) => ctx.client.post(`/v1/sandboxes/${sb.id}/expose`, { port })));
    note(ctx, paint.green('✓') + ` ${sb.id} ${stateColor(sb.state)}`);
    if (ctx.output === 'table' && ctx.quiet) return void process.stdout.write(sb.id + '\n');
    // The create answer leaves out size and template (only GET carries them),
    // so the table printed `-` for cpu, ram_mb and template.
    if (sb.cpu === undefined && sb.ramMb === undefined && sb.ram_mb === undefined) {
      sb = await ctx.client.get(`/v1/sandboxes/${sb.id}`).catch(() => sb);
    }
    render(publicSandbox(sb), ctx.output);
    for (const l of links) note(ctx, `port ${l.port}: ${l.url}`);
  }),
});

/** `--auto-stop`: minutes, or a number with an m/h/d unit; 0 = never. */
export function parseMinutes(raw: unknown, flag: string): number {
  const m = /^\s*(\d+)\s*([mhd]?)\s*$/i.exec(String(raw ?? ''));
  if (!m) throw new CliError(`${flag} must be minutes or a duration like 30m, 2h, 1d`);
  const minutes = Number(m[1]) * ({ '': 1, m: 1, h: 60, d: 1440 } as Record<string, number>)[m[2].toLowerCase()];
  if (minutes > 43_200) throw new CliError(`${flag} is at most 30d (43200 minutes)`);
  return minutes;
}

/** `--expose 8080,3000`: ports 1-65535, each once. */
export function parsePorts(raw: unknown): number[] {
  const ports = String(raw ?? '').split(',').map((p) => p.trim()).filter(Boolean).map(Number);
  if (!ports.length || ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) throw new CliError('--expose takes ports from 1 to 65535: 8080 or 8080,3000');
  if (ports.length > 8) throw new CliError('--expose takes at most 8 ports');
  return [...new Set(ports)];
}

/** POST /v1/sandboxes, waiting out an image build: the API answers a retryable 503 image_build_pending while a new
 *  image builds, and a retry joins that build. One Idempotency-Key for every try, so a lost answer never makes two. */
export async function createRetryingBuild(ctx: Ctx, body: Record<string, unknown>, query?: Record<string, unknown>,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<any> {
  if (!body.image) return ctx.client.post('/v1/sandboxes', body, query);
  const headers = { 'idempotency-key': `cli-${randomUUID()}` };
  const until = Date.now() + 15 * 60_000;
  // A build in progress is waited out; a lost answer (502, 504, no connection) is tried again a few times only:
  // the same refusal every time is not a build.
  let lost = 0;
  for (;;) {
    try { return await ctx.client.request('POST', '/v1/sandboxes', { body, query, headers }); }
    catch (e) {
      const building = e instanceof ApiError && e.code === 'image_build_pending';
      const later = building || (e instanceof ApiError && (e.status === 502 || e.status === 504 || e.status === 0) && ++lost <= 4);
      if (!later || Date.now() > until) throw e;
      await pause(Math.max(1, Number(((e as ApiError).body as any)?.retry_after) || 5) * 1000);
    }
  }
}

const shellQuote = (w: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** The --profile and --api-url of this line, for a command it suggests: without them that command would ask another account.
 *  One that cannot be printed as typed, or that holds a key or a password, is only named. */
function sameAccount(args: { profile?: string; 'api-url'?: string }): string {
  return (['profile', 'api-url'] as const).filter((f) => args[f]).map((f) => {
    const v = String(args[f]);
    return ` --${f} ${/pt_[a-z]+_/.test(v) || shownLink(v) !== v ? '<the same>' : shellQuote(v)}`;
  }).join('');
}

/** One quoted operand is a shell command line, run as written. Several are a
 *  program and its arguments: each is quoted, so `exec ID echo hi there` and
 *  `exec ID -- sh -c "echo a b"` run exactly those words, not just the first. */
export function execCommand(args: { _?: unknown[]; command?: unknown }): string {
  const words = (Array.isArray(args._) ? args._ : []).slice(1).map(String);
  if (words.length <= 1) return String(args.command);
  return words.map(shellQuote).join(' ');
}

/** The longest command deadline the API accepts on /exec (it clamps anything
 *  past its request budget and says so). Longer work belongs on a background
 *  process, which has no HTTP request held open. */
export const EXEC_MAX_TIMEOUT_MS = 300_000;
/** Exit status for a command killed at its deadline, as coreutils `timeout`. */
export const EXEC_TIMEOUT_EXIT = 124;

/** `--timeout` seconds → the `timeout_ms` the API takes (undefined = API default). */
export function execTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const secs = Number(raw);
  if (!Number.isFinite(secs) || secs <= 0) throw new CliError('--timeout must be a positive number of seconds');
  return Math.min(Math.max(Math.round(secs * 1000), 100), EXEC_MAX_TIMEOUT_MS);
}

export interface ExecOutcome {
  stdout: string; stderr: string; exit_code: number; timed_out: boolean;
  error?: string; timeout_ms?: number; timeout_ms_clamped?: boolean;
}

/** Normalise an /exec response (`{ result: {...}, error?, timeout_ms? }`) into
 *  one flat outcome with an exit status a shell can use: the command's own
 *  status when it has one, 124 when it hit its deadline, 1 for any other
 *  failure — never a negative number that the OS turns into 255. */
export function execOutcome(raw: any): ExecOutcome {
  const r = raw?.result ?? raw ?? {};
  const error = (r.error ?? raw?.error) || undefined;
  const timedOut = r.timed_out === true || raw?.timed_out === true || error === 'timeout' || raw?.code === 'exec_timeout';
  const code = r.exit_code;
  const exit_code = timedOut ? EXEC_TIMEOUT_EXIT
    : (typeof code === 'number' && code >= 0 && code <= 255) ? code
    : (r.ok === false || error) ? 1 : 0;
  const out: ExecOutcome = { stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''), exit_code, timed_out: timedOut };
  if (error) out.error = String(error);
  if (typeof raw?.timeout_ms === 'number') out.timeout_ms = raw.timeout_ms;
  if (raw?.timeout_ms_clamped) out.timeout_ms_clamped = true;
  return out;
}

const exec = defineCommand({
  meta: {
    name: 'exec',
    description: "Run a command inside a sandbox: `pt sandbox exec ID 'cmd | pipe'` or `pt sandbox exec ID -- cmd arg…`. "
      + 'Waits for the command (default deadline 30s, --timeout to raise it; the API caps one call at about 85s). '
      + 'For longer jobs start a background process with the SDK (`sandbox.process.start`) or POST /v1/sandboxes/:id/processes.',
  },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id or name' },
    command: { type: 'positional', required: true, description: 'A shell command (one quoted string), or a program and its arguments (put -- first when they have flags)' },
    timeout: { type: 'string', description: 'Command deadline in seconds (default 30; exits 124 when reached)' },
  },
  run: handler(async (ctx, args) => {
    const id = await resolveSandboxId(ctx, args.id);
    const timeoutMs = execTimeoutMs(args.timeout);
    const body: Record<string, unknown> = { cmd: ['sh', '-c', execCommand(args)] };
    if (timeoutMs !== undefined) body.timeout_ms = timeoutMs;
    let raw: any;
    try {
      raw = await ctx.client.post(`/v1/sandboxes/${id}/exec`, body);
    } catch (e) {
      // The request-level deadline (504 exec_timeout) is the same event as a
      // command timeout as far as the caller is concerned.
      if (e instanceof ApiError && e.code === 'exec_timeout') raw = { ...((e.body as object | undefined) ?? {}), code: 'exec_timeout', error: e.message };
      else throw e;
    }
    const r = execOutcome(raw);
    if (ctx.output !== 'table') {
      render(r, ctx.output);
      process.exit(r.exit_code);
    }
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.timed_out) {
      const ms = r.timeout_ms ?? timeoutMs ?? 30_000;
      process.stderr.write(paint.red('✗ ') + `command timed out after ${Math.round(ms / 1000)}s` + (r.timeout_ms_clamped ? ' (the most one exec call allows)' : '') + '\n');
      process.stderr.write('  ' + paint.dim('→ raise --timeout, or run long jobs as a background process (SDK `sandbox.process.start`)') + '\n');
    } else if (r.error && r.exit_code === 1 && !r.stderr) {
      process.stderr.write(paint.red('✗ ') + termLines(r.error) + '\n');
    }
    process.exit(r.exit_code);
  }, { resourceIds: false }),
});

// One-call interpreter. Code comes from a positional arg, --file, or stdin.
// Response is flat: { stdout, stderr, exit_code, duration_ms, lang }.
const runCode = defineCommand({
  meta: { name: 'run-code', description: 'Run a code snippet in one call (python/node/bash/sh).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id' },
    code: { type: 'positional', required: false, description: 'Code to run (or use --file / stdin)' },
    lang: { type: 'string', description: 'python (default), node, bash, or sh' },
    file: { type: 'string', description: 'Read code from a local file' },
  },
  run: handler(async (ctx, args) => {
    let code = args.code as string | undefined;
    if (args.file) code = readFileSync(String(args.file), 'utf8');
    else if (code === undefined || code === '-') code = readFileSync(0, 'utf8');   // fd 0 = stdin
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/run-code`, { code, lang: (args.lang as string) || 'python' });
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(typeof r.exit_code === 'number' ? r.exit_code : 0);
  }),
});

const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a sandbox (--clear removes the name).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id' },
    name: { type: 'positional', required: false, description: 'New name' },
    clear: { type: 'boolean', description: 'Clear the name instead of setting it' },
  },
  run: handler(async (ctx, args) => {
    if (!args.clear && !args.name) throw new CliError('nothing to rename to', 'pass a name, or --clear to remove it');
    const r = await ctx.client.patch(`/v1/sandboxes/${args.id}`, { name: args.clear ? null : String(args.name) });
    note(ctx, paint.green('✓') + ` renamed ${args.id}${args.clear ? ' (cleared)' : ` → ${args.name}`}`);
    render(r, ctx.output);
  }),
});

const ttl = defineCommand({
  meta: { name: 'ttl', description: 'Set a hard lifetime counted from now: the sandbox (or runner) is deleted after it. Extends or shortens.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id' },
    lifetime: { type: 'positional', required: true, description: 'Seconds or 30m, 1h, 1d (max 24h)' },
  },
  run: handler(async (ctx, args) => {
    const ttlSeconds = parseTtl(args.lifetime, 'lifetime');
    const r = await viaSdk(() => sdk(ctx).sandboxes.update(String(args.id), { ttl_seconds: ttlSeconds }));
    if (ctx.output !== 'table') return render(r, ctx.output);
    note(ctx, paint.green('✓') + ` ${termSafe(String(args.id))} is deleted at ${termSafe(String(r.expires_at ?? `${ttlSeconds}s from now`))}`);
  }),
});

const waitCmd = defineCommand({
  meta: { name: 'wait', description: 'Block until a sandbox reaches a state.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, state: { type: 'string', description: 'Target state (default running)' }, timeout: { type: 'string', description: 'Seconds (default 120)' } },
  run: handler(async (ctx, args) => {
    const wanted = (args.state as string) || 'running';
    if (!(SANDBOX_STATES as readonly string[]).includes(waitTarget(wanted))) {
      throw new CliError(`unknown state: ${wanted}`, `one of: ${SANDBOX_STATES.join(', ')} (or paused)`);
    }
    const sb = await waitFor(ctx, String(args.id), wanted, Number(args.timeout || 120) * 1000, undefined, { failFastSettled: true });
    note(ctx, paint.green('✓') + ` ${sb.id} is ${sb.state}`);
  }),
});

const expose = defineCommand({
  meta: { name: 'expose', description: 'Expose a port and print its public URL (or, with --tcp, its host:port).' },
  args: {
    ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: true },
    tcp: { type: 'boolean', description: 'Raw TCP (game server, database, SSH): always public, printed as host:port' },
    'proxy-protocol': { type: 'boolean', description: 'With --tcp: send the guest a PROXY v1 line with the client address' },
    direct: { type: 'boolean', description: 'With --tcp: also open the port on the sandbox\'s host (one hop, no control plane in the path); prints that address' },
    ttl: { type: 'string', description: 'How long a private link works: 90s, 30m, 12h, 30d, 1y (default 1d, at most 1y)' },
  },
  run: handler(async (ctx, args) => {
    const ttl = args.ttl === undefined ? undefined : parseLinkTtl(args.ttl);
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/expose`, { port: Number(args.port), ...(args.tcp ? { protocol: 'tcp' } : {}), ...(args['proxy-protocol'] ? { proxy_protocol: true } : {}), ...(args.direct ? { direct: true } : {}), ...(ttl ? { ttl_seconds: ttl } : {}) });
    if (ctx.output !== 'table') return render(r, ctx.output);
    process.stdout.write((r.protocol === 'tcp' ? `${r.host}:${r.public_port}` : r.url || '') + '\n');
    if (r.direct_host) process.stdout.write(`${r.direct_host}:${r.public_port}  (direct, follows the host)\n`);
  }),
});

/** `pt sandbox expose --ttl`: seconds, or a number with s/m/h/d/y; the API takes up to a year. */
export function parseLinkTtl(raw: unknown): number {
  const m = /^\s*(\d+)\s*([smhdy]?)\s*$/i.exec(String(raw ?? ''));
  if (!m) throw new CliError('--ttl must be seconds or a duration like 30m, 12h, 30d, 1y');
  const secs = Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86_400, y: 31_536_000 } as Record<string, number>)[m[2].toLowerCase()];
  if (secs < 1 || secs > 31_536_000) throw new CliError('--ttl is between 1s and 1y');
  return secs;
}

// Find a public URL on a sandbox row, whatever the API happens to name the field.
function previewUrlOf(sb: any, port?: number): string | undefined {
  const ports: any[] = sb?.ports || sb?.exposedPorts || sb?.exposed_ports || [];
  if (port) { const m = ports.find((p) => Number(p.port ?? p.targetPort) === port); if (m?.url) return m.url; }
  if (ports[0]?.url) return ports[0].url;
  return sb?.previewUrl || sb?.preview_url || sb?.url || undefined;
}

const open = defineCommand({
  meta: { name: 'open', description: 'Open a sandbox port URL in the browser (exposes it if a port is given).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: false, description: 'Port to expose + open' } },
  run: handler(async (ctx, args) => {
    let url: string | undefined;
    if (args.port) {
      const r = await ctx.client.post(`/v1/sandboxes/${args.id}/expose`, { port: Number(args.port) });
      url = r.url;
    } else {
      url = previewUrlOf(await ctx.client.get(`/v1/sandboxes/${args.id}`));
    }
    if (!url) throw new CliError('no exposed URL on this sandbox', 'pass a port: `pt sandbox open <id> <port>`');
    note(ctx, paint.dim('opening ') + shownLink(url));
    openUrl(url, { quiet: ctx.quiet, hint: `\`pt sandbox expose ${shellQuote(String(args.id))} ${args.port ?? '<port>'}${sameAccount(args)}\` prints one that works` });
  }),
});

const unexpose = defineCommand({
  meta: { name: 'unexpose', description: 'Remove a port exposure (kills every token minted for it).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const port = portSegment(args.port);
    await ctx.client.del(`/v1/sandboxes/${args.id}/expose/${port}`);
    note(ctx, paint.green('✓') + ` unexposed port ${args.port} on ${args.id}`);
  }),
});

// Revoke one leaked preview token without tearing down the exposure.
const revoke = defineCommand({
  meta: { name: 'revoke', description: 'Revoke one preview token (the exposure stays up).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    token: { type: 'positional', required: true, description: 'The t= value to revoke' },
    reason: { type: 'string', description: 'Audit reason' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { token: String(args.token) };
    if (args.reason) body.reason = args.reason;
    await ctx.client.post(`/v1/sandboxes/${args.id}/expose/revoke`, body);
    note(ctx, paint.green('✓') + ' token revoked');
  }),
});

// ── files ────────────────────────────────────────────────────────────────
const REMOTE = /^([^:/]+):(.+)$/;   // <sandbox-id>:/path  (local paths never lead with "id:")
const readInput = (from?: string): Uint8Array =>
  new Uint8Array(from ? readFileSync(from) : readFileSync(0));   // fd 0 = stdin

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy a file to/from a sandbox: `pt sandbox cp ./f id:/path` or `id:/path ./f`.' },
  args: { ...GLOBAL_ARGS, src: { type: 'positional', required: true }, dst: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const src = String(args.src), dst = String(args.dst);
    const s = REMOTE.exec(src), d = REMOTE.exec(dst);
    if (s && d) throw new CliError('both paths are remote', 'one side must be local');
    if (!s && !d) throw new CliError('neither path is remote', 'use id:/path for the sandbox side');
    if (d) { // upload local → sandbox
      const [, rawId, target] = d;
      const id = resourceIdSegment(rawId, 'sandbox id');
      const bytes = new Uint8Array(readFileSync(src));
      // Like cp(1): a target that names a directory (a trailing slash, or an
      // existing directory the API refuses to overwrite) receives the file
      // under its own name.
      const into = (dir: string) => posix.join(dir, basename(src));
      let path = target.endsWith('/') ? into(target) : target;
      try {
        await ctx.client.put(`/v1/sandboxes/${id}/files`, bytes, { path });
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'not_a_file') || path !== target) throw e;
        path = into(target);
        await ctx.client.put(`/v1/sandboxes/${id}/files`, bytes, { path });
      }
      note(ctx, paint.green('✓') + ` ${src} → ${id}:${path} (${bytes.byteLength} B)`);
    } else { // download sandbox → local
      const [, rawId, path] = s!;
      const id = resourceIdSegment(rawId, 'sandbox id');
      const buf = await ctx.client.getBuffer(`/v1/sandboxes/${id}/files`, { path });
      let out = dst;
      if (/[\\/]$/.test(dst)) out = join(dst, posix.basename(path));
      else try { if (statSync(dst).isDirectory()) out = join(dst, posix.basename(path)); } catch {}
      writeFileSync(out, buf);
      note(ctx, paint.green('✓') + ` ${id}:${path} → ${out} (${buf.byteLength} B)`);
    }
  }),
});

const fsLs = defineCommand({
  meta: { name: 'ls', description: 'List a directory in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: false, description: 'default /' } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/sandboxes/${args.id}/files/list`, { path: args.path || '/' });
    const rows = r.entries || r.files || r;
    render(rows, ctx.output, [
      { key: 'name', get: (e) => (e.type === 'dir' || e.isDir ? paint.cyan((e.name || '') + '/') : e.name) },
      { key: 'size', get: (e) => e.size ?? '-' },
      { key: 'mode', get: (e) => (e.mode != null ? e.mode.toString(8) : '-') },
    ]);
  }),
});
const fsRead = defineCommand({
  meta: { name: 'read', description: 'Print a file from a sandbox to stdout.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const buf = await ctx.client.getBuffer(`/v1/sandboxes/${args.id}/files`, { path: args.path });
    process.stdout.write(buf);
  }),
});
/** The bytes `fs write` uploads: the CONTENT argument when given, else --from,
 *  else stdin. A content argument and --from together are ambiguous and refused
 *  rather than silently picking one. `-` as the content means stdin. */
export function fsWriteBody(args: { content?: unknown; from?: unknown }, stdin: () => Uint8Array = () => readInput()): Uint8Array {
  const content = args.content === undefined ? undefined : String(args.content);
  if (content !== undefined && content !== '-' && args.from) throw new CliError('pass the content or --from, not both');
  if (content !== undefined && content !== '-') return new TextEncoder().encode(content);
  if (args.from) return readInput(String(args.from));
  return stdin();
}

const fsWrite = defineCommand({
  meta: { name: 'write', description: "Write a file in a sandbox: `pt sandbox fs write ID PATH 'text'`, or from stdin / --from FILE." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    path: { type: 'positional', required: true },
    content: { type: 'positional', required: false, description: 'Text to write (default: stdin; - reads stdin)' },
    from: { type: 'string', description: 'Local file to upload (default: stdin)' },
  },
  run: handler(async (ctx, args) => {
    if (args.content === undefined && !args.from && process.stdin.isTTY) {
      throw new CliError('nothing to write', "pass the text (`pt sandbox fs write ID PATH 'text'`), --from FILE, or pipe it on stdin");
    }
    const body = fsWriteBody(args);
    await ctx.client.put(`/v1/sandboxes/${args.id}/files`, body, { path: args.path });
    note(ctx, paint.green('✓') + ` wrote ${body.byteLength} bytes to ${args.path}`);
  }),
});
const fsRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a path in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, recursive: { type: 'boolean', alias: 'r', description: 'Recurse into directories' } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}/files`, { path: args.path, recurse: args.recursive ? 'true' : undefined });
    note(ctx, paint.green('✓') + ` removed ${args.path}`);
  }),
});
const fsMkdir = defineCommand({
  meta: { name: 'mkdir', description: 'Create a directory in a sandbox, with any missing parents.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    await ctx.client.post(`/v1/sandboxes/${args.id}/files/mkdir`, {}, { path: args.path });
    note(ctx, paint.green('✓') + ` mkdir ${args.path}`);
  }),
});
const fsStat = defineCommand({
  meta: { name: 'stat', description: 'Stat a path in a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}/files/stat`, { path: args.path }), ctx.output)),
});
const fsFind = defineCommand({
  meta: { name: 'find', description: 'Find files by name glob in a sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    pattern: { type: 'positional', required: true, description: "Filename glob, e.g. '*.py'" },
    path: { type: 'string', description: 'Root path (default /workspace)' },
    max: { type: 'string', description: 'Result cap (default 500, max 5000)' },
  },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { path: args.path || '/workspace', pattern: args.pattern };
    if (args.max) q.max = args.max;
    render(await ctx.client.get(`/v1/sandboxes/${args.id}/files/find`, q), ctx.output);
  }),
});
const fsGrep = defineCommand({
  meta: { name: 'grep', description: 'Search file contents in a sandbox (one file:line:content per match).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    pattern: { type: 'positional', required: true, description: 'Text/regex to search for' },
    path: { type: 'string', description: 'Root path (default /workspace)' },
    max: { type: 'string', description: 'Result cap (default 500, max 5000)' },
  },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { path: args.path || '/workspace', pattern: args.pattern };
    if (args.max) q.max = args.max;
    render(await ctx.client.get(`/v1/sandboxes/${args.id}/files/grep`, q), ctx.output);
  }),
});
const fsReplace = defineCommand({
  meta: { name: 'replace', description: 'Regex find/replace across files in a sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    find: { type: 'positional', required: true, description: 'Regex to match (escape metachars)' },
    replace: { type: 'positional', required: true, description: 'Replacement text' },
    path: { type: 'string', description: 'Root path (default /workspace)' },
    glob: { type: 'string', description: "Limit to files matching a glob, e.g. '*.py'" },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { path: args.path || '/workspace', find: String(args.find), replace: String(args.replace) };
    if (args.glob) body.glob = args.glob;
    render(await ctx.client.post(`/v1/sandboxes/${args.id}/files/replace`, body), ctx.output);
  }),
});

// Stream file-change events over Server-Sent Events. Consumes the raw fetch
// body (the client streams), parsing `event:`/`data:` frames. `ready` fires
// once at the baseline; `change` frames carry { ts, type, path }.
const fsWatch = defineCommand({
  meta: { name: 'watch', description: 'Stream file-change events under a path (SSE, ends after --max-seconds).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    path: { type: 'positional', required: false, description: 'Path to watch (default /workspace)' },
    interval: { type: 'string', description: 'Poll interval ms 500–10000 (default 1000)' },
    'max-seconds': { type: 'string', description: 'Stream lifetime 5–3600 (default 300)' },
  },
  run: handler(async (ctx, args) => {
    const q = new URLSearchParams({ path: String(args.path || '/workspace'), max_seconds: String(args['max-seconds'] || 300) });
    if (args.interval) q.set('interval_ms', String(args.interval));
    const res = await fetch(`${ctx.apiUrl}/v1/sandboxes/${args.id}/files/watch?${q}`, {
      headers: { authorization: `Bearer ${ctx.token}`, accept: 'text/event-stream' },
    });
    if (!res.ok || !res.body) throw new CliError(`watch failed: HTTP ${res.status} ${res.statusText}`, 'the sandbox must be running');
    const safeParse = (s: string): any => { try { return JSON.parse(s); } catch { return s; } };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        let event = 'message', data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (ctx.output !== 'table') { process.stdout.write(JSON.stringify({ event, data: safeParse(data) }) + '\n'); continue; }
        if (event === 'ready') { note(ctx, paint.dim(`watching ${args.path || '/workspace'} …`)); continue; }
        if (event === 'change') { const d = safeParse(data); process.stdout.write(`${d?.type || 'change'}\t${d?.path || ''}\n`); }
      }
    }
  }),
});

const fsCmd = defineCommand({
  meta: { name: 'fs', description: 'Browse + edit a sandbox filesystem (ls/read/write/rm/mkdir/stat/find/grep/replace/watch).' },
  subCommands: { ls: fsLs, read: fsRead, write: fsWrite, rm: fsRm, mkdir: fsMkdir, stat: fsStat, find: fsFind, grep: fsGrep, replace: fsReplace, watch: fsWatch },
});

// ── snapshot / fork / clone ────────────────────────────────────────────────
const snapshot = defineCommand({
  meta: { name: 'snapshot', description: 'Snapshot a running sandbox\'s disk (memory and processes are not captured).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const sp = spinner('snapshotting');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/snapshot`, {}).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` snapshot ${r.snapshot_id || r.id || ''}`);
    render(r, ctx.output);
  }),
});
/** The user-facing view of a snapshot row. The API row also carries storage
 *  internals (object keys, manifest signatures, attachment manifests) that mean
 *  nothing to a user and must not be printed; only these fields are shown. */
export function publicSnapshot(r: any): Record<string, unknown> {
  return {
    id: r?.id,
    sandbox_id: r?.sandboxId ?? r?.sandbox_id,
    name: r?.name ?? null,
    size_bytes: r?.sizeBytes ?? r?.size_bytes ?? null,
    created_at: r?.createdAt ?? r?.created_at ?? null,
  };
}
const SNAPSHOT_COLS: Column[] = [
  { key: 'id' },
  { key: 'size', get: (r) => (typeof r.size_bytes === 'number' ? `${(r.size_bytes / 1048576).toFixed(1)} MiB` : '-') },
  { key: 'created', get: (r) => r.created_at ?? '-' },
];
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'List a sandbox\'s snapshots.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const rows = await ctx.client.get(`/v1/sandboxes/${args.id}/snapshots`);
    render((Array.isArray(rows) ? rows : (rows?.rows ?? [])).map(publicSnapshot), ctx.output, SNAPSHOT_COLS);
  }),
});
const snapshotRm = defineCommand({
  meta: { name: 'snapshot-rm', description: 'Delete one snapshot of a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true, description: 'Snapshot id' } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}/snapshots/${args.snapshot}`);
    note(ctx, paint.green('✓') + ` deleted snapshot ${args.snapshot}`);
  }),
});
const restore = defineCommand({
  meta: { name: 'restore', description: 'Roll a sandbox back to a snapshot (latest unless --snapshot); waits for running.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    snapshot: { type: 'string', description: 'Snapshot id (default: latest)' },
    'no-wait': { type: 'boolean', description: 'Return immediately, do not wait for running' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 120)' },
  },
  run: handler(async (ctx, args) => {
    const sp = spinner('restoring');
    let r = await ctx.client.post(`/v1/sandboxes/${args.id}/restore`, args.snapshot ? { snapshot_id: args.snapshot } : {}).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` restore started for ${args.id}`);
    if (!noWait(args)) r = await waitFor(ctx, String(args.id), 'running', Number(args.timeout || 120) * 1000);
    render(r, ctx.output);
  }),
});
const backup = defineCommand({
  meta: { name: 'backup', description: "Back up a running sandbox's filesystem off-host (runs in the background)." },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/backup`, {});
    note(ctx, paint.green('✓') + ` backup started for ${args.id}`);
    render(r, ctx.output);
  }),
});
const restoreFromBackup = defineCommand({
  meta: { name: 'restore-from-backup', description: 'Cold-boot a sandbox from its latest off-host backup.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/restore-from-backup`, {});
    note(ctx, paint.green('✓') + ` restore-from-backup started for ${args.id}`);
    render(r, ctx.output);
  }),
});
const fork = defineCommand({
  meta: { name: 'fork', description: 'Fork a running sandbox into a new one (snapshot + restore).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'string', description: 'Name for the fork' } },
  run: handler(async (ctx, args) => {
    const sp = spinner('forking');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/fork`, {}).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` forked → ${r.id || ''} ${r.state ? stateColor(r.state) : ''}`);
    // The fork endpoint takes no body, so the name is set on the new sandbox
    // afterwards. A failure here leaves the fork in place, unnamed.
    if (args.name && r.id) {
      try {
        const named = await ctx.client.patch(`/v1/sandboxes/${resourceIdSegment(String(r.id), 'sandbox id')}`, { name: String(args.name) });
        r.name = named?.name ?? String(args.name);
      } catch (e: any) {
        throw new CliError(`forked ${r.id} but could not name it: ${e?.message ?? e}`, `pt sandbox rename ${r.id} <name>`);
      }
    }
    render(r, ctx.output);
  }),
});
const clone = defineCommand({
  meta: { name: 'clone', description: 'Clone a sandbox from its latest (or a given) snapshot.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'string', description: 'Snapshot id (default: latest)' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.snapshot) body.snapshot_id = args.snapshot;
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/clone`, body);
    note(ctx, paint.green('✓') + ` cloned → ${r.id || ''}`);
    render(r, ctx.output);
  }),
});

// ── resize / lifecycle / metrics ──────────────────────────────────────────
const resize = defineCommand({
  meta: { name: 'resize', description: 'Resize a stopped sandbox (cpu / ram / disk), or grow a running sandbox\'s disk in place.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MB' }, disk: { type: 'string', description: 'Disk in GB' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, number> = {};
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.disk) body.disk_gb = Number(args.disk);
    if (!Object.keys(body).length) throw new CliError('nothing to resize', 'pass --cpu, --ram, and/or --disk');
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/resize`, body);
    note(ctx, paint.green('✓') + ` resized ${args.id}`);
    render(r, ctx.output);
  }),
});
const metrics = defineCommand({
  meta: { name: 'metrics', description: 'Show live CPU / memory / disk for a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}/metrics`), ctx.output)),
});

const events = defineCommand({
  meta: { name: 'events', description: 'Show what happened to a sandbox (failed starts, retries, disk pressure), newest first.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    limit: { type: 'string', description: 'Events per page (default 50, max 200)' },
    before: { type: 'string', description: 'Only events older than this event id (the previous next_cursor)' },
  },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = {};
    if (args.limit) q.limit = args.limit;
    if (args.before) q.before = args.before;
    render(await ctx.client.get(`/v1/sandboxes/${args.id}/events`, q), ctx.output);
  }),
});

/** How a managed process stands. `exit_code` is 0 while it runs, so `running` is read first; only a kill has `signal`. */
function processStatus(p: { running?: boolean; timed_out?: boolean; signal?: number; exit_code?: number; stdout_offset?: number; stderr_offset?: number }): string {
  if (p.running) return 'running';
  if (p.timed_out) return 'timed out';
  return p.signal ? `killed (signal ${p.signal})` : `exited ${p.exit_code ?? '?'}`;
}

const ps = defineCommand({
  meta: { name: 'ps', description: 'List the background processes of a running sandbox (started with the SDK or POST /v1/sandboxes/:id/processes), and those that exited lately (normally kept 10 minutes).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id or name' } },
  run: handler(async (ctx, args) => {
    const id = await resolveSandboxId(ctx, args.id);
    const { procs } = await ctx.client.get(`/v1/sandboxes/${id}/processes`);
    render(procs, ctx.output, [
      { key: 'handle' },
      { key: 'pid' },
      { key: 'status', get: processStatus, color: (p) => (p.running ? paint.green : undefined) },
      { key: 'age', get: (p) => AGE(p.started_at * 1000) },
      // Last, and cut: one long command would wrap every row. -o json has all of it.
      { key: 'command', get: (p) => { const cmd = p.cmd.join(' '); return cmd.length > 80 ? cmd.slice(0, 79) + '…' : cmd; } },
    ]);
  }, { resourceIds: false }),
});

/** The last `n` lines of some output, byte for byte: latin1 maps every byte to one character and back. */
export function lastLines(bytes: Uint8Array, n: number | undefined): Buffer {
  if (n === undefined) return Buffer.from(bytes);
  return Buffer.from(Buffer.from(bytes).toString('latin1').split(/(?<=\n)/).slice(-n).join(''), 'latin1');
}

/** The most lines the API reads from the end of a log file. */
const LOG_FILE_MAX = 2000;

const logs = defineCommand({
  meta: { name: 'logs', description: 'Show what the command a running sandbox starts at boot (its template\'s entrypoint) printed, or a background process (--process, handles from `pt sandbox ps`).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id or name' },
    process: { type: 'string', description: 'Handle (p_…) of a background process: show its output' },
    source: { type: 'string', description: 'Which log file, when the sandbox has several (default: the first; a wrong name lists them)' },
    tail: { type: 'string', description: 'Only the last N lines, of each stream with --process. Default: 200 of a log file (max 2000), all that is kept of a process' },
    follow: { type: 'boolean', alias: 'f', description: 'With --process: keep printing until the process exits. Ctrl-C stops the reading, not the process. When the reader of a pipe leaves, it ends at the next output. The sandbox counts as in use meanwhile' },
  },
  run: handler(async (ctx, args) => {
    const tail = args.tail === undefined ? undefined : /^\d+$/.test(args.tail) ? Number(args.tail) : 0;
    if (tail !== undefined && (!Number.isSafeInteger(tail) || tail < 1)) throw new CliError('--tail must be a whole number of lines, 1 or more');
    if (tail !== undefined && tail > LOG_FILE_MAX && args.process === undefined) throw new CliError(`--tail is at most ${LOG_FILE_MAX} lines of a log file`);
    if (args.process !== undefined && args.source !== undefined) throw new CliError('--source is for a log file and --process for a process: pass one of them');
    if (args.follow && args.process === undefined) throw new CliError('--follow needs --process: a log file cannot be followed', 'handles: `pt sandbox ps ID`');
    if (args.follow && ctx.output === 'yaml') throw new CliError('--follow prints text, or one JSON object per line with -o json');
    const handle = args.process === undefined ? undefined : resourceIdSegment(args.process, 'process handle');
    const id = await resolveSandboxId(ctx, args.id);
    if (handle !== undefined) return args.follow ? followProcess(ctx, id, handle, tail) : processLogs(ctx, id, handle, tail);

    const r = await ctx.client.get(`/v1/sandboxes/${id}/logs`, { source: args.source, tail });
    if (ctx.output !== 'table') render(r, ctx.output);
    // `app` is the entrypoint's output, the one log file of an ordinary sandbox. Not every template has one, and many print nothing.
    const instead = `for a background process: \`pt sandbox ps ${id}\`, then \`pt sandbox logs ${id} --process HANDLE\``;
    if (!r.exists) {
      throw new CliError(`the ${termSafe(r.source)} log file is missing in this sandbox (${termSafe(r.path)})`,
        r.source === 'app' ? instead : `log files of this sandbox: ${termSafe(r.sources.join(', '))}`);
    }
    if (ctx.output !== 'table') return;
    if (r.lines.length) process.stdout.write(r.lines.join('\n') + '\n');
    else note(ctx, paint.dim(`the ${termSafe(r.source)} log is empty${r.source === 'app' ? `\n  → ${instead}` : ''}`));
    if (r.truncated && tail === undefined) note(ctx, paint.dim(`the last ${r.lines.length} lines; --tail N for more (max ${LOG_FILE_MAX})`));
  }, { resourceIds: false }),
});

/** The most one read returns of each stream. The guest keeps 256 KiB, unless its template sets PT_PROC_BUF_BYTES. */
const PROCESS_READ_MAX = 4 * 1024 * 1024;

/** What is held of one stream, out of `read` bytes in a row; the `dropped` ones before those are gone. */
type Kept = { data: Buffer; read: number; dropped: number };
const isFull = (r: { stdout: Uint8Array; stderr: Uint8Array }) => Math.max(r.stdout.length, r.stderr.length) >= PROCESS_READ_MAX;

/** All that the sandbox still has of a process's output, or its last `tail` lines, and the last answer read. */
async function readKept(p: ProcessHandle, tail: number | undefined) {
  const stdout: Kept = { data: Buffer.alloc(0), read: 0, dropped: 0 }, stderr: Kept = { ...stdout };
  const add = (k: Kept, bytes: Uint8Array, dropped: number) => {
    if (dropped) Object.assign(k, { data: Buffer.alloc(0), read: 0, dropped: k.dropped + k.read + dropped });
    k.data = lastLines(Buffer.concat([k.data, bytes]), tail);
    k.read += bytes.length;
  };
  let last = await p.logs({ limit: PROCESS_READ_MAX });
  add(stdout, last.stdout, last.stdout_dropped); add(stderr, last.stderr, last.stderr_dropped);
  if (isFull(last)) {
    const end = await p.info();   // what was written until now: a process that writes on does not keep this going
    while (last.stdout_offset < end.stdout_len || last.stderr_offset < end.stderr_len) {
      last = await p.logs({ limit: PROCESS_READ_MAX, stdoutOffset: last.stdout_offset, stderrOffset: last.stderr_offset });
      add(stdout, last.stdout, last.stdout_dropped); add(stderr, last.stderr, last.stderr_dropped);
    }
  }
  return { last, stdout, stderr };
}

/** Writes both outputs, each until its reader took it all or left. A reader that left is no failure, and does not cut the other output short.
 *  A failed write is told to its callback and to the 'error' listeners, by Bun 1.3 to the callback alone. */
async function writeBoth(...outputs: [NodeJS.WriteStream, Uint8Array][]): Promise<void> {
  await Promise.all(outputs.map(([to, data]) => new Promise<void>((done, failed) => {
    to.removeAllListeners('error');   // main.ts exits there when stdout is closed
    const ended = (e?: NodeJS.ErrnoException | null) => (!e || e.code === 'EPIPE' ? done() : failed(e));
    to.on('error', ended);
    to.write(data, ended);
  })));
}

async function processLogs(ctx: Ctx, id: string, handle: string, tail: number | undefined): Promise<void> {
  const { last, stdout, stderr } = await viaSdk(() => readKept(new ProcessHandle(sdk(ctx), id, handle), tail));
  if (ctx.output !== 'table') {
    const { stdout_text: _, stderr_text: __, ...r } = last;
    return render({ ...r, stdout: stdout.data.toString(), stderr: stderr.data.toString(), stdout_dropped: stdout.dropped, stderr_dropped: stderr.dropped }, ctx.output);
  }
  let before = '';
  for (const [name, k] of [['stdout', stdout], ['stderr', stderr]] as const) {
    if (k.dropped && k.data.length === k.read) before += paint.yellow(`[… the first ${k.dropped} bytes of ${name} are no longer kept …]`) + '\n';
  }
  if (!stdout.data.length && !stderr.data.length) before += paint.dim(`no output${last.running ? ' yet' : ''}`) + '\n';
  await writeBoth([process.stdout, stdout.data], [process.stderr, Buffer.concat([Buffer.from(ctx.quiet ? '' : before), stderr.data])]);
}

/** Resolves when the reader has taken it, so that a slow one slows the stream instead of filling memory here. A write that fails ends the command:
 *  in the 'error' listeners, or here on Bun 1.3, which tells the callback alone. */
const send = (to: NodeJS.WriteStream, data: string | Uint8Array) => new Promise<void>((done, failed) => {
  to.write(data, (e?: NodeJS.ErrnoException | null) => (!e ? done() : e.code === 'EPIPE' ? process.exit(0) : failed(e)));
});

async function followProcess(ctx: Ctx, id: string, handle: string, tail: number | undefined): Promise<void> {
  const p = new ProcessHandle(sdk(ctx), id, handle);
  const json = ctx.output !== 'table';
  // As main.ts does for stdout: a reader that left is no failure.
  process.stderr.on('error', (e: NodeJS.ErrnoException) => { if (e?.code === 'EPIPE') process.exit(0); throw e; });
  const line = (o: object) => send(process.stdout, JSON.stringify(o) + '\n');
  const say = async (msg: string) => { if (!ctx.quiet) await send(process.stderr, msg + '\n'); };
  // The last byte printed was not a newline: on either output, which are one on a terminal, and on stderr by itself.
  let midLine = false, midStderr = false;

  // One decoder for each stream from the first byte to the last: a character can be split between two reads.
  const text = { stdout: new TextDecoder('utf-8', { ignoreBOM: true }), stderr: new TextDecoder('utf-8', { ignoreBOM: true }) };
  const at = { stdout: 0, stderr: 0 };
  type Name = keyof typeof text;
  const show = async (type: Name, data: Uint8Array, offset: number) => {
    at[type] = offset;
    if (!json) {
      if (!data.length) return;
      midLine = data.at(-1) !== 10;
      if (type === 'stderr') midStderr = midLine;
      return send(process[type], data);
    }
    const s = text[type].decode(data, { stream: true });
    if (s) await line({ type, data: s, offset });
  };
  /** The bytes after this do not continue the ones before: what is left of a cut character is printed as it is. */
  const flush = async (type: Name) => {
    const s = json ? text[type].decode() : '';
    if (s) await line({ type, data: s, offset: at[type] });
  };
  const gap = async (stream: Name, dropped: number, offset: number) => {
    await flush(stream);
    await (json ? line({ type: 'gap', stream, dropped, offset }) : say(paint.yellow(`\n[… ${dropped} bytes of ${stream} are no longer kept …]`)));
    midLine = midStderr = false;
  };
  const end = async (ev: { type: 'exit' } & Parameters<typeof processStatus>[0]) => {
    await flush('stdout'); await flush('stderr');
    await (json ? line(ev) : say((midLine || midStderr ? '\n' : '') + paint.dim(`process ${processStatus(ev)}`)));
  };

  await viaSdk(async () => {
    // --tail: read what there is, print its end, and go on from the byte after it. Without it the stream starts with all that is kept.
    let from = {};
    if (tail !== undefined) {
      const { last: r, stdout, stderr } = await readKept(p, tail);
      for (const [type, k, offset] of [['stdout', stdout, r.stdout_offset], ['stderr', stderr, r.stderr_offset]] as const) {
        // Shorter than what was read: these are the lines asked for, whole.
        if (k.dropped && k.data.length === k.read) await gap(type, k.dropped, 0);
        await show(type, k.data, offset);
      }
      // It exited, nothing more can come, and the last read had room for all of it: there is nothing to stream.
      if (!r.running && r.drained && !isFull(r)) {
        const { exit_code, signal, timed_out, stdout_offset, stderr_offset } = r;
        return end({ type: 'exit', exit_code, signal, timed_out, stdout_offset, stderr_offset });
      }
      from = { stdoutOffset: r.stdout_offset, stderrOffset: r.stderr_offset };
    }
    for await (const ev of p.stream(from)) {
      if (ev.type === 'stdout' || ev.type === 'stderr') await show(ev.type, ev.data, ev.offset);
      else if (ev.type === 'gap') await gap(ev.stream, ev.dropped, ev.offset);
      else if (ev.type === 'exit') await end(ev);
      // 'reconnect': it goes on at the next byte.
    }
  });
}

/** Read strictly (flags.ts): citty drops a flag it does not know, so `ps ID --process H` listed them all, and `logs ID --proces H` printed another log. */
const strict = { ps, logs };

// The state each lifecycle verb settles in. The API waits for it server-side
// (`wait_for_state`, as create does for running); archive has no wait.
const LIFECYCLE_TARGET: Record<string, string> = { stop: 'stopped', pause: 'stopped', start: 'running', resume: 'running' };

function lifecycle(name: string, verb: string, doneVerb = verb) {
  const target = LIFECYCLE_TARGET[verb];
  return defineCommand({
    meta: { name, description: `${name[0].toUpperCase() + name.slice(1)} a sandbox.` },
    args: {
      ...GLOBAL_ARGS,
      id: { type: 'positional', required: true },
      ...(target ? {
        'no-wait': { type: 'boolean', description: `Return as soon as the ${verb} is accepted, without waiting for ${target}` },
        timeout: { type: 'string', description: `Seconds to wait for ${target} (default 120)` },
      } : {}),
    },
    run: handler(async (ctx, args) => {
      const query = target && !noWait(args)
        ? { wait_for_state: target, wait_timeout_ms: Math.min(Number(args.timeout || 120) * 1000, 180_000) }
        : undefined;
      const r: any = await ctx.client.post(`/v1/sandboxes/${args.id}/${verb}`, {}, query);
      // Say what the sandbox actually is. `✓ stopped` used to print while it was
      // still `stopping` (docs verification on prod, 2026-11-16).
      const state = r?.state ?? r?.sandbox?.state;
      if (target && state === target) note(ctx, paint.green('✓') + ` ${doneVerb} ${args.id}`);
      else if (state) note(ctx, paint.green('✓') + ` ${verb} accepted: ${args.id} is ${stateColor(String(state))}`);
      else note(ctx, paint.green('✓') + ` ${verb} accepted: ${args.id}`);
    }),
  });
}

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}`);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

// POST /:id/egress-policy — lock down a running sandbox's outbound network.
// mode=allow → the CIDRs are the ONLY reachable destinations (allowlist);
// mode=deny  → the CIDRs are blocked, everything else allowed (denylist).
// Kill all egress: --mode allow --cidrs '' (empty allowlist).
const egress = defineCommand({
  meta: { name: 'egress', description: "Set a running sandbox's outbound network policy (allow/deny CIDRs)." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    mode: { type: 'string', required: true, description: "'allow' (allowlist) or 'deny' (denylist)" },
    cidrs: { type: 'string', description: "Comma-separated CIDRs, e.g. 10.0.0.0/8,1.1.1.1/32 (empty = none)" },
  },
  run: handler(async (ctx, args) => {
    const mode = String(args.mode);
    if (mode !== 'allow' && mode !== 'deny') throw new CliError(`invalid mode '${mode}'`, 'use --mode allow or --mode deny');
    const cidrs = args.cidrs ? String(args.cidrs).split(',').map((s) => s.trim()).filter(Boolean) : [];
    render(await ctx.client.post(`/v1/sandboxes/${args.id}/egress-policy`, { mode, cidrs }), ctx.output);
  }),
});

// Clear the policy — allow all outbound again (mode=allow, empty allowlist).
const egressClear = defineCommand({
  meta: { name: 'egress-clear', description: "Clear a sandbox's egress policy (allow all outbound)." },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    render(await ctx.client.post(`/v1/sandboxes/${args.id}/egress-policy`, { mode: 'allow', cidrs: [] }), ctx.output);
  }),
});

// --residential-proxy on|<country> [--residential-bypass a,b] → the API's
// `residential_proxy` value. 'off' sends false; absent sends nothing.
function residentialFlag(args: Record<string, unknown>): boolean | { country?: string; bypass?: string[] } | undefined {
  const v = args['residential-proxy'] === undefined ? undefined : String(args['residential-proxy']).trim().toLowerCase();
  const bypass = args['residential-bypass'] ? String(args['residential-bypass']).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  if (v === undefined) {
    if (bypass) throw new CliError('--residential-bypass needs --residential-proxy', 'add --residential-proxy on (or a country code)');
    return undefined;
  }
  if (v === 'off' || v === 'false') return false;
  const country = v === 'on' || v === 'true' || v === '' ? undefined : v;
  return country || bypass ? { ...(country ? { country } : {}), ...(bypass ? { bypass } : {}) } : true;
}

// POST /:id/network — the full policy surface: allow/deny lists that accept
// hostnames as well as addresses, plus per-host header transforms.
//
// REPLACE semantics, matching the API: what you pass is the complete new
// policy, and `pt sandbox network <id>` with no flags clears everything.
const network = defineCommand({
  meta: { name: 'network', description: "Set a sandbox's egress policy (addresses, domains, header transforms); a stopped sandbox applies it at its next start." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    'allow-out': { type: 'string', description: 'Comma-separated IPs, CIDRs, hostnames or *.wildcards' },
    'deny-out': { type: 'string', description: "Comma-separated IPs/CIDRs ('all' expands to 0.0.0.0/0)" },
    'no-internet': { type: 'boolean', description: 'Block all outbound (same as --deny-out all)' },
    header: { type: 'string', description: "Repeatable 'host:Name:Value' — inject a header on requests to host" },
    show: { type: 'boolean', description: 'Print the policy in force and exit' },
    blocked: { type: 'boolean', description: 'Print the connections the policy blocked (newest first) and exit' },
    'residential-proxy': { type: 'string', description: "Exit through a residential IP: 'on', or a country code (us, de, ...) for the exit country" },
    'residential-bypass': { type: 'string', description: 'With --residential-proxy: comma-separated hosts dialed directly (package registries already are)' },
  },
  run: handler(async (ctx, args) => {
    if (args.blocked) {
      const b = await ctx.client.get(`/v1/sandboxes/${args.id}/network/blocked`);
      if (ctx.output !== 'table') return render(b, ctx.output);
      if (!b.live) {
        note(ctx, b.reason === 'host_unsupported'
          ? "this sandbox's host does not record blocked connections yet"
          : `not running (${termSafe(b.state)}): blocked connections are kept only while the sandbox runs`);
        return;
      }
      if (!b.entries.length) return note(ctx, 'no blocked connections');
      render(b.entries, ctx.output, BLOCKED_COLUMNS);
      if (b.evicted) note(ctx, `${b.evicted} older entr${b.evicted === 1 ? 'y' : 'ies'} evicted (capacity ${b.capacity})`);
      return;
    }
    if (args.show) {
      const v = await ctx.client.get(`/v1/sandboxes/${args.id}/network`);
      render(v, ctx.output);
      if (v?.pending) note(ctx, 'pending: applies at next start');
      return;
    }
    const split = (v: unknown) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : undefined);
    // 'all' is a convenience spelling; the API only knows the CIDR.
    const denyOut = split(args['deny-out'])?.map((d) => (d === 'all' ? '0.0.0.0/0' : d));
    // citty gives a string for one --header and an array for several.
    const rawHeaders = args.header === undefined ? [] : (Array.isArray(args.header) ? args.header : [args.header]);
    const rules: Record<string, Array<{ transform: { headers: Record<string, string> } }>> = {};
    for (const h of rawHeaders as string[]) {
      // host:Name:Value — split twice only, so a value may contain ':'.
      const first = String(h).indexOf(':');
      const second = String(h).indexOf(':', first + 1);
      if (first < 1 || second < 0) {
        throw new CliError(`bad --header '${h}'`, "use --header 'api.example.com:X-Header:Content'");
      }
      const host = String(h).slice(0, first);
      const name = String(h).slice(first + 1, second);
      const value = String(h).slice(second + 1);
      const entry = rules[host]?.[0] ?? { transform: { headers: {} } };
      entry.transform.headers[name] = value;
      rules[host] = [entry];
    }
    const body: Record<string, unknown> = {};
    const allowOut = split(args['allow-out']);
    if (allowOut) body.allow_out = allowOut;
    if (denyOut) body.deny_out = denyOut;
    if (Object.keys(rules).length) body.rules = rules;
    if (noFlag(args, 'internet')) body.allow_internet_access = false;
    const residential = residentialFlag(args);
    if (residential !== undefined) body.residential_proxy = residential;
    const res = await ctx.client.post(`/v1/sandboxes/${args.id}/network`, body);
    render(res, ctx.output);
    if (res?.pending) note(ctx, 'pending: applies at next start');
  }),
});

const BLOCKED_COLUMNS: Column[] = [
  { key: 'destination' }, { key: 'port' }, { key: 'protocol' }, { key: 'via' },
  { key: 'count' }, { key: 'last_seen' },
];

// `pt sandbox secrets <id>` — which org secrets this box may spend, and whether
// the datapath is actually carrying them.
//
// Descriptors only. There is no value and no placeholder in this response, by
// construction: nothing in the guest holds the credential, so "is it attached?"
// is a question only the control plane can answer, and answering it is the
// whole point of the route. `state` is the answer worth reading:
//   armed        the host has it and the box is up — spend it
//   arming       consistent, the datapath has not caught up (boot, or the ~15s
//                lease cycle). Retry; do not reconfigure.
//   unavailable  waiting will not help. The secret was deleted, the header it
//                needs is taken, or this box's egress policy cannot carry a
//                credential at all.
const SECRET_COLS: Column[] = [
  { key: 'alias' },
  { key: 'secret_name', header: 'secret' },
  { key: 'mode', get: (r) => r.mode || 'header' },
  // Header mode: the header the proxy writes. Placeholder mode: the env var the
  // guest reads the placeholder from.
  { key: 'header', header: 'header/env', get: (r) => (r.mode === 'placeholder' ? '$' + (r.env || r.alias) : r.header || '-') },
  { key: 'hosts', get: (r) => (r.hosts || []).join(',') || '-' },
  { key: 'gen', get: (r) => r.gen ?? '-' },
  { key: 'state', get: (r) => (r.state === 'armed' ? paint.green(r.state) : r.state === 'arming' ? paint.yellow(r.state) : paint.red(String(r.state ?? '-'))) },
  { key: 'binding_id', header: 'binding' },
];

const secretsCmd = defineCommand({
  meta: { name: 'secrets', description: 'Show the org secrets attached to a sandbox (never a value).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id' } },
  run: handler(async (ctx, args) => {
    // Through the SDK, not ctx.client: its projection is the ONE place "a
    // credential never comes back out" is implemented, and a raw passthrough
    // here would print whatever a compromised or buggy upstream returned.
    const r = await viaSdk(() => new Sandbox(sdk(ctx), String(args.id)).secrets.list());
    if (ctx.output !== 'table') return render(r, ctx.output);
    const rows = r.secrets;
    if (!rows.length) {
      note(ctx, paint.dim('  no secrets attached — ') + paint.cyan(`pt secret bind <secret> --sandbox ${args.id} --alias <NAME>`));
      return;
    }
    render(rows, 'table', SECRET_COLS);
    note(ctx, paint.dim(`  set ${r.state}  (epoch ${r.epoch}, host leased ${r.leased_epoch})`));
    if (r.implied_egress.domains.length) {
      note(ctx, paint.dim('  reachable because of these bindings: ') + r.implied_egress.domains.join(', '));
    }
    // Nothing will ever arm until the policy can carry a credential — say so
    // rather than leaving three `unavailable` rows to be interpreted.
    if (r.policy_blocked?.length) {
      process.stderr.write(paint.yellow('! ') + "this sandbox's egress policy cannot carry a credential\n");
      for (const m of r.policy_blocked) process.stderr.write(paint.yellow('  ') + termLines(m) + '\n');
    }
  }),
});

// `pt sandbox ssh <id>` — an interactive shell in the box, over the same
// WebSocket PTY the dashboard terminal uses (GET /:id/terminal). Not the SSH
// protocol: no port 22, no keys, no networking exposure — it rides the CLI's
// existing auth token straight to the guest's PTY. Raw byte passthrough both
// ways (matches the dashboard client exactly), so Ctrl-C / arrows / tab reach
// the REMOTE shell; Ctrl-D or `exit` leaves. Piped stdin works for scripting.
const ssh = defineCommand({
  meta: { name: 'ssh', description: 'Open an interactive shell in a running sandbox (PTY, no keys needed).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id' } },
  run: handler(async (ctx, args) => {
    const id = String(args.id);

    // Preflight: a clean, actionable error beats a raw WS 409.
    let sb: any;
    try { sb = await ctx.client.get(`/v1/sandboxes/${id}`); }
    catch (e: any) { throw new CliError(e?.message || `sandbox ${id} not found`); }
    if (sb.state !== 'running') {
      throw new CliError(
        `sandbox ${id} is ${sb.state}, not running`,
        sb.state === 'stopped' || sb.state === 'archived'
          ? `start it first:  pt sandbox start ${id}`
          : isDoomed(sb.state)
            ? 'check `pt sandbox get` — this sandbox will not come back'
            : 'wait for it to reach "running", then retry',
      );
    }
    await openTerminal(ctx, id, sb);
  }),
});

/** The terminal WebSocket URL for a sandbox. A WebSocket cannot be proxied
 *  between control planes, so it opens at the origin that OWNS the sandbox
 *  (its region's control plane, `api_url` on the sandbox object); on a
 *  single-region deployment that is the same origin.
 *
 *  `api_url` is server-supplied and the socket carries the org bearer, so it
 *  goes through the SDK's pin rule (forOrigin → sdk-ts src/origin.ts) instead
 *  of being taken verbatim (security review 2026-10-22: a CP without
 *  PT_PUBLIC_API_URL advertises https://api.platinum.dev, which sent a local
 *  CLI's token to production). A refused origin stays on the configured API. */
export function terminalWsUrl(ctx: Pick<Ctx, 'apiUrl' | 'token'>, id: string, sb: any): string {
  const origin = sdk(ctx as Ctx).forOrigin(typeof sb?.api_url === 'string' ? sb.api_url : null).apiUrl;
  return origin.replace(/\/+$/, '').replace(/^http/, 'ws') + `/v1/sandboxes/${id}/terminal`;
}

/** Attach this terminal to a running sandbox's PTY until the shell exits.
 *  `beforeExit` runs after the terminal is restored and before the process
 *  exits (pt shell uses it to commit and clean up). */
export const openTerminal = (ctx: Ctx, id: string, sb: any, beforeExit?: () => Promise<void>): Promise<void> => attachTerminal(ctx, id, terminalWsUrl(ctx, id, sb), { beforeExit });

/** What a terminal's socket says besides the terminal's own bytes, and what to make of it (pt app shell). */
export type TerminalSays = {
  beforeExit?: () => Promise<void>;
  /** A text message: a line for the person now, or, with `code`, the last one, after which this exits with it. With
   *  this the shell ends when the other side says so: a connection that is lost is an error, and a pause is no end. */
  notice?: (text: string) => { line: string; code?: number } | null;
};

const CTRL_D = Buffer.from([0x04]);
/** Ctrl-D at the start of a line. One that came while a command ran is in the line as a character with some shells, and
 *  in a line that holds something it ends nothing: Ctrl-U empties it. */
const END_OF_INPUT = Buffer.from([0x15, 0x04]);
/** Why a socket closed that was not closed by the end of its shell. */
const lostShell = (code: number, reason: string) => (code === 1012 ? 'the API restarted, and the shell ended with it'
  : code === 1006 || code === 1005 ? 'the connection was lost, and what ran in the shell may have been cut off'
    : `the shell was cut off: ${termSafe(reason) || `code ${code}`}`);
/** The API pings a terminal every 25 seconds. */
const NO_PING_MS = 90_000;

/** Attach this terminal to the PTY behind `wsUrl` until its shell exits; `id` is what it is called. */
export async function attachTerminal(ctx: Ctx, id: string, wsUrl: string, { beforeExit, notice }: TerminalSays = {}): Promise<void> {
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${ctx.token}` } });

  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
  const isTTY = !!stdin.isTTY;
  let done = false;

  return await new Promise<void>((resolve) => {
    // Idempotent teardown — MUST run on every exit path or the user's
    // terminal is left in raw mode (invisible input, broken echo).
    const cleanup = (code: number, msg?: string) => {
      if (done) return; done = true;
      clearTimeout(idle); clearTimeout(silence);
      try { if (isTTY && stdin.setRawMode) stdin.setRawMode(false); } catch {}
      stdin.pause();
      stdin.removeListener('data', onStdin);
      stdin.removeListener('end', onEnd);
      try { ws.close(); } catch {}
      try { ws.terminate(); } catch {}
      if (isTTY) process.stdout.write('\x1b[0m');     // reset any lingering SGR
      if (msg) process.stderr.write(msg);
      process.off('exit', onProcExit);
      // A shell that is waited for to its end has all its output out first.
      if (notice) { process.stdout.write('', () => process.exit(code)); return; }
      // exit directly: raw-mode stdin keeps the loop alive otherwise
      if (!beforeExit) process.exit(code);
      beforeExit().then(() => process.exit(code), (e) => {
        process.stderr.write(paint.red('✗ ') + termLines(e?.message ?? e) + '\n');
        process.exit(1);
      });
    };
    const onProcExit = () => { try { if (isTTY && stdin.setRawMode) stdin.setRawMode(false); } catch {} };
    process.on('exit', onProcExit);

    let lastByte = 0x0a;
    const send = (d: Buffer) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); };
    const onStdin = (d: Buffer) => { lastByte = d.at(-1) ?? lastByte; send(d); };
    // Non-TTY (piped/scripted): when input ends, tell the shell to exit
    // (Ctrl-D). The host doesn't always propagate the shell's exit back as a
    // WS close, so arm an idle timer — once output goes quiet after the last
    // input, tear down deterministically. Interactive TTY sessions never end
    // stdin, so this path is scripting-only.
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      if (isTTY) return;
      clearTimeout(idle);
      // An app's shell is waited for. A Ctrl-D that comes while a command runs does not end the shell, so it is sent
      // again when output pauses: the prompt after the command is output.
      idle = notice ? setTimeout(() => send(END_OF_INPUT), 300) : setTimeout(() => cleanup(0), 2500);
    };
    const onEnd = () => {
      // As in a script, a last line without its newline is a line.
      if (notice && lastByte !== 0x0a) send(Buffer.from('\n'));
      send(notice ? END_OF_INPUT : CTRL_D); armIdle();
    };
    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = () => { if (!notice) return; clearTimeout(silence); silence = setTimeout(() => close(1006, ''), NO_PING_MS); };
    const close = (code: number, reason: string) => {
      if (!notice || code === 1000) cleanup(0, paint.dim(`✗ ${id} — connection closed\n`));
      else cleanup(1, `${isTTY ? '\r\n' : ''}${paint.red('✗')} ${lostShell(code, reason)}\n`);
    };

    ws.on('ping', heard);
    ws.on('open', () => {
      heard();
      if (!notice) process.stderr.write(paint.dim(`✓ connected — ${id}   ${isTTY ? "(Ctrl-D or 'exit' to leave)" : ''}\n`));
      if (isTTY && stdin.setRawMode) stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onStdin);
      stdin.on('end', onEnd);
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      heard();
      if (notice && !isBinary) {
        const n = notice(data.toString('utf8'));
        // The terminal is raw by now, where a line starts at the left only when it is told to.
        if (n?.code !== undefined) cleanup(n.code, `${isTTY ? '\r\n' : ''}${n.line}\n`);
        else if (n) process.stderr.write(`${n.line}\r\n`);
        return;
      }
      process.stdout.write(isBinary ? data : data.toString('utf8'));
      if (idle) armIdle();  // fresh output resets the quiet-timer
    });
    ws.on('close', (code: number, reason: Buffer) => close(code, reason.toString('utf8')));
    ws.on('error', (e: Error) => cleanup(1, paint.red(`connection error: ${e.message}\n`)));

    void resolve; // cleanup exits the process
  });
}

// `pt shell -v data -v ref` — a throwaway sandbox with volumes mounted under
// /mnt/<name>, an interactive shell in it, and on exit a commit of every
// read-write mount before the sandbox is deleted (unless --keep).
export const shellCommand = defineCommand({
  meta: { name: 'shell', description: 'Open a shell in a new throwaway sandbox, with volumes mounted under /mnt/<name>.' },
  args: {
    ...GLOBAL_ARGS,
    volume: { type: 'string', alias: 'v', description: 'Volume to mount: NAME (at /mnt/NAME) or NAME:/mount[:ro][:subdir=/path]. Repeatable' },
    template: { type: 'string', alias: 't', description: 'Template name or id (default: a ready template in your org)' },
    region: { type: 'string', description: 'Region' },
    keep: { type: 'boolean', description: 'Keep the sandbox after the shell exits' },
    timeout: { type: 'string', description: 'Seconds to wait for the sandbox to boot (default 120)' },
  },
  run: handler(async (ctx, args) => {
    const template = await defaultTemplate(ctx, args.template as string | undefined);
    const volumes = volumeFlagsToMap(repeated(args.volume), '/mnt');
    const body: Record<string, unknown> = {};
    if (template) body.template = template;
    if (volumes) body.volumes = volumes;
    if (args.region || ctx.region) body.region = args.region || ctx.region;
    const waitMs = Number(args.timeout || 120) * 1000;
    const sp = spinner('starting sandbox');
    let sb = await ctx.client.post('/v1/sandboxes', body, { wait_for_state: 'running', wait_timeout_ms: waitMs }).finally(() => sp.stop());
    if (sb.state !== 'running') sb = await waitFor(ctx, sb.id, 'running', waitMs);
    const id = resourceIdSegment(sb.id, 'sandbox id');
    for (const [path, m] of Object.entries(volumes ?? {})) {
      note(ctx, paint.dim(`  ${(m as any).volume} → ${path}${(m as any).read_only ? ' (read-only)' : ''}`));
    }
    await openTerminal(ctx, id, sb, async () => {
      for (const [path, m] of Object.entries(volumes ?? {})) {
        if ((m as any).read_only) continue;
        const r = await viaSdk(async () => (await mountHandle(new Sandbox(sdk(ctx).forOrigin(sb.api_url), id), path)).commit())
          .catch((e) => { process.stderr.write(paint.yellow('! ') + `commit ${path}: ${termLines(e?.message ?? e)}\n`); return null; });
        if (r) reportCommit(ctx, `committed ${path}`, r);
      }
      if (args.keep) return void note(ctx, paint.dim(`kept ${id} (pt sandbox rm ${id} when done)`));
      await ctx.client.del(`/v1/sandboxes/${id}`);
      note(ctx, paint.dim(`deleted ${id}`));
    });
  }),
});

export const sandboxCommand = defineCommand({
  meta: { name: 'sandbox', description: 'Create and manage sandboxes.' },
  subCommands: {
    list, ls: list, get, children, create, rename, ttl, exec, 'run-code': runCode, ssh, shell: ssh, wait: waitCmd,
    expose, unexpose, revoke, open,
    cp, fs: fsCmd,
    snapshot, snapshots, 'snapshot-rm': snapshotRm, restore, backup, 'restore-from-backup': restoreFromBackup,
    fork, clone, resize, metrics, events, ...strict, egress, 'egress-clear': egressClear, network, secrets: secretsCmd,
    stop: lifecycle('stop', 'stop', 'stopped'), start: lifecycle('start', 'start', 'started'),
    pause: lifecycle('pause', 'pause', 'paused'), resume: lifecycle('resume', 'resume', 'resumed'),
    archive: lifecycle('archive', 'archive', 'archived'),
    rm, delete: rm,
  },
});

/** The strict `pt sandbox` command a line names, ready to run; null when citty is to read the line. */
export function readSandbox(words: string[], others: string[]): Typed | null {
  if (!words.some((w) => Object.hasOwn(strict, w))) return null;
  const t = readStrict(words, 'sandbox', { meta: sandboxCommand.meta, subCommands: strict }, others);
  return t && t.path.length > 2 ? t : null;
}
