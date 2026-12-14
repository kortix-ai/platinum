// `pt vol mount NAME DIR` / `pt vol unmount DIR`: a volume as a folder on
// this machine, through ptfs (clients/ptfs). A shared volume mounts
// read-write and live; a block volume, --at, or a read-only key mounts
// read-only. This module owns finding (or installing) the ptfs binary and
// running it in the background; ptfs owns everything about the mount.
//
// The binary: $PT_PTFS_BIN, else `ptfs` on PATH, else the release build
// cached under ~/.cache/platinum/ptfs/<version>/, bundled with the npm CLI
// or fetched from a configured release mirror, verified before installation.
// The API key reaches ptfs in its environment, never in its arguments.
import { defineCommand } from 'citty';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { GLOBAL_ARGS, handler, note } from '../util';
import { paint } from '../output';
import { CliError, type Ctx } from '../context';

/** The ptfs release this CLI installs. */
export const PTFS_VERSION = '0.2.0';
const RELEASES = 'https://github.com/kortix-ai/platinum/releases/download';

/** The release asset for this machine, e.g. ptfs-darwin-arm64. */
export function ptfsAsset(platform: string = process.platform, arch: string = process.arch): string {
  const os = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
  if (!os || !cpu) throw new CliError(`no ptfs build for ${platform}/${arch}`, 'mounts work on Linux and macOS, on x86-64 and arm64');
  return `ptfs-${os}-${cpu}`;
}

/** The hash SHA256SUMS lists for `name` (lines "<hex>  <name>"). */
export function sumFor(sums: string, name: string): string | null {
  for (const line of sums.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === name) return m[1]!;
  }
  return null;
}

function cacheRoot(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg || join(homedir(), '.cache'), 'platinum');
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try { if (statSync(p).isFile()) return p; } catch { /* not here */ }
  }
  return null;
}

/**
 * The ptfs binary to run: $PT_PTFS_BIN, `ptfs` on PATH, or the release
 * build (downloaded once, verified, cached). `fetchImpl` is a test seam.
 */
export async function findPtfs(o: { version?: string; base?: string; fetchImpl?: typeof fetch; dir?: string; say?: (s: string) => void } = {}): Promise<string> {
  const env = process.env.PT_PTFS_BIN;
  if (env) {
    if (!existsSync(env)) throw new CliError(`PT_PTFS_BIN names ${env}, which does not exist`);
    return env;
  }
  if (!o.dir) {
    const p = onPath('ptfs');
    if (p) return p;
  }
  const version = o.version ?? process.env.PT_PTFS_VERSION ?? PTFS_VERSION;
  const dir = o.dir ?? join(cacheRoot(), 'ptfs', version);
  const bin = join(dir, 'ptfs');
  if (existsSync(bin)) return bin;
  const asset = ptfsAsset();
  const base = `${(o.base ?? process.env.PT_PTFS_RELEASE_URL ?? RELEASES).replace(/\/+$/, '')}/ptfs-v${version}`;
  // npm may strip execute bits. Install the selected binary through the same
  // checksum and atomic cache path as a mirror download.
  const bundled = fileURLToPath(new URL('../ptfs-bin/', import.meta.url));
  const useBundle = !o.base && !process.env.PT_PTFS_RELEASE_URL && version === PTFS_VERSION
    && existsSync(join(bundled, 'SHA256SUMS'));
  const f = o.fetchImpl ?? fetch;
  o.say?.(`installing ptfs ${version} (${asset})…`);
  const get = async (name: string) => {
    if (useBundle) return readFileSync(join(bundled, name));
    const r = await f(`${base}/${name}`, { redirect: 'follow' });
    if (!r.ok) throw new CliError(`could not download ${name} from ${base} (HTTP ${r.status})`, 'install ptfs yourself and put it on PATH, or set PT_PTFS_BIN');
    return new Uint8Array(await r.arrayBuffer());
  };
  const sums = new TextDecoder().decode(await get('SHA256SUMS'));
  const want = sumFor(sums, asset);
  if (!want) throw new CliError(`SHA256SUMS of ptfs ${version} does not list ${asset}`);
  const body = await get(asset);
  const got = createHash('sha256').update(body).digest('hex');
  if (got !== want) throw new CliError(`the downloaded ${asset} does not match its checksum (got ${got}, want ${want}); nothing was installed`);
  mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, bin);
  return bin;
}

// ── running mounts ──────────────────────────────────────────────────────────

/** Where a mount's pid and log live: one folder per mount directory. */
export function mountState(dir: string): string {
  const abs = resolve(dir);
  const xdg = process.env.XDG_STATE_HOME;
  const root = join(xdg || join(homedir(), '.local', 'state'), 'platinum', 'mounts');
  return join(root, createHash('sha256').update(abs).digest('hex').slice(0, 16));
}

