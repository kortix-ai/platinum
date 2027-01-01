// `pt runner …`: runner VMs for any CI, and a shell into GitHub Actions jobs.
//
// A runner VM is an ordinary sandbox the API sizes, images and places for CI
// work (POST /v1/sandboxes { runner }). `create` makes one, `run` streams a
// command in it as a managed process and exits with the command's status,
// `finish` keeps (success) or drops (failure) its cache writes and deletes it,
// `rm` deletes it without a finish (the cache writes are dropped). `caches`
// lists and removes the organization's named caches.
//
// `ssh` takes either a runner VM's sandbox id or a GitHub Actions job: the job
// id (or GitHub job URL) becomes the VM's sandbox through the org's runner VMs
// (GET /v1/runners/vms), then the API decides whether a shell may open (GET
// /v1/runners/vms/:sandboxId/shell, runners/debugShell.ts: org owner or admin,
// sandboxes:write, VM running) and says which region's API serves its
// terminal. The attach is the sandbox terminal itself.
//
// What GitHub Actions jobs did is in runnerRuns.ts.
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import {
  CACHE_SIZE_GB_MAX, CACHE_TAG_PATTERN, RUNNER_IMAGES, RUNNER_SIZES,
  type RunnerCacheMount, type RunnerCreateOptions, type RunnerFinishResult, type RunnerImage, type RunnerSize,
} from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, parseTtl, resourceIdSegment, sdk, spinner, viaSdk } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { CliError, type Ctx } from '../context';
import { readStrict, type Typed } from '../flags';
import { repos, usage } from './runnerUsage';
import { openTerminal, execCommand } from './sandbox';
import { tests } from './runnerTests';
import { repeated } from './volume';
import { checkRef, jobRef } from './runnerRef';
import { disks } from './runnerDisks';
import { logs, runs } from './runnerRuns';
import { resources, rightsize } from './runnerSize';

export type RunnerVm = { sandbox_id: string | null; job_id: number | string | null; state: string; repo: string; label: string };

/** The VM that took job `jobId`: the API lists live VMs first, newest first, so the first match is the one to use. */
export function vmForJob(vms: RunnerVm[], jobId: number): RunnerVm | null {
  return vms.find((v) => v.sandbox_id && v.job_id !== null && Number(v.job_id) === jobId) ?? null;
}

type ShellTarget = {
  sandbox_id: string; api_url: string; repo: string; label: string; job_id: number | null;
  state: string; hold_until: string | null;
};

/** A `--cache` value: `tag:/path` or `tag:/path:size_gb`. A tag holds no colon
 *  (the API's rule, CACHE_TAG_PATTERN), so it is everything before the first `:/`. */
export function parseCacheFlag(v: string): RunnerCacheMount {
  const i = v.indexOf(':/');
  if (i < 1) throw new CliError(`--cache ${termSafe(v)}: expected tag:/path or tag:/path:size_gb`);
  const tag = v.slice(0, i);
  if (!CACHE_TAG_PATTERN.test(tag)) {
    throw new CliError(`--cache ${termSafe(v)}: a cache tag is 1-63 of A-Z a-z 0-9 . _ -, starting with a letter or digit`);
  }
  let path = v.slice(i + 1);
  let size_gb: number | undefined;
  const m = /^(.*):(\d+)$/.exec(path);
  if (m) { path = m[1]; size_gb = Number(m[2]); }
  if (size_gb !== undefined && (size_gb < 1 || size_gb > CACHE_SIZE_GB_MAX)) {
    throw new CliError(`--cache ${termSafe(v)}: size_gb must be 1 to ${CACHE_SIZE_GB_MAX}`);
  }
  return size_gb === undefined ? { tag, path } : { tag, path, size_gb };
}

