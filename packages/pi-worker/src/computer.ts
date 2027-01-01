// The session's computer: where the agent's built-in tools act. On Platinum it
// is the worker's own sandbox. PI, its extensions and the worker run as root;
// every bash command and every file operation of a built-in tool runs as the
// unprivileged `agent` user (setpriv), so what the agent runs can read and
// change its workspace but not the transcript on /state (root, 0700), the
// worker's memory or its environment.
//
// Run by hand or in tests, LocalComputer is rooted at a directory on this
// machine and runs as the current user.

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface ExecResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export interface Computer {
  /** Runs `command` with `sh -c` in `cwd`. Output is stdout and stderr, in that order. */
  exec(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult>;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, content: Buffer | string): Promise<void>;
  /** Resolves when `path` exists, rejects with an ENOENT-shaped error when it does not. */
  access(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** What is at `path` (not following a final symlink's target type), or null when nothing is. */
  stat(path: string): Promise<FileEntry | null>;
  /** A directory's entries, sorted by name. */
  list(path: string): Promise<FileEntry[]>;
  /** Removes a file or a directory tree. */
  remove(path: string): Promise<void>;
  /** Replaces the session's own variables for the commands started from now on. */
  setEnv(env: Record<string, string>): void;
}

export interface FileEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modified_at: string;
}

const FIND_FORMAT = '%y\t%s\t%T@\t%f\n';

function entry(line: string): FileEntry {
  const [y, size, mtime, ...name] = line.split('\t');
  const type = y === 'f' ? 'file' : y === 'd' ? 'directory' : y === 'l' ? 'symlink' : 'other';
  return { name: name.join('\t'), type, size: Number(size) || 0, modified_at: new Date(Number(mtime) * 1000).toISOString() };
}

export class ComputerError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

/** The worker's own variables, never handed to a command the agent runs. */
const PRIVATE_ENV = /^(PT_AGENT_|PI_WORKER_)/;
/** Names a session's own variables may not take: the worker's, the user's identity, and the loader's (setpriv starts as root). */
const REFUSED_SESSION_ENV = /^(PT_AGENT_.*|PI_WORKER_.*|LD_.*|HOME|USER|LOGNAME)$/;
/** By its full path: a session's own PATH never decides what runs before the user is dropped to. */
const SETPRIV = Bun.which('setpriv') ?? 'setpriv';

export interface ComputerOptions {
  /** Run every command and file operation as this user (setpriv). The worker must be root. */
  runAs?: { user: string; home: string };
}

export class LocalComputer implements Computer {
  private readonly env: Record<string, string>;
  private sessionEnv: Record<string, string> = {};

  constructor(readonly root: string, private readonly opts: ComputerOptions = {}) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !PRIVATE_ENV.test(k)) env[k] = v;
    const home = opts.runAs?.home ?? root;
    this.env = { ...env, HOME: home, ...(opts.runAs ? { USER: opts.runAs.user, LOGNAME: opts.runAs.user } : {}) };
  }

  /** The session's own variables: every command started from now on has exactly these besides the machine's. */
  setEnv(env: Record<string, string>) { this.sessionEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !REFUSED_SESSION_ENV.test(k))); }

  /** Paths are the computer's absolute paths, rooted at `root` on this machine. */
  private local(path: string): string {
    return resolve(this.root, `.${resolve('/', path)}`);
  }

  private ids: Promise<{ uid: string; gid: string }> | null = null;

  /** The user's uid and primary gid, looked up once: setpriv takes a group, which need not share the user's name. */
  private userIds(user: string) {
    return (this.ids ??= (async () => {
      const id = (flag: string) => Bun.spawnSync(['id', flag, user]).stdout.toString().trim();
      const uid = id('-u');
      const gid = id('-g');
      if (!/^\d+$/.test(uid) || !/^\d+$/.test(gid)) { this.ids = null; throw new ComputerError(`no user ${user} in this sandbox`, 'no_user'); }
      return { uid, gid };
    })());
  }

  private async argv(args: string[]): Promise<[string, string[]]> {
    const u = this.opts.runAs?.user;
    if (!u) return [args[0], args.slice(1)];
    const { uid, gid } = await this.userIds(u);
    return [SETPRIV, [`--reuid=${uid}`, `--regid=${gid}`, '--init-groups', '--', ...args]];
  }

  /** Runs argv as the computer's user, with `input` on stdin; stdout as bytes, stderr as text. */
  private async run(args: string[], opts: { cwd?: string; input?: Buffer | string; timeoutMs?: number; signal?: AbortSignal } = {}) {
    const [cmd, rest] = await this.argv(args);
    return new Promise<{ code: number; stdout: Buffer; stderr: string; timedOut: boolean }>((done, fail) => {
      // Its own process group: a timeout or an interrupt kills the command and
      // everything it started. Killing only the shell leaves its children
      // holding stdout, and the call would wait for them to finish.
      const child = spawn(cmd, rest, { cwd: opts.cwd ?? this.root, env: { ...this.env, ...this.sessionEnv }, detached: true });
      const out: Buffer[] = [];
      let stderr = '';
      let timedOut = false;
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', fail);
      const kill = () => {
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      };
      const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs) : null;
      opts.signal?.addEventListener('abort', kill, { once: true });
      child.stdin.on('error', () => { /* the command exited before reading it all */ });
      child.stdin.end(opts.input ?? '');
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', kill);
        done({ code: code ?? 137, stdout: Buffer.concat(out), stderr, timedOut });
      });
    });
  }

  async exec(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    // One stream, in the order it was written: stderr joins stdout.
    const r = await this.run(['sh', '-c', 'exec 2>&1; ' + command], { cwd: this.local(cwd), timeoutMs, signal });
    return { exitCode: r.code, output: r.stdout.toString() + r.stderr, timedOut: r.timedOut };
  }

  async readFile(path: string): Promise<Buffer> {
    if (!this.opts.runAs) return readFile(this.local(path));
    const r = await this.run(['cat', '--', path]);
    if (r.code !== 0) throw fsError(path, r.stderr);
    return r.stdout;
  }

  async writeFile(path: string, content: Buffer | string): Promise<void> {
    if (!this.opts.runAs) {
      await mkdir(dirname(this.local(path)), { recursive: true });
      await writeFile(this.local(path), content);
      return;
    }
    const r = await this.run(['sh', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', 'sh', path], { input: content });
    if (r.code !== 0) throw fsError(path, r.stderr);
  }

  async access(path: string): Promise<void> {
    if (!this.opts.runAs) { await access(this.local(path)); return; }
    const r = await this.run(['test', '-e', path]);
    if (r.code !== 0) throw fsError(path, '');
  }

  /** A path as the commands this computer runs see it. */
  private seen(path: string): string {
    return this.opts.runAs ? path : this.local(path);
  }

  async stat(path: string): Promise<FileEntry | null> {
    const r = await this.run(['find', this.seen(path), '-maxdepth', '0', '-printf', FIND_FORMAT]);
    if (r.code !== 0) {
      if (/permission denied/i.test(r.stderr)) throw fsError(path, r.stderr);
      return null;
    }
    const e = entry(r.stdout.toString().trimEnd());
    return { ...e, name: path.split('/').filter(Boolean).at(-1) ?? '/' };
  }

  async list(path: string): Promise<FileEntry[]> {
    const r = await this.run(['find', this.seen(path), '-mindepth', '1', '-maxdepth', '1', '-printf', FIND_FORMAT]);
    if (r.code !== 0) throw fsError(path, r.stderr);
    return r.stdout.toString().split('\n').filter(Boolean).map(entry).sort((a, b) => a.name.localeCompare(b.name));
  }

  async remove(path: string): Promise<void> {
    const r = await this.run(['rm', '-rf', '--', this.seen(path)]);
    if (r.code !== 0) throw fsError(path, r.stderr);
  }

  async mkdir(path: string): Promise<void> {
    if (!this.opts.runAs) { await mkdir(this.local(path), { recursive: true }); return; }
    const r = await this.run(['mkdir', '-p', '--', path]);
    if (r.code !== 0) throw fsError(path, r.stderr);
  }
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** An error shaped like node's, so PI's tools word it as they do for a local file. */
function fsError(path: string, stderr: string): Error {
  const denied = /permission denied/i.test(stderr);
  const code = denied ? 'EACCES' : /is a directory/i.test(stderr) ? 'EISDIR' : 'ENOENT';
  const what = denied ? 'permission denied' : code === 'EISDIR' ? 'illegal operation on a directory' : 'no such file or directory';
  return Object.assign(new Error(`${code}: ${what}, '${path}'`), { code });
}
