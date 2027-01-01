// `pt vol` — named, versioned filesystems that outlive any sandbox.
//
// One `cp` moves bytes in every direction, scp style: a `NAME:/path` operand is
// a volume, anything else is local. Uploads go through the SDK's
// missing-blocks protocol, so re-copying a tree sends only what changed.
//
//   pt vol cp -r ./dataset data:/dataset     # upload (creates `data` if missing)
//   pt vol cp data:/out/report.pdf .         # download
//   pt vol cp data:/a data:/b                # server-side copy, no bytes move
//   pt vol ls data:/ -r
//
// `pt vol commit PATH` / `pull PATH` run INSIDE a sandbox and hand off to the
// guest helper `pt-vol`, which talks to the host over vsock and returns only
// once the commit is durable.
import { defineCommand } from 'citty';
import { spawnSync } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NotFoundError, Sandbox, VolumeBusyError, VolumeMountSpec, VOLUME_CONVERT_TARGETS, type Volume, type VolumeConvertRun, type VolumeConvertTarget, type CommitResult, type VolumeFileEntry, type VolumeSourceInput } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, promptHidden, sdk, spinner, viaSdk, resourceIdSegment } from '../util';
import { render, paint, termLines, termSafe, type Column } from '../output';
import { CliError, type Ctx } from '../context';
import { mountCommands } from './volumeMount';

export const VOLUME_NAME = /^(vol_[0-9A-HJKMNP-TV-Z]{26}|[A-Za-z0-9][A-Za-z0-9._-]{0,62})$/;
// NAME:/path. A local path that happens to look like this is written ./NAME:/path.
const REMOTE = /^(vol_[0-9A-HJKMNP-TV-Z]{26}|[A-Za-z0-9][A-Za-z0-9._-]{0,62}):(\/.*)?$/;
// Files above this go through the upload protocol (1 MiB blocks, each
// retried, paced to the link) rather than one PUT that has to finish inside
// the edge's ~100 s origin timeout. Same as the SDK's VOLUME_MAX_PUT_BYTES.
const MAX_PUT = 8 * 1_048_576;
/** Files fetched at once by a tree download. */
const DOWNLOAD_CONCURRENCY = 8;
const COMMIT_ID = /^vc_[0-9A-HJKMNP-TV-Z]{26}$/;
const IN_SANDBOX_MARKER = '/run/platinum/in-sandbox';
/** What main.ts turns a bare `-` operand of `pt vol cp` into (citty drops a bare `-`). */
export const STDIO_OPERAND = '\u0000stdio';

export type RemoteRef = { volume: string; path: string };

/** `NAME:/path` → { volume, path }; anything else is local (null). `NAME:` alone is the root. */
export function parseRemote(s: string): RemoteRef | null {
  const m = REMOTE.exec(s);
  if (!m) return null;
  return { volume: m[1], path: posix.normalize(m[2] || '/') };
}

function remoteArg(s: unknown, what = 'path'): RemoteRef {
  const r = parseRemote(String(s ?? ''));
  if (!r) throw new CliError(`expected NAME:/${what}, got ${JSON.stringify(String(s ?? ''))}`, 'e.g. data:/models/a.bin');
  return r;
}

function volumeArg(s: unknown): string {
  const v = String(s ?? '');
  if (!VOLUME_NAME.test(v)) throw new CliError(`invalid volume name ${JSON.stringify(v)}`, 'volume names are 1-63 letters, numbers, dots, dashes or underscores, starting with a letter or number');
  return v;
}

/** A volume flag on `pt sandbox create -v` / `pt shell -v`:
 *  `NAME[:/mount][:ro][:subdir=/x][:optional]`. Without a mount path it lands at `defaultRoot/NAME`.
 *  `:optional` sends `required: false`: the create never fails for that mount. */
export function parseVolumeFlag(spec: string, defaultRoot?: string): { path: string; mount: { volume: string; read_only: boolean; subdir: string; share?: 'node' | 'private'; share_fallback?: 'refuse' | 'private'; required?: false } } {
  const parts = String(spec).split(':');
  const volume = volumeArg(parts.shift());
  let path = '';
  let readOnly = false;
  let subdir = '';
  // `:share=node|private` and `:fallback=refuse|private`: accepted and
  // passed on for compatibility (the API ignores both: a block volume mount
  // is always private). Only sent when given.
  let share: 'node' | 'private' | undefined;
  let fallback: 'refuse' | 'private' | undefined;
  let optional = false;
  for (const p of parts) {
    if (p.startsWith('/') && !path) path = p;
    else if (p === 'ro') readOnly = true;
    else if (p === 'rw') readOnly = false;
    else if (p.startsWith('subdir=')) subdir = p.slice('subdir='.length);
    else if (p === 'share=node' || p === 'share=private') share = p.slice('share='.length) as 'node' | 'private';
    else if (p === 'fallback=refuse' || p === 'fallback=private') fallback = p.slice('fallback='.length) as 'refuse' | 'private';
    else if (p === 'optional') optional = true;
    else throw new CliError(`invalid volume flag ${JSON.stringify(spec)}`, 'use NAME:/mount[:ro][:subdir=/path][:optional]');
  }
  if (!path) {
    if (!defaultRoot) throw new CliError(`volume flag ${JSON.stringify(spec)} needs a mount path`, 'use NAME:/mount[:ro][:subdir=/path]');
    path = `${defaultRoot}/${volume}`;
  }
  if (subdir && !subdir.startsWith('/')) throw new CliError(`subdir must be absolute, got ${JSON.stringify(subdir)}`);
  return { path, mount: { volume, read_only: readOnly, subdir, ...(share ? { share } : {}), ...(fallback ? { share_fallback: fallback } : {}), ...(optional ? { required: false as const } : {}) } };
}

/** citty gives a string for one repeated flag and an array for several. */
export const repeated = (v: unknown): string[] =>
  (v === undefined ? [] : (Array.isArray(v) ? v : [v])).map(String).filter(Boolean);

/** Build the sandbox-create `volumes` map from repeated `-v` flags. */
export function volumeFlagsToMap(flags: string[], defaultRoot?: string): Record<string, unknown> | undefined {
  if (!flags.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const f of flags) {
    const { path, mount } = parseVolumeFlag(f, defaultRoot);
    if (out[path]) throw new CliError(`two volumes at ${path}`);
    out[path] = mount;
  }
  return out;
}

// ── output ──────────────────────────────────────────────────────────────────

const size = (n?: number | null) => {
  if (n === undefined || n === null) return '-';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${v} B` : `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
};
const when = (iso?: string | number | null) => (iso === undefined || iso === null ? '-' : new Date(iso).toISOString().replace('T', ' ').slice(0, 19));

const volumeLabel = (type?: string) =>
  type === 'sharedfs' || type === 'shared' ? 'Drive' : type === 'block' ? 'Disk' : type ?? 'Volume';