/** ptfs's arguments for a mount. Never the key: it travels in the environment. */
export function ptfsArgs(ctx: Pick<Ctx, 'apiUrl'>, volume: string, dir: string, a: { readOnly?: boolean; at?: string; nfs?: boolean; refresh?: string }): string[] {
  return [
    'mount', '--api', ctx.apiUrl,
    ...(a.readOnly ? ['--read-only'] : []),
    ...(a.at ? ['--at', a.at] : []),
    ...(a.nfs ? ['--nfs'] : []),
    ...(a.refresh ? ['--refresh', a.refresh] : []),
    volume, resolve(dir),
  ];
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPid(state: string): number | null {
  try {
    const n = Number(readFileSync(join(state, 'pid'), 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}

function tail(file: string, n = 12): string {
  try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n'); } catch { return ''; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mount = defineCommand({
  meta: { name: 'mount', description: 'Mount a volume as a folder on this machine: `pt vol mount NAME DIR`. Shared volumes are read-write and live; block volumes, --at and read-only keys mount read-only.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Volume name or id' },
    dir: { type: 'positional', required: true, description: 'Folder to mount it on (made if missing)' },
    'read-only': { type: 'boolean', description: 'Never write' },
    at: { type: 'string', description: 'Mount this commit, stamp or tag (read-only)' },
    nfs: { type: 'boolean', description: 'Linux: serve over NFS loopback instead of FUSE (macOS always does)' },
    refresh: { type: 'string', description: 'How often to look for changes from elsewhere (default 2s)' },
    foreground: { type: 'boolean', description: 'Stay in the foreground until unmounted (Ctrl-C unmounts)' },
  },
  run: handler(async (ctx, args) => {
    const dir = resolve(String(args.dir));
    mkdirSync(dir, { recursive: true });
    if (readdirSync(dir).length > 0) throw new CliError(`${dir} is not empty`, 'mount on an empty folder');
    const state = mountState(dir);
    const old = readPid(state);
    if (old && alive(old)) throw new CliError(`${dir} is already mounted (ptfs pid ${old})`, `pt vol unmount ${dir}`);
    const bin = await findPtfs({ say: (s) => note(ctx, paint.dim(s)) });
    const argv = ptfsArgs(ctx, String(args.name), dir, { readOnly: !!args['read-only'], at: args.at ? String(args.at) : undefined, nfs: !!args.nfs, refresh: args.refresh ? String(args.refresh) : undefined });
    const env = { ...process.env, PT_API_KEY: ctx.token };
    if (args.foreground) {
      const r = spawnSync(bin, argv, { stdio: 'inherit', env });
      process.exit(r.status ?? 1);
    }
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const log = join(state, 'ptfs.log');
    rmSync(log, { force: true });
    const fd = openSync(log, 'a', 0o600);
    const child = spawn(bin, argv, { detached: true, stdio: ['ignore', fd, fd], env });
    closeSync(fd);
    child.unref();
    writeFileSync(join(state, 'pid'), String(child.pid), { mode: 0o600 });
    writeFileSync(join(state, 'mount.json'), JSON.stringify({ volume: String(args.name), dir, pid: child.pid, started_at: new Date().toISOString() }), { mode: 0o600 });
    // Mounted once ptfs says so; a ptfs that exits first failed.
    for (let i = 0; i < 600; i++) {
      const text = tail(log, 50);
      const m = /ptfs: mounted .*$/m.exec(text);
      if (m) {
        for (const line of text.split('\n')) if (/this API key may only read|mounts read-only|--at mounts/.test(line)) note(ctx, paint.dim(line));
        note(ctx, paint.green('✓') + ` ${args.name} mounted on ${dir} (${/\(([^)]*)\)\s*$/.exec(m[0])?.[1] ?? 'ptfs'})`);
        note(ctx, paint.dim(`  log: ${log}; unmount with: pt vol unmount ${dir}`));
        return;
      }
      if (!alive(child.pid!)) {
        rmSync(join(state, 'pid'), { force: true });
        throw new CliError(`ptfs could not mount ${args.name}:\n${text}`, process.platform === 'linux' ? 'FUSE needs /dev/fuse and fusermount3 (apt install fuse3); or try --nfs as root' : undefined);
      }
      await sleep(100);
    }
    throw new CliError(`ptfs did not finish mounting within 60 s; see ${log}`);
  }, { resourceIds: false }),
});

const unmount = defineCommand({
  meta: { name: 'unmount', description: 'Unmount a folder mounted with `pt vol mount`, after its pending writes are saved: `pt vol unmount DIR`.' },
  args: {
    ...GLOBAL_ARGS,
    dir: { type: 'positional', required: true, description: 'The mounted folder' },
  },
  run: handler(async (ctx, args) => {
    const dir = resolve(String(args.dir));
    const state = mountState(dir);
    const pid = readPid(state);
    let r = process.platform === 'linux' && onPath('fusermount3')
      ? spawnSync('fusermount3', ['-u', dir], { encoding: 'utf8' })
      : spawnSync('umount', [dir], { encoding: 'utf8' });
    // an NFS mount on Linux (--nfs) is not FUSE's to unmount
    if (r.status !== 0 && process.platform === 'linux') r = spawnSync('umount', [dir], { encoding: 'utf8' });
    if (r.status !== 0 && !(pid && !alive(pid))) {
      throw new CliError(`could not unmount ${dir}: ${(r.stderr || r.stdout || '').trim()}`, 'close programs using it (lsof +D DIR) and try again');
    }
    // ptfs saves what is still pending, then exits.
    if (pid) {
      for (let i = 0; alive(pid) && i < 1200; i++) {
        if (i === 20) note(ctx, paint.dim('saving pending writes…'));
        await sleep(100);
      }
      if (alive(pid)) throw new CliError(`ptfs (pid ${pid}) is still saving after 120 s; see ${join(state, 'ptfs.log')}`);
      const last = tail(join(state, 'ptfs.log'), 1);
      rmSync(join(state, 'pid'), { force: true });
      if (/could not be saved/.test(last)) throw new CliError(last);
    }
    note(ctx, paint.green('✓') + ` unmounted ${dir}`);
  }, { auth: false, resourceIds: false }),
});

export const mountCommands = { mount, unmount };