/** `--env K=V,K2=V2` (repeatable) into a map. */
function envFlags(v: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const part of repeated(v).flatMap((s) => s.split(','))) {
    const i = part.indexOf('=');
    if (i < 1) throw new CliError(`--env ${termSafe(part)}: expected KEY=VALUE`);
    out[part.slice(0, i)] = part.slice(i + 1);
  }
  return Object.keys(out).length ? out : undefined;
}

/** `--ssh-key` values: a public key line, or @path to read one or more from a file. */
function sshKeys(v: unknown): string[] | undefined {
  const keys = repeated(v).flatMap((k) => (k.startsWith('@')
    ? readFileSync(k.slice(1), 'utf8').split('\n')
    : [k])).map((k) => k.trim()).filter((k) => k && !k.startsWith('#'));
  return keys.length ? keys : undefined;
}

/** The runner create options from `pt runner create` flags. Exported for tests. */
export function runnerCreateOptions(args: Record<string, unknown>, region?: string): RunnerCreateOptions {
  const size = String(args.size ?? '');
  if (!(RUNNER_SIZES as readonly string[]).includes(size)) {
    throw new CliError(`--size must be one of ${RUNNER_SIZES.join(', ')}`);
  }
  const opts: RunnerCreateOptions = { size: size as RunnerSize };
  if (args.image !== undefined) {
    if (!(RUNNER_IMAGES as readonly string[]).includes(String(args.image))) {
      throw new CliError(`--image must be one of ${RUNNER_IMAGES.join(', ')}`);
    }
    opts.image = String(args.image) as RunnerImage;
  }
  const caches = repeated(args.cache).map(parseCacheFlag);
  if (caches.length) opts.caches = caches;
  if (args.ttl !== undefined) opts.ttl_seconds = parseTtl(args.ttl);
  if (args.name) opts.name = String(args.name);
  if (args.region || region) opts.region = String(args.region || region);
  const env = envFlags(args.env);
  if (env) opts.env = env;
  const keys = sshKeys(args['ssh-key']);
  if (keys) opts.ssh_keys = keys;
  return opts;
}

/** A runner create answer as printed (the sandbox handle left out). */
function publicRunner(r: { id: string; state: string; expires_at: string | null; runner: any; replayed: boolean }) {
  return { id: r.id, state: r.state, expires_at: r.expires_at, runner: r.runner, replayed: r.replayed };
}

/** The exit status `pt runner run` leaves with: the command's own status,
 *  128+N for a death by signal N, 1 for anything a shell cannot carry. */
export function exitStatus(rec: { exit_code?: number | null; signal?: number; timed_out?: boolean }): number {
  if (typeof rec.signal === 'number' && rec.signal > 0) return Math.min(255, 128 + rec.signal);
  const c = rec.exit_code;
  if (typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255) return c;
  return rec.timed_out ? 124 : 1;
}