const VOL_COLS: Column[] = [
  { key: 'name' },
  { key: 'id' },
  { key: 'type', get: (r) => volumeLabel(r.type) },
  { key: 'size', get: (r) => size(r.logical_bytes) },
  { key: 'files', get: (r) => r.file_count ?? '-' },
  { key: 'limit', get: (r) => size(r.size_limit_bytes) },
  { key: 'mounts', get: (r) => r.live_mounts ?? 0 },
  { key: 'head', get: (r) => r.head_commit_id || '-' },
  { key: 'last commit', get: (r) => when(r.last_commit_at) },
];
const FILE_COLS: Column[] = [
  { key: 'type', get: (r) => (r.type === 'dir' ? paint.cyan('dir') : r.type) },
  { key: 'size', get: (r) => (r.type === 'dir' ? '-' : size(r.size)) },
  { key: 'modified', get: (r) => when(r.mtime) },
  { key: 'path' },
];
const COMMIT_COLS: Column[] = [
  { key: 'id' },
  { key: 'kind' },
  { key: 'when', get: (r) => when(r.created_at) },
  { key: 'author', get: (r) => `${r.author?.kind ?? '-'}${r.author?.id ? ':' + r.author.id : ''}` },
  { key: 'files', get: (r) => r.file_count ?? '-' },
  { key: 'overwrote', get: (r) => r.overwritten_count || '-' },
  { key: 'tags', get: (r) => (r.tags?.length ? paint.yellow(r.tags.join(',')) : '-') },
];
const MOUNT_COLS: Column[] = [
  { key: 'id' },
  { key: 'sandbox', get: (r) => r.sandbox_id },
  { key: 'path', get: (r) => r.mount_path },
  { key: 'mode', get: (r) => (r.read_only ? 'ro' : 'rw') },
  { key: 'subdir', get: (r) => r.subdir || '/' },
  { key: 'state', get: (r) => (r.unflushed ? paint.yellow(`${r.state} (unflushed)`) : r.state) },
  { key: 'dirty', get: (r) => size(r.dirty_bytes) },
  { key: 'commit', get: (r) => r.mounted_commit_id || '-' },
];

/** Under `-o json|yaml` a write command prints its result on stdout, so a
 *  script can capture the commit, fork or tag it made. Table mode prints
 *  nothing here: the ✓ line on stderr is the human answer. */
export function emit(ctx: Ctx, data: unknown): void {
  if (ctx.output !== 'table') render(data ?? null, ctx.output);
}

/** Print what a commit did: its outcome and every path it replaced or skipped. */
export function reportCommit(ctx: Ctx, what: string, r: CommitResult | null | undefined, extra?: Record<string, unknown>): void {
  emit(ctx, r || extra ? { ...(r ?? {}), ...(extra ?? {}) } : null);
  noteCommit(ctx, what, r);
}

/** The human half of reportCommit (stderr only). */
function noteCommit(ctx: Ctx, what: string, r: CommitResult | null | undefined): void {
  if (!r) return void note(ctx, paint.green('✓') + ` ${what}`);
  note(ctx, paint.green('✓') + ` ${what} → ${r.commit_id} (${r.outcome}${r.duration_ms !== undefined ? `, ${r.duration_ms} ms` : ''})`);
  const shown = r.overwritten?.length ?? 0;
  for (const o of r.overwritten ?? []) note(ctx, paint.yellow('  overwrote ') + `${termSafe(o.path)} ${paint.dim(`(${termSafe(o.reason)})`)}`);
  if ((r.overwritten_count ?? 0) > shown) note(ctx, paint.yellow(`  … and ${r.overwritten_count - shown} more`));
  for (const s of r.skipped ?? []) note(ctx, paint.dim('  skipped ') + `${termSafe(s.path)} ${paint.dim(`(${termSafe(s.reason)})`)}`);
}

/** Run an SDK call; a `volume_busy` also names every process holding the mount. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await viaSdk(fn);
  } catch (e: any) {
    const holders = e instanceof VolumeBusyError ? e.holders : (e?.code === 'volume_busy' ? e?.body?.holders : undefined);
    if (holders?.length) {
      process.stderr.write(paint.yellow('! ') + 'the mount is held open by:\n');
      for (const h of holders) process.stderr.write(`  pid ${h.pid} ${h.comm} (${h.kind}) ${h.path}\n`);
    }
    // A refused volume delete names the mounts holding it.
    const mounts = e?.code === 'volume_busy' ? e?.body?.mounts : undefined;
    if (Array.isArray(mounts) && mounts.length) {
      process.stderr.write(paint.yellow('! ') + 'mounted by:\n');
      for (const m of mounts) process.stderr.write(`  ${m.sandbox_id}:${m.mount_path}${m.read_only ? ' (ro)' : ''}  ${paint.dim(`pt vol detach ${m.sandbox_id}:${m.mount_path}`)}\n`);
    }
    throw e;
  }
}

/**
 * Ctrl-C during an upload aborts it, and the SDK cancels its plan so it holds
 * none of the org's upload slots; then exit 130. A second Ctrl-C quits at once.
 */
async function interruptible<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const onInt = () => {
    if (ctl.signal.aborted) process.exit(130);
    process.stderr.write('\n' + paint.yellow('! ') + 'interrupted: cancelling the upload (Ctrl-C again to quit now)\n');
    ctl.abort();
  };
  process.on('SIGINT', onInt);
  try {
    return await fn(ctl.signal);
  } catch (e) {
    if (ctl.signal.aborted) process.exit(130);
    throw e;
  } finally {
    process.off('SIGINT', onInt);
  }
}

const vol = (ctx: Ctx, name: string, create = false): Promise<Volume> =>
  call(() => (create ? sdk(ctx).volumes.open(name) : sdk(ctx).volumes.get(name)));

// ── lifecycle ───────────────────────────────────────────────────────────────

// ── a connected bucket ──────────────────────────────────────────────────────

const PROVIDERS = ['aws', 'r2', 'gcs', 'tigris', 'custom'] as const;
const SOURCE_ARGS = {
  bucket: { type: 'string', description: 'Start from this bucket: its objects are imported as files' },
  provider: { type: 'string', description: 'aws (default), r2, gcs, tigris or custom' },
  prefix: { type: 'string', description: 'Only keys under this prefix (default: the whole bucket)' },
  region: { type: 'string', description: 'Bucket region (aws; default us-east-1)' },
  endpoint: { type: 'string', description: 'https endpoint (r2: https://<account>.r2.cloudflarestorage.com; custom)' },
  'access-key-id': { type: 'string', description: 'Access key id (default: $AWS_ACCESS_KEY_ID)' },
  'secret-stdin': { type: 'boolean', description: 'Read the secret access key from stdin (default: $AWS_SECRET_ACCESS_KEY, else a hidden prompt)' },
} as const;

/**
 * The source flags as an SDK source. The secret never comes from a flag (it
 * would sit in shell history and the process list): stdin, the environment,
 * or a hidden prompt.
 */
async function sourceFromArgs(args: Record<string, unknown>): Promise<VolumeSourceInput> {
  const provider = String(args.provider ?? 'aws');
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw new CliError(`--provider must be one of ${PROVIDERS.join(', ')}`);
  const accessKeyId = String(args['access-key-id'] ?? process.env.AWS_ACCESS_KEY_ID ?? '');
  if (!accessKeyId) throw new CliError('an access key id is required', 'pass --access-key-id or set AWS_ACCESS_KEY_ID');
  let secretAccessKey = '';
  if (args['secret-stdin']) secretAccessKey = (await new Response(Readable.toWeb(process.stdin) as ReadableStream).text()).trim();
  else if (process.env.AWS_SECRET_ACCESS_KEY) secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  else if (process.stdin.isTTY) secretAccessKey = await promptHidden('Secret access key: ');
  if (!secretAccessKey) throw new CliError('a secret access key is required', 'pipe it with --secret-stdin or set AWS_SECRET_ACCESS_KEY');
  return {
    provider: provider as VolumeSourceInput['provider'], bucket: String(args.bucket ?? ''),
    ...(args.prefix !== undefined ? { prefix: String(args.prefix) } : {}),
    ...(args.region !== undefined ? { region: String(args.region) } : {}),
    ...(args.endpoint !== undefined ? { endpoint: String(args.endpoint) } : {}),
    accessKeyId, secretAccessKey,
  };
}

