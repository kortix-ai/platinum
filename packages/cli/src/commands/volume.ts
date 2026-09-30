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
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Sandbox, VolumeBusyError, type Volume, type CommitResult } from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, sdk, spinner, viaSdk, resourceIdSegment } from '../util';
import { render, paint, type Column } from '../output';
import { CliError, type Ctx } from '../context';

const VOLUME_NAME = /^(vol_[0-9A-HJKMNP-TV-Z]{26}|[A-Za-z0-9][A-Za-z0-9._-]{0,62})$/;
// NAME:/path. A local path that happens to look like this is written ./NAME:/path.
const REMOTE = /^(vol_[0-9A-HJKMNP-TV-Z]{26}|[A-Za-z0-9][A-Za-z0-9._-]{0,62}):(\/.*)?$/;
// Files above this go through the upload protocol (1 MiB blocks, each
// retried, paced to the link) rather than one PUT that has to finish inside
// the edge's ~100 s origin timeout. Same as the SDK's VOLUME_MAX_PUT_BYTES.
const MAX_PUT = 8 * 1_048_576;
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
  if (!VOLUME_NAME.test(v)) throw new CliError(`invalid volume name ${JSON.stringify(v)}`, 'names are 1-63 of [A-Za-z0-9._-], starting with a letter or digit');
  return v;
}

/** A volume flag on `pt sandbox create -v` / `pt shell -v`:
 *  `NAME[:/mount][:ro][:subdir=/x]`. Without a mount path it lands at `defaultRoot/NAME`. */