const create = defineCommand({
  meta: { name: 'create', description: 'Create a runner VM: a sandbox sized and imaged for CI work, deleted at its TTL.' },
  args: {
    ...GLOBAL_ARGS,
    size: { type: 'string', required: true, description: `Size: ${RUNNER_SIZES.join(' | ')}` },
    image: { type: 'string', description: `Image: ${RUNNER_IMAGES.join(' | ')} (default ubuntu-2404)` },
    cache: { type: 'string', description: 'Named cache to mount: tag:/path[:size_gb]. Repeatable' },
    ttl: { type: 'string', description: 'Hard lifetime: seconds or 30m, 1h, 1d (default 1h, max 24h)' },
    name: { type: 'string', description: 'Human name' },
    region: { type: 'string', description: 'Region' },
    env: { type: 'string', description: 'Env vars "K=V,K2=V2". Repeatable' },
    'ssh-key': { type: 'string', description: 'OpenSSH public key, or @file. Repeatable' },
    'idempotency-key': { type: 'string', description: 'Idempotency-Key (8-255 chars): a retried create with the same key and flags gets the first runner back, not a second VM' },
    json: { type: 'boolean', description: 'Print the create answer as JSON (same as -o json)' },
    'no-wait': { type: 'boolean', description: 'Return immediately, do not wait for running' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 180)' },
  },
  run: handler(async (ctx, args) => {
    const opts = runnerCreateOptions(args, ctx.region);
    const wait = !(args['no-wait'] === true || args.wait === false);
    // Checked as the API reads it: trimmed, then 8-255.
    const key = args['idempotency-key'] === undefined ? undefined : String(args['idempotency-key']).trim();
    if (key !== undefined && (key.length < 8 || key.length > 255)) {
      throw new CliError('--idempotency-key must be 8-255 characters (outer whitespace not counted)');
    }
    const sp = spinner(`creating ${opts.size} runner`);
    let r;
    try {
      r = await viaSdk(() => sdk(ctx).runners.create(opts, {
        ...(wait ? { waitForRunning: true, waitTimeoutMs: Number(args.timeout || 180) * 1000 } : {}),
        ...(key !== undefined ? { idempotencyKey: key } : {}),
      }));
    } finally { sp.stop(); }
    const out = publicRunner(r);
    const format = args.json ? 'json' : ctx.output;
    if (format !== 'table') return render(out, format);
    note(ctx, paint.green('✓') + ` ${r.id} ${r.state} · ${r.runner.size} ${r.runner.image}${r.expires_at ? ` · deleted at ${r.expires_at}` : ''}${r.replayed ? ' · (replayed: the earlier create with this key)' : ''}`);
    for (const c of r.runner.caches) note(ctx, paint.dim(`  cache ${termSafe(c.tag)} at ${termSafe(c.path)} (fork ${termSafe(c.fork_volume_id)})`));
    process.stdout.write(r.id + '\n');
  }),
});

const run = defineCommand({
  meta: {
    name: 'run',
    description: "Run a command in a runner VM and stream its output: `pt runner run ID -- make test`. Exits with the command's status.",
  },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Runner (sandbox) id' },
    command: { type: 'positional', required: true, description: 'A shell command (one quoted string), or a program and its arguments (put -- first)' },
    cwd: { type: 'string', description: 'Working directory in the guest (default /)' },
    env: { type: 'string', description: 'Extra env vars "K=V,K2=V2". Repeatable' },
    timeout: { type: 'string', description: 'Kill the command after this long: seconds or 30m, 2h (default: none, the VM TTL still applies)' },
  },
  run: handler(async (ctx, args) => {
    const id = resourceIdSegment(args.id, 'runner id');
    const cmd = execCommand(args);
    let timeoutMs: number | undefined;
    if (args.timeout !== undefined) {
      const m = /^\s*(\d+)\s*([smh]?)\s*$/i.exec(String(args.timeout));
      if (!m || Number(m[1]) < 1) throw new CliError('--timeout must be seconds or a duration like 30m, 2h');
      timeoutMs = Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2].toLowerCase()] * 1000;
    }
    const sbx = await viaSdk(() => sdk(ctx).sandboxes.connect(id));
    const p = await viaSdk(() => sbx.process.start(cmd, { cwd: args.cwd ? String(args.cwd) : undefined, env: envFlags(args.env), timeoutMs }));

    // First Ctrl-C reaches the command (SIGINT to its process group); a second leaves.
    let interrupts = 0;
    process.on('SIGINT', () => {
      if (++interrupts > 1) process.exit(130);
      process.stderr.write(paint.dim('\n^C sent to the command; press again to leave it running\n'));
      p.signal('SIGINT', { group: true }).catch(() => {});
    });

    let exit: { exit_code?: number; signal?: number; timed_out?: boolean } | undefined;
    for await (const ev of p.stream()) {
      if (ev.type === 'stdout') process.stdout.write(ev.data);
      else if (ev.type === 'stderr') process.stderr.write(ev.data);
      else if (ev.type === 'gap') process.stderr.write(paint.yellow(`\n[… ${ev.dropped} bytes of ${ev.stream} dropped …]\n`));
      else if (ev.type === 'exit') exit = ev;
    }
    // The stream's exit frame may not say how the process died; the record does.
    const rec = await viaSdk(() => p.wait()).catch(() => exit ?? {});
    const final = { ...exit, ...rec };
    if (final.timed_out) process.stderr.write(paint.red('✗ ') + 'command hit its --timeout and was killed\n');
    process.exit(exitStatus(final));
  }, { resourceIds: false }),
});