const SOURCE_COLS: Column[] = [
  { key: 'bucket', get: (r) => `${r.bucket}${r.prefix ? `/${r.prefix}` : ''}` },
  { key: 'provider' },
  { key: 'state' },
  { key: 'last import', get: (r) => when(r.last_import_at) },
  { key: 'last export', get: (r) => when(r.last_export_at) },
  { key: 'last run', get: (r) => (r.last_run ? `${r.last_run.direction} ${r.last_run.state}: ${r.last_run.copied} copied, ${r.last_run.conflicts} conflicts` : '-') },
];
const RUN_COLS: Column[] = [
  { key: 'id' }, { key: 'direction' }, { key: 'state' }, { key: 'copied' }, { key: 'unchanged' }, { key: 'skipped' }, { key: 'conflicts' },
  { key: 'started', get: (r) => when(r.started_at) }, { key: 'error', get: (r) => r.error?.message ?? '-' },
];

const sourceShow = defineCommand({
  meta: { name: 'show', description: "Show a volume's connected bucket and its last sync." },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    const s = await call(async () => (await vol(ctx, volumeArg(args.name))).source());
    if (!s) throw new CliError(`no bucket is connected to ${args.name}`, `pt vol source connect ${args.name} --bucket NAME`);
    render(s, ctx.output, ctx.output === 'table' ? SOURCE_COLS : undefined);
    if (ctx.output === 'table' && s.last_run?.problems.length) {
      process.stdout.write('\n' + s.last_run.problems.map((p) => `${termSafe(p.path)}  ${paint.dim(termSafe(p.reason))}`).join('\n') + '\n');
    }
  }, { resourceIds: false }),
});

const sourceConnect = defineCommand({
  meta: { name: 'connect', description: 'Connect a bucket to a volume (tested first) and import its objects.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' }, ...SOURCE_ARGS },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    const s = await call(async () => v.connectSource(await sourceFromArgs(args)));
    note(ctx, paint.green('✓') + ` connected ${s.bucket}; importing (pt vol source show ${v.name})`);
    emit(ctx, s);
  }, { resourceIds: false }),
});

const sourceTest = defineCommand({
  meta: { name: 'test', description: "Test a bucket's keys: with --bucket before connecting, else the connected one." },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: false, description: 'Volume name or id (connected bucket)' }, ...SOURCE_ARGS },
  run: handler(async (ctx, args) => {
    const r = await call(async () => (args.bucket
      ? sdk(ctx).volumes.testSource(await sourceFromArgs(args))
      : (await vol(ctx, volumeArg(args.name))).testSource()));
    note(ctx, paint.green('✓') + ` the keys can list the bucket (${r.objects_found}${r.more ? '+' : ''} objects seen)`);
    emit(ctx, r);
  }, { resourceIds: false }),
});

const sourceSync = defineCommand({
  meta: { name: 'sync', description: 'Copy changes now: bucket to volume (default) or, with --export, volume to bucket.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    export: { type: 'boolean', description: 'Copy changed files from the volume to the bucket' },
  },
  run: handler(async (ctx, args) => {
    const r = await call(async () => (await vol(ctx, volumeArg(args.name))).syncSource(args.export ? 'export' : 'import'));
    note(ctx, paint.green('✓') + ` ${r.direction} started (${r.id})`);
    emit(ctx, r);
  }, { resourceIds: false }),
});

const sourceRuns = defineCommand({
  meta: { name: 'runs', description: 'Recent sync runs of the connected bucket.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    render(await call(async () => (await vol(ctx, volumeArg(args.name))).sourceRuns()), ctx.output, RUN_COLS);
  }, { resourceIds: false }),
});

const sourceDisconnect = defineCommand({
  meta: { name: 'disconnect', description: 'Disconnect the bucket: syncing stops, the keys are forgotten, the files stay.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    await call(async () => (await vol(ctx, volumeArg(args.name))).disconnectSource());
    note(ctx, paint.green('✓') + ` disconnected the bucket from ${args.name}`);
    emit(ctx, { volume: args.name, disconnected: true });
  }, { resourceIds: false }),
});

const source = defineCommand({
  meta: { name: 'source', description: "A volume's connected bucket: show, connect, test, sync, runs, disconnect." },
  subCommands: { show: sourceShow, connect: sourceConnect, test: sourceTest, sync: sourceSync, runs: sourceRuns, disconnect: sourceDisconnect },
});

const create = defineCommand({
  meta: { name: 'create', description: 'Create a Drive or Disk, optionally starting from a bucket (--bucket).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name' },
    type: { type: 'string', description: 'sharedfs for a Drive (live filesystem) or block for a Disk (synced copies). Defaults to a Drive where available, otherwise a Disk.' },
    mode: { type: 'string', description: 'Deprecated alias for --type block (Disk).' },
    ...SOURCE_ARGS,
  },
  run: handler(async (ctx, args) => {
    const requested = args.type as string | undefined;
    if (requested !== undefined && requested !== 'sharedfs' && requested !== 'block') throw new CliError('--type must be sharedfs or block');
    if (args.mode !== undefined) {
      if (args.mode !== 'drive' && args.mode !== 'git') throw new CliError('Invalid --mode. Use --type block.');
      if (requested === 'sharedfs') throw new CliError('--mode cannot be combined with --type sharedfs');
    }
    const type = args.mode !== undefined ? 'block' : requested;
    const src = args.bucket ? await sourceFromArgs(args) : undefined;
    const v = await call(() => sdk(ctx).volumes.create(volumeArg(args.name), {
      ...(type ? { type } : {}), ...(src ? { source: src } : {}),
    }));
    note(ctx, paint.green('✓') + ` created ${volumeLabel(v.type)} ${v.name} (${v.id})${src ? `; importing ${src.bucket}` : ''}`);
    render(ctx.output === 'table' ? { ...v.data, type: volumeLabel(v.type) } : v.data, ctx.output);
  }, { resourceIds: false }),
});

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes.' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', description: 'Max rows (default: all)' },
    all: { type: 'boolean', description: 'Include temporary volumes' },
  },
  run: handler(async (ctx, args) => {
    const limit = args.limit ? Number(args.limit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new CliError('--limit must be a positive whole number');
    const rows: unknown[] = [];
    await call(async () => {
      for await (const v of sdk(ctx).volumes.list({ includeTemporary: !!args.all, limit: limit ? Math.min(limit, 200) : undefined })) {
        rows.push(v.data);
        if (limit && rows.length >= limit) break;
      }
    });
    if (ctx.output === 'table' && ctx.quiet) return void process.stdout.write(rows.map((r: any) => r.name).join('\n') + (rows.length ? '\n' : ''));
    render(rows, ctx.output, VOL_COLS);
  }),
});

const info = defineCommand({
  meta: { name: 'info', description: 'Show one volume, with its live mounts.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    if (ctx.output !== 'table') return render(v.data, ctx.output);
    render({ ...v.data, type: volumeLabel(v.type) }, ctx.output);
    if (v.liveMounts) {
      process.stdout.write('\n');
      render(await call(() => v.mounts()), ctx.output, MOUNT_COLS);
    }
  }, { resourceIds: false }),
});

const mounts = defineCommand({
  meta: { name: 'mounts', description: 'List the live mounts of a volume across every sandbox.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    render(await call(() => v.mounts()), ctx.output, MOUNT_COLS);
  }, { resourceIds: false }),
});