export function parseVolumeFlag(spec: string, defaultRoot?: string): { path: string; mount: { volume: string; read_only: boolean; subdir: string } } {
  const parts = String(spec).split(':');
  const volume = volumeArg(parts.shift());
  let path = '';
  let readOnly = false;
  let subdir = '';
  for (const p of parts) {
    if (p.startsWith('/') && !path) path = p;
    else if (p === 'ro') readOnly = true;
    else if (p === 'rw') readOnly = false;
    else if (p.startsWith('subdir=')) subdir = p.slice('subdir='.length);
    else throw new CliError(`invalid volume flag ${JSON.stringify(spec)}`, 'use NAME:/mount[:ro][:subdir=/path]');
  }
  if (!path) {
    if (!defaultRoot) throw new CliError(`volume flag ${JSON.stringify(spec)} needs a mount path`, 'use NAME:/mount[:ro][:subdir=/path]');
    path = `${defaultRoot}/${volume}`;
  }
  if (subdir && !subdir.startsWith('/')) throw new CliError(`subdir must be absolute, got ${JSON.stringify(subdir)}`);
  return { path, mount: { volume, read_only: readOnly, subdir } };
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

const VOL_COLS: Column[] = [
  { key: 'name' },
  { key: 'id' },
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

/** Print what a commit did: its outcome and every path it replaced or skipped. */
export function reportCommit(ctx: Ctx, what: string, r: CommitResult | null | undefined): void {
  if (!r) return void note(ctx, paint.green('✓') + ` ${what}`);
  note(ctx, paint.green('✓') + ` ${what} → ${r.commit_id} (${r.outcome}${r.duration_ms !== undefined ? `, ${r.duration_ms} ms` : ''})`);
  const shown = r.overwritten?.length ?? 0;
  for (const o of r.overwritten ?? []) note(ctx, paint.yellow('  overwrote ') + `${o.path} ${paint.dim(`(${o.reason})`)}`);
  if ((r.overwritten_count ?? 0) > shown) note(ctx, paint.yellow(`  … and ${r.overwritten_count - shown} more`));
  for (const s of r.skipped ?? []) note(ctx, paint.dim('  skipped ') + `${s.path} ${paint.dim(`(${s.reason})`)}`);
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

const create = defineCommand({
  meta: { name: 'create', description: 'Create a volume.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name' },
    mode: { type: 'string', description: 'drive (default: syncs on its own) or git (commit and pull)' },
  },
  run: handler(async (ctx, args) => {
    const mode = args.mode as string | undefined;
    if (mode !== undefined && mode !== 'drive' && mode !== 'git') throw new CliError('--mode must be drive or git');
    const v = await call(() => sdk(ctx).volumes.create(volumeArg(args.name), mode ? { syncMode: mode } : undefined));
    note(ctx, paint.green('✓') + ` created ${v.name} (${v.id})`);
    render(v.data, ctx.output);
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
    render(rows, ctx.output, VOL_COLS);
  }),
});

const info = defineCommand({
  meta: { name: 'info', description: 'Show one volume, with its live mounts.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true, description: 'Volume name or id' } },
  run: handler(async (ctx, args) => {
    const v = await vol(ctx, volumeArg(args.name));
    if (ctx.output !== 'table') return render(v.data, ctx.output);
    render(v.data, ctx.output);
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
  }, { resourceIds: false }),
});

const limits = defineCommand({
  meta: { name: 'limits', description: "Show this organization's volume limits and usage." },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await call(() => sdk(ctx).volumes.limits()), ctx.output)),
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

async function download(v: Volume, path: string, out: string, at?: string): Promise<number> {
  const body = await call(() => v.files.read(path, { at }));
  mkdirSync(dirname(out), { recursive: true });
  let n = 0;
  const counted = Readable.fromWeb(body as any).on('data', (c: Buffer) => { n += c.length; });
  await pipeline(counted, createWriteStream(out));
  return n;
}

/** Download a volume subtree into `localDir`. */
async function downloadTree(v: Volume, root: string, localDir: string, at?: string): Promise<{ files: number; bytes: number }> {
  const entries = await call(() => v.files.list(root, { recursive: true, at }));
  mkdirSync(localDir, { recursive: true });
  let files = 0, bytes = 0;
  for (const e of entries) {
    const rel = posix.relative(root, e.path);
    if (!rel || rel.startsWith('..')) continue;
    const out = join(localDir, ...rel.split('/'));
    if (e.type === 'dir') { mkdirSync(out, { recursive: true }); continue; }
    if (e.type !== 'file') continue;
    bytes += await download(v, e.path, out, at);
    files++;
  }
  return { files, bytes };
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
/** scp rule: a destination ending in `/` (or an existing local dir) receives the source's basename. */
const intoDir = (dst: string, srcBase: string, dstIsDir: boolean) =>
  (dst.endsWith('/') || dstIsDir) ? posix.join(dst, srcBase) : dst;

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy files: local → NAME:/path (upload), NAME:/path → local (download), or NAME:/a → NAME:/b.' },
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
      const r = await call(() => v.files.copy(s.path, d.path, { recursive, overwrite }));
      return reportCommit(ctx, `${src} → ${dst}`, r);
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
          await downloadTree(from, s.path, stage, args.at);
          const r = await interruptible((signal) => call(() => to.files.upload((up) => { up.dir(stage, d.path); }, { overwrite, signal })));
          return reportCommit(ctx, `${src} → ${dst} (${r.files} files, ${size(r.uploaded_bytes)} sent)`, r);
        }
        const local = join(stage, 'f');
        await download(from, s.path, local, args.at);
        const target = intoDir(d.path, posix.basename(s.path), false);
        const r = await interruptible((signal) => call(() => to.files.upload((up) => { up.file(local, target); }, { overwrite, signal })));
        return reportCommit(ctx, `${src} → ${d.volume}:${target}`, r);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }

    // Upload.
    if (d) {
      const v = await vol(ctx, d.volume, true);
      if (src === '-') {
        const bytes = new Uint8Array(readFileSync(0));
        const r = await interruptible((signal) => call(() => v.files.write(d.path, bytes, { overwrite, signal })));
        return reportCommit(ctx, `stdin → ${dst} (${size(bytes.byteLength)})`, r);
      }
      if (!existsSync(src)) throw new CliError(`${src}: no such file or directory`);
      if (isDir(src)) {
        if (!recursive) throw new CliError(`${src} is a directory`, 'pass -r');
        const target = d.path.endsWith('/') ? posix.join(d.path, basename(src.replace(/\/+$/, ''))) : d.path;
        const sp = spinner(`uploading ${src}`);
        const r = await interruptible((signal) => call(() => v.files.upload((up) => { up.dir(src, target); }, { overwrite, signal }))).finally(() => sp.stop());
        return reportCommit(ctx, `${src} → ${d.volume}:${target} (${r.files} files, ${size(r.uploaded_bytes)} sent, ${r.commits.length} commit${r.commits.length === 1 ? '' : 's'})`, r);
      }
      const target = intoDir(d.path, basename(src), false);
      const bytesOnDisk = statSync(src).size;
      if (bytesOnDisk > MAX_PUT) {
        const sp = spinner(`uploading ${src}`);
        const r = await interruptible((signal) => call(() => v.files.upload((up) => { up.file(src, target); }, { overwrite, signal }))).finally(() => sp.stop());
        return reportCommit(ctx, `${src} → ${d.volume}:${target} (${size(bytesOnDisk)}, ${size(r.uploaded_bytes)} sent)`, r);
      }
      const r = await interruptible((signal) => call(() => v.files.write(target, new Uint8Array(readFileSync(src)), { overwrite, mode: statSync(src).mode & 0o7777, signal })));
      return reportCommit(ctx, `${src} → ${d.volume}:${target} (${size(bytesOnDisk)})`, r);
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
      const r = await downloadTree(v, s!.path, out, args.at);
      return void note(ctx, paint.green('✓') + ` ${src} → ${out} (${r.files} files, ${size(r.bytes)})`);
    }
    const out = intoDir(dst, posix.basename(s!.path), isDir(dst));
    const n = await download(v, s!.path, out, args.at);
    note(ctx, paint.green('✓') + ` ${src} → ${out} (${size(n)})`);
  }, { resourceIds: false }),
});