async function runnerSsh(ctx: Ctx, ref: string) {
  const text = ref.trim();
  // Only digits or a URL can be a job: anything else is a runner VM's own sandbox id.
  if (!/^\d+$/.test(text) && !text.includes('/')) {
    const id = resourceIdSegment(text, 'runner id');
    const sb = await ctx.client.get(`/v1/sandboxes/${id}`) as { state: string; api_url?: string };
    if (sb.state !== 'running') throw new CliError(`runner ${id} is ${termSafe(sb.state)}, not running`);
    await openTerminal(ctx, id, sb);
    return;
  }

  const job = jobRef(text, ctx.webUrl), jobId = job.job;
  const { vms } = await ctx.client.get('/v1/runners/vms') as { vms: RunnerVm[] };
  const vm = vmForJob(vms ?? [], jobId);
  if (!vm) {
    throw new CliError(
      `no runner VM has taken job ${jobId} in this org`,
      'a queued job has no VM yet; a finished job\'s VM is reaped at once unless the repository sets debug_hold_minutes and the job failed',
    );
  }
  // The job's own record: a VM started for one repository of an organization may take another's job. A plain id has
  // nothing to check, so there a failed read only leaves the repository out of the line below.
  const record = ctx.client.get(`/v1/runners/jobs/${jobId}/resources`).then((r: any) => r.job ?? {});
  const own = await (job.repo || job.run ? record : record.catch(() => ({})));
  checkRef(job, own);
  const t = await ctx.client.get(`/v1/runners/vms/${encodeURIComponent(vm.sandbox_id!)}/shell`) as ShellTarget;
  const hold = t.hold_until ? `, held until ${new Date(t.hold_until).toLocaleTimeString()}` : '';
  process.stderr.write(paint.dim(`${own.repo ? `${termSafe(own.repo)} · ` : ''}${termSafe(t.label)} · job ${jobId}${hold} · sandbox ${t.sandbox_id} · exit or Ctrl-D to leave`) + '\n');
  await openTerminal(ctx, t.sandbox_id, { api_url: t.api_url });
}

const ssh = defineCommand({
  meta: { name: 'ssh', description: 'Open a shell in a runner VM (its id), or in the VM running a GitHub Actions job (job id or job URL).' },
  args: { ...GLOBAL_ARGS, job: { type: 'positional', required: true, description: 'Runner (sandbox) id, GitHub job id, or a job URL (…/actions/runs/<run>/job/<job>)' } },
  run: handler(async (ctx, args) => runnerSsh(ctx, String(args.job))),
});

const finish = defineCommand({
  meta: { name: 'finish', description: 'Finish a runner: keep its cache writes (--success) or drop them (--failure), then delete it.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Runner (sandbox) id' },
    success: { type: 'boolean', description: 'The job passed: promote this VM\'s cache forks to the next version' },
    failure: { type: 'boolean', description: 'The job failed: discard this VM\'s cache forks' },
  },
  run: handler(async (ctx, args) => {
    if (!!args.success === !!args.failure) throw new CliError('pass exactly one of --success or --failure');
    const success = args.success === true;
    const r = await viaSdk(() => sdk(ctx).runners.finish(String(args.id), { success }));
    if (ctx.output !== 'table') render(r, ctx.output);
    else for (const line of finishLines(String(args.id), r)) note(ctx, line);
    // The verdict is recorded either way; a VM still there keeps billing until its ttl, so the step fails.
    if (!r.deleted) {
      throw new CliError(`runner ${termSafe(String(args.id))} was finished but not deleted: ${termSafe(r.error ?? 'no detail')}`,
        `delete it with \`pt runner rm ${termSafe(String(args.id))}\`; its ttl deletes it otherwise`);
    }
  }),
});