const del = defineCommand({
  meta: { name: 'delete', description: 'Delete a volume (refused while it is mounted).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    'missing-ok': { type: 'boolean', description: 'Succeed when the volume does not exist' },
  },
  run: handler(async (ctx, args) => {
    const name = volumeArg(args.name);
    await call(() => sdk(ctx).volumes.delete(name, { missingOk: !!args['missing-ok'] }));
    note(ctx, paint.green('✓') + ` deleted ${name}`);
    emit(ctx, { volume: name, deleted: true });
  }, { resourceIds: false }),
});

const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume. Mounts and handles keep working.' },
  args: {
    ...GLOBAL_ARGS,
    old: { type: 'positional', required: true, description: 'Current name or id' },
    new: { type: 'positional', required: true, description: 'New name' },
  },
  run: handler(async (ctx, args) => {
    const v = await call(() => sdk(ctx).volumes.rename(volumeArg(args.old), volumeArg(args.new)));
    note(ctx, paint.green('✓') + ` ${args.old} → ${v.name}`);
    emit(ctx, v.data);
  }, { resourceIds: false }),
});

const mode = defineCommand({
  meta: { name: 'mode', description: "Show a volume's sync_mode value: `pt vol mode NAME`. It is not a setting." },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    if (ctx.output !== 'table') return emit(ctx, { volume: v.name, sync_mode: v.syncMode });
    return void process.stdout.write(v.syncMode + '\n');
  }, { resourceIds: false }),
});

const limits = defineCommand({
  meta: { name: 'limits', description: "Show this organization's volume limits and usage." },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await call(() => sdk(ctx).volumes.limits()), ctx.output)),
});

// ── the S3 API ──────────────────────────────────────────────────────────────

const s3Credentials = defineCommand({
  meta: { name: 'credentials', description: 'S3 credentials: this key\'s own, or with a volume a scoped one (one bucket, a prefix, read or --write, expiring).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: false, description: 'Volume name or id: a scoped credential for that bucket only' },
    prefix: { type: 'string', description: 'Keys the scoped credential reaches start with this' },
    write: { type: 'boolean', description: 'Read-write (default: read-only)' },
    ttl: { type: 'string', description: 'Seconds until it expires (default 3600, at most 604800)' },
    'max-bytes': { type: 'string', description: 'The largest object it may write' },
    'content-types': { type: 'string', description: 'Comma-separated Content-Types it may write (image/*, application/pdf)' },
  },
  run: handler(async (ctx, args) => {
    const scoped = args.name !== undefined;
    if (!scoped && (args.prefix !== undefined || args.write || args.ttl !== undefined || args['max-bytes'] !== undefined || args['content-types'] !== undefined)) {
      throw new CliError('--prefix, --write, --ttl, --max-bytes and --content-types scope a credential to one volume', 'pt vol s3 credentials NAME --prefix uploads/');
    }
    const num = (v: string | undefined, what: string) => {
      if (v === undefined) return undefined;
      if (!/^\d+$/.test(v)) throw new CliError(`${what} is a whole number`);
      return Number(v);
    };
    const c = await call(() => sdk(ctx).volumes.s3Credentials(scoped ? {
      volume: volumeArg(args.name!), prefix: args.prefix, access: args.write ? 'read-write' : 'read', ttlSeconds: num(args.ttl, '--ttl'),
      maxObjectBytes: num(args['max-bytes'], '--max-bytes'),
      contentTypes: args['content-types']?.split(',').map((t: string) => t.trim()).filter(Boolean),
    } : undefined));
    render(c, ctx.output);
  }, { resourceIds: false }),
});

const s3Config = defineCommand({
  meta: { name: 'config', description: "Show a volume's S3 bucket configuration (CORS, lifecycle, upload limits), or replace it with --set FILE (- for stdin) or --clear." },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    set: { type: 'string', description: 'A JSON file: {"cors": [...], "lifecycle": [...], "upload": {...}}' },
    clear: { type: 'boolean', description: 'Remove the whole configuration' },
  },
  run: handler(async (ctx, args) => {
    const name = volumeArg(args.name);
    if (args.set !== undefined && args.clear) throw new CliError('--set and --clear are each other\'s opposite: give one');
    if (args.set === undefined && !args.clear) { emit(ctx, await call(() => sdk(ctx).volumes.s3Config(name))); return; }
    let cfg: any = null;
    if (args.set !== undefined) {
      const text = readFileSync(args.set === '-' ? 0 : args.set, 'utf8');
      try { cfg = JSON.parse(text); } catch { throw new CliError(`${args.set} is not JSON`); }
    }
    const out = await call(() => sdk(ctx).volumes.setS3Config(name, cfg));
    note(ctx, paint.green('✓') + ` ${name}: S3 configuration ${cfg ? 'replaced' : 'cleared'}`);
    emit(ctx, out);
  }, { resourceIds: false }),
});

const s3 = defineCommand({
  meta: { name: 's3', description: 'The volume S3 API (volumes are buckets): credentials, and a bucket\'s CORS, lifecycle and upload limits.' },
  subCommands: { credentials: s3Credentials, config: s3Config },
});

// ── files ───────────────────────────────────────────────────────────────────

const ls = defineCommand({
  meta: { name: 'ls', description: 'List a directory: `pt vol ls NAME:/dir`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'NAME:/dir (NAME alone is the root)' },
    recursive: { type: 'boolean', alias: 'r', description: 'Walk the whole tree' },
    at: { type: 'string', description: 'Read at a commit id or tag instead of head' },
  },
  run: handler(async (ctx, args) => {
    const t = String(args.target);
    const r = parseRemote(t) ?? (VOLUME_NAME.test(t) ? { volume: t, path: '/' } : remoteArg(t, 'dir'));
    const v = await vol(ctx, r.volume);
    const rows = await call(() => v.files.list(r.path, { recursive: !!args.recursive, at: args.at }));
    if (ctx.output === 'table' && ctx.quiet) return void process.stdout.write(rows.map((e) => e.path).join('\n') + (rows.length ? '\n' : ''));
    render(rows, ctx.output, FILE_COLS);
  }, { resourceIds: false }),
});

const cat = defineCommand({
  meta: { name: 'cat', description: 'Print a file to stdout: `pt vol cat NAME:/f`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'NAME:/file' },
    at: { type: 'string', description: 'Read at a commit id or tag instead of head' },
  },
  run: handler(async (ctx, args) => {
    const r = remoteArg(args.target, 'file');
    const v = await vol(ctx, r.volume);
    const body = await call(() => v.files.read(r.path, { at: args.at }));
    await pipeline(Readable.fromWeb(body as any), process.stdout);
  }, { resourceIds: false }),
});

const stat = defineCommand({
  meta: { name: 'stat', description: 'Show one path: type, size, mode, mtime, commit: `pt vol stat NAME:/path`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'NAME:/path' },
    at: { type: 'string', description: 'Read at a commit id or tag instead of head' },
  },
  run: handler(async (ctx, args) => {
    const r = remoteArg(args.target);
    const v = await vol(ctx, r.volume);
    const st = await call(() => v.files.stat(r.path, { at: args.at }));
    if (ctx.output !== 'table') return render(st, ctx.output);
    render({ ...st, mode: '0' + (st.mode & 0o7777).toString(8), mtime: when(st.mtime) }, ctx.output);
  }, { resourceIds: false }),
});