const mv = defineCommand({
  meta: { name: 'mv', description: 'Move or rename a path inside one volume: `pt vol mv NAME:/a NAME:/b`.' },
  args: {
    ...GLOBAL_ARGS,
    src: { type: 'positional', required: true },
    dst: { type: 'positional', required: true, description: 'NAME:/path, or just /path in the same volume' },
    overwrite: { type: 'boolean', description: 'Replace an existing destination' },
  },
  run: handler(async (ctx, args) => {
    const s = remoteArg(args.src);
    const dstRaw = String(args.dst);
    const d = dstRaw.startsWith('/') ? { volume: s.volume, path: dstRaw } : remoteArg(dstRaw);
    if (d.volume !== s.volume) throw new CliError('mv works inside one volume', 'use `pt vol cp` then `pt vol rm` across volumes');
    const v = await vol(ctx, s.volume);
    reportCommit(ctx, `${s.volume}:${s.path} → ${d.path}`, await call(() => v.files.move(s.path, d.path, { overwrite: !!args.overwrite })));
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
    const v = await vol(ctx, volumeArg(args.name));
    const page = await call(() => v.history({ limit: Number(args.limit || 20), before: args.before, includeSide: !!args.side }));
    if (ctx.output !== 'table') return render({ commits: page.commits, next_cursor: page.nextCursor }, ctx.output);
    render(page.commits, ctx.output, COMMIT_COLS);
    if (page.nextCursor) note(ctx, paint.dim(`more: pt vol log ${args.name} --before ${page.nextCursor}`));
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
      return void note(ctx, paint.green('✓') + ` removed tag ${args.tag}`);
    }
    const t = await call(() => v.tag(String(args.tag), args.ref ? String(args.ref) : undefined));
    note(ctx, paint.green('✓') + ` ${t.name} → ${t.commit_id}`);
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
    note(ctx, paint.dim('  running mounts see it after `pt vol pull` inside the sandbox'));
  }, { resourceIds: false }),
});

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
        reportCommit(ctx, `pulled ${path} → ${r.mounted_commit_id} (generation ${r.generation})`, r.commit);
      }, { resourceIds: false })(c);
    },
  });
}

export const volumeCommand = defineCommand({
  meta: { name: 'vol', description: 'Volumes: named, versioned filesystems you mount into sandboxes or reach directly.' },
  subCommands: {
    create, list, info, mounts, delete: del, rename, limits,
    ls, cat, cp, mv, rm,
    log, tag, restore, fork,
    commit: mountOp('commit', 'Commit a mount now and wait until durable (inside a sandbox).'),
    pull: mountOp('pull', 'Commit, then switch a mount to the latest head (inside a sandbox).'),
    status: mountOp('status', "Show a mount's state and dirty bytes (inside a sandbox)."),
  },
});