/** What a finish did, as the API says it: each cache's own outcome (a
 *  `--success` finish still discards a cache that did not stop cleanly). */
export function finishLines(id: string, r: RunnerFinishResult): string[] {
  const caches = Array.isArray(r.caches) ? r.caches : [];
  const lines = [(r.deleted ? paint.green('✓') : paint.yellow('!'))
    + ` ${termSafe(id)} finished (${r.success ? 'success' : 'failure'})${r.deleted ? ', VM deleted' : ', VM not deleted'}`];
  if (!caches.length) lines.push(paint.dim('  no cache writes to keep or discard'));
  for (const c of caches) {
    const kept = c.outcome === 'promoting';
    lines.push(`  cache ${termSafe(c.tag)}: ${kept ? 'kept (becomes the next version)' : 'discarded'}${!kept && c.reason ? ` — ${termSafe(c.reason)}` : ''}`);
  }
  return lines;
}

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a runner without a finish (its cache writes are discarded).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Runner (sandbox) id' } },
  run: handler(async (ctx, args) => {
    await viaSdk(() => sdk(ctx).runners.delete(String(args.id)));
    note(ctx, paint.green('✓') + ` ${args.id} deleted`);
  }),
});

const human = (bytes: unknown) => {
  if (typeof bytes !== 'number') return '-';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${i ? v.toFixed(1) : v} ${u[i]}`;
};
const CACHE_COLUMNS: Column[] = [
  { key: 'tag' }, { key: 'size', get: (r) => human(r.size) }, { key: 'versions' }, { key: 'last_used' },
];

const cachesLs = defineCommand({
  meta: { name: 'ls', description: "List the organization's named runner caches." },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const rows = await viaSdk(() => sdk(ctx).runners.caches.list());
    render(rows, ctx.output, CACHE_COLUMNS);
  }),
});

const cachesRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a named cache and every version of it.' },
  args: { ...GLOBAL_ARGS, tag: { type: 'positional', required: true, description: 'Cache tag' } },
  run: handler(async (ctx, args) => {
    await viaSdk(() => sdk(ctx).runners.caches.delete(String(args.tag)).catch((e) => {
      if (e instanceof TypeError) throw new CliError(e.message);
      throw e;
    }));
    note(ctx, paint.green('✓') + ` cache ${termSafe(args.tag)} deleted`);
  }),
});

const caches = defineCommand({
  meta: { name: 'caches', description: 'Named runner caches: one volume per tag, forked into each runner that mounts it.' },
  subCommands: { ls: cachesLs, list: cachesLs, rm: cachesRm, delete: cachesRm },
});

/** What GitHub Actions jobs did, and the commands for them. Read strictly (../flags.ts): citty drops a flag it does
 *  not know and reads `-dry-run` as `-y`. The runner VM commands above are still citty's. */
const strict = {
  disks,
  // Runs and jobs.
  repos, usage,
  runs,
  tests,
  logs,
  resources, rightsize,
};

const meta = { name: 'runner', description: 'Platinum Runners: CI runner VMs on demand, and the GitHub Actions jobs that ran on them.' };
export const runnerCommand = defineCommand({
  meta,
  subCommands: { create, run, ssh, finish, rm, delete: rm, caches, ...strict },
});

/** The strict `pt runner` command a line names, ready to run; null when citty is to read the line. */
export function readRunner(words: string[], others: string[]): Typed | null {
  if (!words.some((w) => Object.hasOwn(strict, w))) return null;
  const t = readStrict(words, 'runner', { meta, subCommands: strict }, others);
  return t && t.path.length > 2 ? t : null;
}