const du = defineCommand({
  meta: { name: 'du', description: 'Show a folder\'s size and whether a sub_path mount of it fits the folder-mount cap: `pt vol du NAME:/folder`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'NAME or NAME:/folder' },
    at: { type: 'string', description: 'Read at a commit id or tag instead of head' },
  },
  run: handler(async (ctx, args) => {
    const r = remoteArg(String(args.target).includes(':') ? args.target : `${args.target}:/`);
    const v = await vol(ctx, r.volume);
    render(await call(() => v.files.usage(r.path, { at: args.at })), ctx.output);
  }, { resourceIds: false }),
});

const notFound = (e: unknown) => e instanceof NotFoundError || (e as any)?.status === 404;

/** Stat a volume path, or null when it does not exist. */
async function statOrNull(v: Volume, path: string) {
  try { return await viaSdk(() => v.files.stat(path)); } catch (e) { if (notFound(e)) return null; throw e; }
}

/**
 * scp rule on the volume side: a destination that ends in `/`, is the root,
 * or is an existing directory receives the source under its own name.
 * Anything else is the destination path itself.
 */
export async function remoteTarget(v: Volume, dst: string, srcBase: string): Promise<string> {
  if (dst === '/' || dst.endsWith('/')) return posix.join(dst, srcBase);
  return (await statOrNull(v, dst))?.type === 'dir' ? posix.join(dst, srcBase) : dst;
}

/** Local entries a tree upload leaves out (symlinks, sockets, fifos, devices). */
function unsupportedLocal(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function warnSkipped(what: string, paths: string[]): void {
  if (!paths.length) return;
  process.stderr.write(paint.yellow('! ') + `skipped ${paths.length} ${what} (only regular files and directories are copied):\n`);
  for (const p of paths.slice(0, 10)) process.stderr.write(`  ${p}\n`);
  if (paths.length > 10) process.stderr.write(`  … and ${paths.length - 10} more\n`);
}

/** Download one file; keeps its permission bits and modification time. */
async function download(v: Volume, path: string, out: string, at?: string, meta?: { mode: number; mtime: number }): Promise<number> {
  const [body, st] = await Promise.all([
    call(() => v.files.read(path, { at })),
    meta ? Promise.resolve(meta) : call(() => v.files.stat(path, { at })),
  ]);
  mkdirSync(dirname(out), { recursive: true });
  let n = 0;
  const counted = Readable.fromWeb(body as any).on('data', (c: Buffer) => { n += c.length; });
  await pipeline(counted, createWriteStream(out));
  keepMeta(out, st);
  return n;
}

function keepMeta(out: string, st: { mode?: number; mtime?: number }): void {
  try { if (st.mode) chmodSync(out, st.mode & 0o777); } catch { /* best effort, like cp -p */ }
  try { if (st.mtime) utimesSync(out, new Date(), new Date(st.mtime)); } catch { /* best effort */ }
}

async function pool<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

/** Download a volume subtree into `localDir`, a few files at a time, at one commit. */
async function downloadTree(v: Volume, root: string, localDir: string, at?: string): Promise<{ files: number; bytes: number; skipped: string[] }> {
  const entries = await call(() => v.files.list(root, { recursive: true, at }));
  mkdirSync(localDir, { recursive: true });
  const files: Array<[VolumeFileEntry, string]> = [];
  const dirs: Array<[VolumeFileEntry, string]> = [];
  const skipped: string[] = [];
  for (const e of entries) {
    const rel = posix.relative(root, e.path);
    // Only a `..` SEGMENT leaves the tree; `..env` is an ordinary name.
    if (!rel || posix.isAbsolute(rel) || rel.split('/').includes('..')) continue;
    const out = join(localDir, ...rel.split('/'));
    if (e.type === 'dir') { mkdirSync(out, { recursive: true }); dirs.push([e, out]); }
    else if (e.type === 'file') files.push([e, out]);
    else skipped.push(e.path);
  }
  let bytes = 0;
  // Mode comes from a stat per file (the listing has no mode); it rides along with the read.
  await pool(files, DOWNLOAD_CONCURRENCY, async ([e, out]) => { const n = await download(v, e.path, out, at); bytes += n; });
  for (const [e, out] of dirs.reverse()) keepMeta(out, { mtime: e.mtime });
  return { files: files.length, bytes, skipped };
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
/** scp rule: a destination ending in `/` (or an existing local dir) receives the source's basename. */
const intoDir = (dst: string, srcBase: string, dstIsDir: boolean) =>
  (dst.endsWith('/') || dstIsDir) ? posix.join(dst, srcBase) : dst;

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy files: local → NAME:/path (upload), NAME:/path → local (download), or NAME:/a → NAME:/b. A destination that is a directory (or ends in /) receives the source under its own name.' },
  args: {
    ...GLOBAL_ARGS,
    src: { type: 'positional', required: true, description: 'Source: a local path, `-` (stdin), or NAME:/path' },
    dst: { type: 'positional', required: true, description: 'Destination: a local path, `-` (stdout), or NAME:/path' },
    recursive: { type: 'boolean', alias: 'r', description: 'Copy directories' },
    overwrite: { type: 'boolean', description: 'Replace existing files on the volume (refused by default)' },
    at: { type: 'string', description: 'Read the source at a commit id or tag' },
  },
  run: handler(async (ctx, args) => {
    const stdio = (v: unknown) => (v === STDIO_OPERAND || v === '-' ? '-' : String(v));
    const src = stdio(args.src), dst = stdio(args.dst);
    const s = parseRemote(src), d = parseRemote(dst);
    const recursive = !!args.recursive, overwrite = !!args.overwrite;

    if (!s && !d) throw new CliError('neither side is a volume', 'write the volume side as NAME:/path');

    // Server-side copy inside one volume: no bytes leave the gateway.
    if (s && d && s.volume === d.volume) {
      if (args.at) throw new CliError('--at is not supported for a copy inside one volume', 'download at the commit, then upload');
      const v = await vol(ctx, s.volume);
      const target = await remoteTarget(v, d.path, posix.basename(s.path));
      const r = await call(() => v.files.copy(s.path, target, { recursive, overwrite }));
      return reportCommit(ctx, `${src} → ${d.volume}:${target}`, r, { src: s.path, dst: target });
    }

    // Across volumes: stage through a temp dir so large trees stream to disk.
    if (s && d) {
      const from = await vol(ctx, s.volume);
      const to = await vol(ctx, d.volume, true);
      const stage = mkdtempSync(join(tmpdir(), 'pt-vol-'));
      try {
        const st = await call(() => from.files.stat(s.path, { at: args.at }));
        if (st.type === 'dir') {
          if (!recursive) throw new CliError(`${src} is a directory`, 'pass -r');
          const got = await downloadTree(from, s.path, stage, st.commit_id);
          warnSkipped('symlinks or special files', got.skipped);
          const target = await remoteTarget(to, d.path, posix.basename(s.path) || s.volume);
          const r = await interruptible((signal) => call(() => to.files.upload((up) => { up.dir(stage, target); }, { overwrite, signal })));
          return reportCommit(ctx, `${src} → ${d.volume}:${target} (${r.files} files, ${size(r.uploaded_bytes)} sent)`, r, { dst: target });
        }
        if (st.type !== 'file') throw new CliError(`${src} is a ${st.type}; only files and directories are copied`);
        const local = join(stage, 'f');
        await download(from, s.path, local, st.commit_id, st);
        const target = await remoteTarget(to, d.path, posix.basename(s.path));
        const r = await interruptible((signal) => call(() => to.files.upload((up) => { up.file(local, target); }, { overwrite, signal })));
        return reportCommit(ctx, `${src} → ${d.volume}:${target}`, r, { dst: target });
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }

    // Upload.
    if (d) {
      const v = await vol(ctx, d.volume, true);
      if (src === '-') {
        // stdin has no name to put inside a directory.
        if (d.path === '/' || d.path.endsWith('/') || (await statOrNull(v, d.path))?.type === 'dir') {
          throw new CliError(`${dst} is a directory; stdin needs a file name`, `e.g. ${d.volume}:${posix.join(d.path, 'stdin.txt')}`);
        }
        const bytes = new Uint8Array(readFileSync(0));
        const r = await interruptible((signal) => call(() => v.files.write(d.path, bytes, { overwrite, signal })));
        return reportCommit(ctx, `stdin → ${dst} (${size(bytes.byteLength)})`, r);
      }
      if (!existsSync(src)) throw new CliError(`${src}: no such file or directory`);
      if (isDir(src)) {
        if (!recursive) throw new CliError(`${src} is a directory`, 'pass -r');
        const target = await remoteTarget(v, d.path, basename(src.replace(/\/+$/, '')));
        warnSkipped('symlinks or special files', unsupportedLocal(src));
        const sp = spinner(`uploading ${src}`);
        const r = await interruptible((signal) => call(() => v.files.upload((up) => { up.dir(src, target); }, { overwrite, signal }))).finally(() => sp.stop());
        return reportCommit(ctx, `${src} → ${d.volume}:${target} (${r.files} files, ${size(r.uploaded_bytes)} sent, ${r.commits.length} commit${r.commits.length === 1 ? '' : 's'})`, r, { dst: target });
      }
      if (!statSync(src).isFile()) throw new CliError(`${src} is not a regular file`);
      const target = await remoteTarget(v, d.path, basename(src));
      const bytesOnDisk = statSync(src).size;
      if (bytesOnDisk > MAX_PUT) {
        const sp = spinner(`uploading ${src}`);
        const r = await interruptible((signal) => call(() => v.files.upload((up) => { up.file(src, target); }, { overwrite, signal }))).finally(() => sp.stop());
        return reportCommit(ctx, `${src} → ${d.volume}:${target} (${size(bytesOnDisk)}, ${size(r.uploaded_bytes)} sent)`, r, { dst: target });
      }
      const r = await interruptible((signal) => call(() => v.files.write(target, new Uint8Array(readFileSync(src)), { overwrite, mode: statSync(src).mode & 0o7777, signal })));
      return reportCommit(ctx, `${src} → ${d.volume}:${target} (${size(bytesOnDisk)})`, r, { dst: target });
    }

    // Download.
    const v = await vol(ctx, s!.volume);
    if (dst === '-') {
      const body = await call(() => v.files.read(s!.path, { at: args.at }));
      return void await pipeline(Readable.fromWeb(body as any), process.stdout);
    }
    const st = await call(() => v.files.stat(s!.path, { at: args.at }));
    if (st.type === 'dir') {
      if (!recursive) throw new CliError(`${src} is a directory`, 'pass -r');
      const out = (dst.endsWith('/') || isDir(dst)) ? join(dst, posix.basename(s!.path) || s!.volume) : dst;
      // Every file comes from the commit the stat saw, even while others write.
      const r = await downloadTree(v, s!.path, out, st.commit_id);
      warnSkipped('symlinks or special files', r.skipped);
      note(ctx, paint.green('✓') + ` ${src} → ${out} (${r.files} files, ${size(r.bytes)})`);
      return emit(ctx, { src, dst: out, files: r.files, bytes: r.bytes, commit_id: st.commit_id, skipped: r.skipped });
    }
    if (st.type !== 'file') throw new CliError(`${src} is a ${st.type}; only files and directories are copied`);
    const out = intoDir(dst, posix.basename(s!.path), isDir(dst));
    const n = await download(v, s!.path, out, st.commit_id, st);
    note(ctx, paint.green('✓') + ` ${src} → ${out} (${size(n)})`);
    emit(ctx, { src, dst: out, files: 1, bytes: n, commit_id: st.commit_id });
  }, { resourceIds: false }),
});

const mv = defineCommand({
  meta: { name: 'mv', description: 'Move or rename a path inside one volume: `pt vol mv NAME:/a NAME:/b`. An existing directory (or a path ending in /) receives the source under its own name.' },
  args: {
    ...GLOBAL_ARGS,
    src: { type: 'positional', required: true },
    dst: { type: 'positional', required: true, description: 'NAME:/path, or just /path in the same volume' },
    overwrite: { type: 'boolean', description: 'Replace an existing destination' },
  },
  run: handler(async (ctx, args) => {
    const s = remoteArg(args.src);
    const dstRaw = String(args.dst);
    const d = dstRaw.startsWith('/') ? { volume: s.volume, path: posix.normalize(dstRaw) } : remoteArg(dstRaw);
    if (d.volume !== s.volume) throw new CliError('mv works inside one volume', 'use `pt vol cp` then `pt vol rm` across volumes');
    const v = await vol(ctx, s.volume);
    const target = await remoteTarget(v, d.path, posix.basename(s.path));
    reportCommit(ctx, `${s.volume}:${s.path} → ${target}`, await call(() => v.files.move(s.path, target, { overwrite: !!args.overwrite })), { src: s.path, dst: target });
  }, { resourceIds: false }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Remove a path from a volume: `pt vol rm [-r] NAME:/path`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'NAME:/path' },
    recursive: { type: 'boolean', alias: 'r', description: 'Remove a directory and everything under it' },
  },
  run: handler(async (ctx, args) => {
    const r = remoteArg(args.target);
    if (r.path === '/' && args.recursive) throw new CliError('refusing to remove the volume root', `delete the volume instead: pt vol delete ${r.volume}`);
    const v = await vol(ctx, r.volume);
    reportCommit(ctx, `removed ${r.volume}:${r.path}`, await call(() => v.files.remove(r.path, { recursive: !!args.recursive })));
  }, { resourceIds: false }),
});

// ── versions ────────────────────────────────────────────────────────────────

const log = defineCommand({
  meta: { name: 'log', description: 'Show commit history, newest first.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    limit: { type: 'string', description: 'Max commits (default 20)' },
    before: { type: 'string', description: 'Page cursor from a previous listing' },
    side: { type: 'boolean', description: 'Include commits that were merged rather than landing on head' },
  },
  run: handler(async (ctx, args) => {
    const limit = args.limit === undefined ? 20 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new CliError('--limit must be a whole number from 1 to 200');
    const before = args.before === undefined ? undefined : String(args.before);
    if (before !== undefined && !COMMIT_ID.test(before)) throw new CliError(`--before must be a commit id (vc_…), got ${JSON.stringify(before)}`, 'use the cursor a previous `pt vol log` printed');
    const v = await vol(ctx, volumeArg(args.name));
    const page = await call(() => v.history({ limit, before, includeSide: !!args.side }));
    // An unknown cursor pages to nothing; say so rather than print "(none)".
    if (before && !page.commits.length) await call(() => v.getCommit(before));
    if (ctx.output !== 'table') return render({ commits: page.commits, next_cursor: page.nextCursor }, ctx.output);
    render(page.commits, ctx.output, COMMIT_COLS);
    if (page.nextCursor) note(ctx, paint.dim(`more: pt vol log ${args.name} --before ${page.nextCursor}`));
  }, { resourceIds: false }),
});

const DIFF_MARK: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
const diffSize = (c: { before: { size: number } | null; after: { size: number } | null }) =>
  c.before && c.after ? (c.before.size === c.after.size ? String(c.after.size) : `${c.before.size} → ${c.after.size}`)
    : String((c.after ?? c.before)?.size ?? 0);

const diff = defineCommand({
  meta: { name: 'diff', description: 'Show the files changed between two commits: `pt vol diff NAME [FROM] [TO]` (default: what head changed).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    from: { type: 'positional', required: false, description: 'Commit id or tag (default: the parent of TO)' },
    to: { type: 'positional', required: false, description: 'Commit id or tag (default head)' },
    path: { type: 'string', description: 'Only changes under this directory' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    const opts = { from: args.from ? String(args.from) : undefined, to: args.to ? String(args.to) : undefined, path: args.path ? String(args.path) : undefined };
    const first = await call(() => v.diffPage(opts));
    const changes = [...first.changes];
    for (let cursor = first.nextCursor; cursor;) {
      const page = await call(() => v.diffPage({ ...opts, cursor: cursor! }));
      changes.push(...page.changes);
      cursor = page.nextCursor;
    }
    if (ctx.output !== 'table') return render({ from_commit_id: first.fromCommitId, to_commit_id: first.toCommitId, changes }, ctx.output);
    note(ctx, paint.dim(`${first.fromCommitId} → ${first.toCommitId}`));
    render(changes, ctx.output, [
      { key: 'status', header: '', get: (c) => DIFF_MARK[c.status] ?? c.status },
      { key: 'path', get: (c) => c.old_path ? `${c.old_path} → ${c.path}` : c.path },
      { key: 'type' },
      { key: 'size', get: diffSize },
    ]);
  }, { resourceIds: false }),
});

const tag = defineCommand({
  meta: { name: 'tag', description: 'Tag a commit (default head): `pt vol tag NAME TAG [REF]`. --delete removes the tag; no TAG lists them.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    tag: { type: 'positional', required: false, description: 'Tag name' },
    ref: { type: 'positional', required: false, description: 'Commit id or tag (default head)' },
    delete: { type: 'boolean', alias: 'd', description: 'Remove the tag' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    if (!args.tag) return render(await call(() => v.tags()), ctx.output, [{ key: 'name' }, { key: 'commit_id', header: 'commit' }, { key: 'created', get: (r) => when(r.created_at) }]);
    if (args.delete) {
      await call(() => v.untag(String(args.tag)));
      note(ctx, paint.green('✓') + ` removed tag ${args.tag}`);
      return emit(ctx, { tag: String(args.tag), deleted: true });
    }
    const t = await call(() => v.tag(String(args.tag), args.ref ? String(args.ref) : undefined));
    note(ctx, paint.green('✓') + ` ${t.name} → ${t.commit_id}`);
    emit(ctx, t);
  }, { resourceIds: false }),
});

const restore = defineCommand({
  meta: { name: 'restore', description: 'Make a commit or tag the head again (as a new commit; nothing is lost).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    ref: { type: 'positional', required: true, description: 'Commit id or tag' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    const c = await call(() => v.restore(String(args.ref)));
    note(ctx, paint.green('✓') + ` ${v.name} head → ${c.id} (restored ${args.ref})`);
    note(ctx, paint.dim(v.syncMode === 'drive'
      ? '  running mounts pick it up on their own within a few seconds'
      : '  running mounts see it after `pt vol pull` inside the sandbox'));
    emit(ctx, c);
  }, { resourceIds: false }),
});

const convert = defineCommand({
  meta: { name: 'convert', description: `Convert a volume, live and in place (same name, id and mount paths): ${VOLUME_CONVERT_TARGETS.join(' or ')}. Without a target: show the latest conversion.` },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    to: { type: 'positional', required: false, description: `Target: shared (Drive) | block (Disk)` },
    'dry-run': { type: 'boolean', description: 'Run the checks only; start nothing' },
    wait: { type: 'boolean', description: 'Wait until the move ends and print its outcome' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    if (!args.to) return emitRun(ctx, v.name, await call(() => v.conversion()));
    const to = String(args.to) as VolumeConvertTarget;
    if (!(VOLUME_CONVERT_TARGETS as readonly string[]).includes(to)) throw new CliError(`target must be ${VOLUME_CONVERT_TARGETS.join(' or ')}`, `got "${to}"`);
    if (args['dry-run']) {
      const r = await call(() => v.convert(to, { dryRun: true }));
      note(ctx, paint.green('✓') + ` ${v.name} can be converted to ${volumeLabel(to)} (nothing started)`);
      return emit(ctx, r);
    }
    let run = await call(() => v.convert(to));
    note(ctx, paint.green('✓') + ` converting ${v.name} to ${volumeLabel(to)} (${run.id})`);
    if (!args.wait) {
      note(ctx, paint.dim(`  follow it with \`pt vol convert ${v.name}\``));
      return emit(ctx, run);
    }
    const until = Date.now() + 6 * 60 * 60_000;
    while (run.state === 'running' && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      run = await call(() => v.conversion());
    }
    emitRun(ctx, v.name, run);
    if (run.state !== 'done' || (run.result !== 'converted' && run.result !== 'already')) process.exitCode = 1;
  }, { resourceIds: false }),
});

function emitRun(ctx: Ctx, name: string, r: VolumeConvertRun) {
  const how = r.state === 'none' ? 'never converted'
    : r.state === 'running' ? `converting to ${volumeLabel(r.to)}`
    : r.state === 'interrupted' ? `conversion interrupted; run \`pt vol convert ${name} ${r.to}\` again to resume`
    : r.result === 'converted' || r.result === 'already' ? `${volumeLabel(r.to ?? r.type)}${r.live_mounts ? ` (${r.live_mounts} running sandbox${r.live_mounts === 1 ? '' : 'es'} switched, writes paused ${r.pause_ms ?? 0} ms)` : ''}`
    : `not converted: ${r.result}${r.step ? ` at ${r.step}` : ''}`;
  note(ctx, `${name}: ${how}${r.detail && r.result !== 'converted' ? paint.dim(`\n  ${termLines(r.detail)}`) : ''}`);
  emit(ctx, r);
}

const fork = defineCommand({
  meta: { name: 'fork', description: 'Create a new volume from a commit (default head). No bytes are copied.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Source volume name or id' },
    new: { type: 'positional', required: true, description: 'Name of the new volume' },
    at: { type: 'string', description: 'Commit id or tag (default head)' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    const f = await call(() => v.fork(volumeArg(args.new), { at: args.at }));
    note(ctx, paint.green('✓') + ` forked ${v.name}${args.at ? `@${args.at}` : ''} → ${f.name} (${f.id})`);
    emit(ctx, f.data);
  }, { resourceIds: false }),
});

// ── in-sandbox commit / pull ────────────────────────────────────────────────

const SANDBOX_MOUNT = /^(sbx_[A-Za-z0-9_-]+):(\/.*)$/;

/** A handle for the mount at `mountPath`, addressed by its vm_ id: a path is a
 *  percent-encoded URL segment, which the API refuses from a scoped key. */
export async function mountHandle(sbx: Sandbox, mountPath: string) {
  const want = mountPath.replace(/\/+$/, '') || '/';
  const m = (await sbx.volumes.list()).find((x) => x.mount_path === want);
  return sbx.volumes.get(m?.id ?? mountPath);
}

/** Inside a sandbox, hand off to the guest helper; it prints and sets the exit code. */
function delegateToGuest(op: 'commit' | 'pull' | 'status', path: string): never {
  const r = spawnSync('pt-vol', [op, path], { stdio: 'inherit' });
  if (r.error) {
    throw new CliError(`pt-vol is not available in this sandbox (${(r.error as Error).message})`,
      "the sandbox's in-VM agent predates volumes; rebuild the template");
  }
  process.exit(r.status ?? 1);
}

function mountOp(op: 'commit' | 'pull' | 'status', description: string) {
  return defineCommand({
    meta: { name: op, description },
    args: {
      ...GLOBAL_ARGS,
      path: { type: 'positional', required: true, description: 'Mount path inside the sandbox (e.g. /data), or SANDBOX_ID:/data from outside' },
    },
    run: async (c: { args: any }) => {
      const path = String(c.args.path);
      const outside = SANDBOX_MOUNT.exec(path);
      if (!outside) {
        if (!existsSync(IN_SANDBOX_MARKER)) {
          throw new CliError(`pt vol ${op} ${path} only works inside a sandbox`,
            `from outside, name the sandbox: pt vol ${op} <sandbox-id>:${path.startsWith('/') ? path : '/data'}`);
        }
        delegateToGuest(op, path);
      }
      return handler(async (ctx) => {
        const [, rawId, mountPath] = outside;
        const handle = await call(() => mountHandle(new Sandbox(sdk(ctx), resourceIdSegment(rawId, 'sandbox id')), mountPath));
        if (op === 'status') return render(await call(() => handle.info()), ctx.output);
        if (op === 'commit') return reportCommit(ctx, `committed ${path}`, await call(() => handle.commit()));
        const r = await call(() => handle.pull());
        noteCommit(ctx, `pulled ${path} → ${r.mounted_commit_id} (generation ${r.generation})`, r.commit);
        emit(ctx, r);
      }, { resourceIds: false })(c);
    },
  });
}

// ── publish and wait: hand a volume's state from one sandbox to another ─────

const publish = defineCommand({
  meta: { name: 'publish', description: 'Commit every read/write mount of a volume (or --mount) and print the commit a reader waits for.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    mount: { type: 'string', description: 'Only this mount (vm_ id)' },
  },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    const r = await call(() => v.commit({ mountId: args.mount ? String(args.mount) : undefined }));
    note(ctx, paint.green('✓') + ` published ${v.name}: ${r.commit_id} (${r.commits.length} mount${r.commits.length === 1 ? '' : 's'} committed)`);
    if (ctx.output === 'table') process.stdout.write(`${r.commit_id}\n`);
    else emit(ctx, r);
  }, { resourceIds: false }),
});

const wait = defineCommand({
  meta: { name: 'wait', description: 'Wait until a mount (or every mount) of a volume shows a commit: `pt vol wait NAME COMMIT`, or `pt vol wait COMMIT [path]` inside a sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id (inside a sandbox: the commit id)' },
    commit: { type: 'positional', required: false, description: 'Commit id from `pt vol publish` (inside a sandbox: the mount path)' },
    mount: { type: 'string', description: 'Only this mount (vm_ id)' },
    timeout: { type: 'string', description: 'Seconds to wait (default 60)' },
  },
  run: async (c: { args: any }) => {
    const first = String(c.args.name);
    if (/^vc_/.test(first) && existsSync(IN_SANDBOX_MARKER)) {
      const r = spawnSync('pt-vol', ['wait', ...(c.args.timeout ? ['--timeout', String(c.args.timeout)] : []), first, ...(c.args.commit ? [String(c.args.commit)] : [])], { stdio: 'inherit' });
      if (r.error) throw new CliError(`pt-vol is not available in this sandbox (${(r.error as Error).message})`, "the sandbox's in-VM agent predates volumes; rebuild the template");
      process.exit(r.status ?? 1);
    }
    return handler(async (ctx) => {
      if (!c.args.commit) throw new CliError('expected a volume and a commit id', 'pt vol wait NAME vc_…');
      const timeout = c.args.timeout == null ? 60 : Number(c.args.timeout);
      if (!Number.isFinite(timeout) || timeout < 0) throw new CliError('--timeout is a number of seconds');
      const v = await vol(ctx, volumeArg(first));
      const r = await call(() => v.waitFor(String(c.args.commit), { mountId: c.args.mount ? String(c.args.mount) : undefined, timeout }));
      note(ctx, paint.green('✓') + ` ${r.commit_id} applied on ${r.mounts.length} mount${r.mounts.length === 1 ? '' : 's'}`);
      emit(ctx, r);
    }, { resourceIds: false })(c);
  },
});

const attach = defineCommand({
  meta: { name: 'attach', description: 'Mount a volume into a running sandbox: `pt vol attach SANDBOX_ID NAME:/mount[:ro][:subdir=/path]`.' },
  args: {
    ...GLOBAL_ARGS,
    sandbox: { type: 'positional', required: true, description: 'Sandbox id' },
    spec: { type: 'positional', required: true, description: 'NAME:/mount[:ro][:subdir=/path]' },
  },
  run: handler(async (ctx, args) => {
    const id = resourceIdSegment(args.sandbox, 'sandbox id');
    const { path, mount } = parseVolumeFlag(String(args.spec));
    let spec = new VolumeMountSpec(mount.volume);
    if (mount.subdir) spec = spec.subdir(mount.subdir);
    if (mount.read_only) spec = spec.readOnly();
    if (mount.share) spec = spec.share(mount.share, mount.share_fallback);
    const m = await call(() => new Sandbox(sdk(ctx), id).volumes.attach(path, spec, mount.share_fallback && !mount.share ? { shareFallback: mount.share_fallback } : undefined));
    note(ctx, paint.green('✓') + ` ${mount.volume} → ${id}:${m.mount_path} (${m.state}${mount.read_only ? ', read-only' : ''})`);
    if (m.state === 'pending') note(ctx, paint.dim(`  still mounting; check with pt vol status ${id}:${m.mount_path}`));
    emit(ctx, m);
  }, { resourceIds: false }),
});

const detach = defineCommand({
  meta: { name: 'detach', description: 'Unmount a volume from a running sandbox (commits first): `pt vol detach SANDBOX_ID:/mount`.' },
  args: {
    ...GLOBAL_ARGS,
    target: { type: 'positional', required: true, description: 'SANDBOX_ID:/mount' },
    commit: { type: 'boolean', default: true, description: 'Commit pending changes first (--no-commit discards them)' },
  },
  run: handler(async (ctx, args) => {
    const t = SANDBOX_MOUNT.exec(String(args.target));
    if (!t) throw new CliError(`expected SANDBOX_ID:/mount, got ${JSON.stringify(String(args.target))}`, 'e.g. sbx_…:/data');
    const [, rawId, mountPath] = t;
    const handle = await call(() => mountHandle(new Sandbox(sdk(ctx), resourceIdSegment(rawId, 'sandbox id')), mountPath));
    const r = await call(() => handle.detach({ commit: args.commit !== false }));
    noteCommit(ctx, `detached ${args.target}`, r.commit);
    emit(ctx, { detached: String(args.target), ...r });
  }, { resourceIds: false }),
});

export const volumeCommand = defineCommand({
  meta: { name: 'vol', description: 'Volumes: named, versioned filesystems you mount into sandboxes, onto your own machine (pt vol mount), or reach directly.' },
  subCommands: {
    create, list, info, mounts, delete: del, rename, mode, limits, source, s3,
    ls, cat, stat, du, cp, mv, rm,
    attach, detach, publish, wait,
    ...mountCommands,
    log, diff, tag, restore, fork, convert,
    commit: mountOp('commit', 'Commit a mount now and wait until durable (inside a sandbox).'),
    pull: mountOp('pull', 'Commit, then switch a mount to the latest head (inside a sandbox).'),
    status: mountOp('status', "Show a mount's state and dirty bytes (inside a sandbox)."),
  },
});
