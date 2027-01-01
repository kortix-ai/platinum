// An in-memory Platinum API behind an injected fetch: the routes the provider
// uses, with the status codes and error codes the real control plane answers
// (measured against api-dev on 2026-11-19). Commands are not
// executed; a small interpreter answers the ones the tests run, and the file
// scripts the provider sends are applied to an in-memory disk.
import { posix } from 'node:path';
import { Platinum } from '@platinum-dev/sdk';
import {
  APPEND_SCRIPT, COPY_SCRIPT, FILE_EXIT, JOIN_PARTS_SCRIPT, LINK_NOCLOBBER_SCRIPT, MOVE_SCRIPT, RUN_SCRIPT,
} from '../src/shell.js';

export interface RunContext {
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number | undefined;
  sbx: FakeSandbox;
}

export interface RunReply {
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  /** Run time in ms (processes only; exec answers at once). Infinity: until killed. */
  durationMs?: number;
}

export interface Call { method: string; path: string; query: URLSearchParams; body: unknown }

interface FakeProc {
  handle: string;
  pid: number;
  cmd: string[];
  stdout: Buffer;
  stderr: Buffer;
  running: boolean;
  exit_code: number;
  signal?: number;
  timed_out: boolean;
  stdin: string;
  exited: Promise<void>;
  finish: (exit: number, signal?: number, timedOut?: boolean) => void;
}

export interface FakeSandbox {
  id: string;
  name: string | null;
  state: string;
  cpu: number;
  ramMb: number;
  diskGb: number;
  template: string;
  metadata: Record<string, unknown>;
  env: Record<string, string>;
  secrets: unknown[];
  files: Map<string, Buffer>;
  dirs: Set<string>;
  procs: Map<string, FakeProc>;
  snapshots: Array<{ id: string; createdAt: string; files: Map<string, Buffer>; dirs: Set<string> }>;
  createBody: Record<string, unknown>;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const err = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => json(status, { error, code, ...extra });

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${(++seq).toString().padStart(6, '0')}${Math.random().toString(36).slice(2, 8)}`;

/** Interpreter for the commands the tests run. */
export function defaultRun(ctx: RunContext): RunReply {
  const cmd = ctx.command.trim();
  let m: RegExpMatchArray | null;
  if ((m = cmd.match(/^echo (.*)$/s))) return { stdout: `${m[1]}\n` };
  if (cmd === 'pwd') return { stdout: `${ctx.cwd}\n` };
  if ((m = cmd.match(/^printenv (\w+)$/))) {
    const v = ctx.env[m[1]!] ?? ctx.sbx.env[m[1]!];
    return v === undefined ? { exit_code: 1 } : { stdout: `${v}\n` };
  }
  if ((m = cmd.match(/^exit (\d+)$/))) return { exit_code: Number(m[1]) };
  if ((m = cmd.match(/^sleep ([\d.]+)$/))) return { durationMs: Number(m[1]) * 1000 };
  if ((m = cmd.match(/^both (\S+) (\S+)$/))) return { stdout: `${m[1]}\n`, stderr: `${m[2]}\n` };
  if (cmd === 'serve') return { stdout: 'listening\n', durationMs: Infinity };
  if (cmd === 'cat') return { durationMs: Infinity };
  return { stderr: `bash: line 1: ${cmd.split(' ')[0]}: command not found\n`, exit_code: 127 };
}

export class FakePlatinumApi {
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly calls: Call[] = [];
  run: (ctx: RunContext) => RunReply = defaultRun;
  /** Answer the next create's wait with this state instead of running (to test orphan cleanup). */
  createWaitFails = false;

  client(): Platinum {
    return new Platinum({ token: 'pt_test', apiUrl: 'http://fake.local', fetch: this.fetch, retries: 0 });
  }

  /** Requests to a path pattern, e.g. `count('POST', /\/exec$/)`. */
  count(method: string, path: RegExp): number {
    return this.calls.filter((c) => c.method === method && path.test(c.path)).length;
  }

  live(): FakeSandbox[] {
    return [...this.sandboxes.values()].filter((s) => s.state !== 'deleted');
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    let body: unknown = init?.body;
    if (typeof body === 'string' && (init?.headers as Record<string, string> | undefined)?.['content-type'] === 'application/json') body = JSON.parse(body);
    this.calls.push({ method, path: url.pathname, query: url.searchParams, body });
    return this.route(method, url, body, init?.signal ?? undefined);
  }) as typeof fetch;

  private record(s: FakeSandbox) {
    return {
      id: s.id, name: s.name, state: s.state, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, region: 'eu-west',
      templateId: 'tpl_fake', templateName: s.template, metadata: s.metadata, hostId: 'host_1', orgId: 'org_1',
      createdAt: new Date(0).toISOString(), lastActivityAt: new Date(0).toISOString(), env_var_keys: Object.keys(s.env),
    };
  }

  private async route(method: string, url: URL, body: unknown, signal?: AbortSignal): Promise<Response> {
    const p = url.pathname;
    const q = url.searchParams;
    if (method === 'POST' && p === '/v1/sandboxes') return this.create(body as Record<string, unknown>);
    if (method === 'GET' && p === '/v1/sandboxes') {
      const rows = this.live().map((s) => this.record(s));
      const offset = Number(q.get('offset') ?? 0);
      const limit = Number(q.get('limit') ?? 50);
      return json(200, { rows: rows.slice(offset, offset + limit), total: rows.length, has_more: offset + limit < rows.length });
    }
    const m = p.match(/^\/v1\/sandboxes\/([^/]+)(\/.*)?$/);
    if (!m) return err(404, 'not_found', 'no route');
    const s = this.sandboxes.get(m[1]!);
    if (!s || s.state === 'deleted') return err(404, 'sandbox_not_found', 'sandbox not found');
    const sub = m[2] ?? '';
    if (sub === '' && method === 'GET') return json(200, this.record(s));
    if (sub === '' && method === 'DELETE') {
      s.state = 'deleted';
      for (const proc of s.procs.values()) if (proc.running) proc.finish(137, 9);
      return json(200, { id: s.id, deleted: true });
    }
    if (sub === '/stop' && method === 'POST') {
      s.state = 'stopped';
      return json(200, { id: s.id, state: 'stopped', memory_saved: true });
    }
    if ((sub === '/start' || sub === '/resume') && method === 'POST') {
      s.state = 'running';
      return json(200, { id: s.id, state: 'running', host_id: 'host_1', restore: 'memory' });
    }
    if (sub === '/env' && method === 'PATCH') {
      for (const [k, v] of Object.entries((body as { env: Record<string, string | null> }).env)) {
        if (v === null) delete s.env[k];
        else s.env[k] = v;
      }
      return json(200, { id: s.id, env_var_keys: Object.keys(s.env), applies: 'next_exec', detail: '' });
    }
    if (sub === '/expose' && method === 'POST') {
      const port = (body as { port: number; public?: boolean }).port;
      const isPublic = (body as { public?: boolean }).public === true;
      return json(200, { port, url: `https://${port}-${s.id}.sbx.fake${isPublic ? '' : '/?t=tok'}`, public: isPublic, sandbox_id: s.id, ...(isPublic ? {} : { token: 'tok' }) });
    }
    if (s.state !== 'running') return err(409, 'sandbox_not_running', 'sandbox not running', { state: s.state });
    if (sub === '/exec' && method === 'POST') return this.exec(s, body as { cmd: string[]; timeout_ms: number });
    if (sub === '/snapshot' && method === 'POST') {
      const snap = { id: nextId('snap'), createdAt: new Date().toISOString(), files: new Map(s.files), dirs: new Set(s.dirs) };
      s.snapshots.unshift(snap);
      return json(200, { id: snap.id, sandbox_id: s.id, size_bytes: 1024, took_ms: 5, signed: true });
    }
    if (sub === '/snapshots' && method === 'GET') return json(200, s.snapshots.map((x) => ({ id: x.id, sandboxId: s.id, createdAt: x.createdAt })));
    if (sub === '/restore' && method === 'POST') {
      const want = (body as { snapshot_id?: string }).snapshot_id;
      const snap = want ? s.snapshots.find((x) => x.id === want) : s.snapshots[0];
      if (!snap) return err(404, 'snapshot_not_found', 'snapshot not found');
      s.files = new Map(snap.files);
      s.dirs = new Set(snap.dirs);
      for (const proc of s.procs.values()) if (proc.running) proc.finish(137, 9);
      s.procs.clear();
      return json(200, { id: s.id, snapshot_id: snap.id, state: 'running' });
    }
    if (sub.startsWith('/processes')) return this.processes(s, method, sub, q, body, signal);
    if (sub.startsWith('/files')) return this.filesRoute(s, method, sub, q, body);
    return err(404, 'not_found', `no route ${method} ${sub}`);
  }

  private create(body: Record<string, unknown>): Response {
    const name = typeof body.name === 'string' ? body.name : null;
    if (name && this.live().some((s) => s.name === name)) return err(409, 'name_taken', `name '${name}' is already in use by another active sandbox in this org`, { name });
    const s: FakeSandbox = {
      id: nextId('sbx'), name, state: this.createWaitFails ? 'provisioning' : 'running',
      cpu: (body.cpu as number) ?? 2, ramMb: (body.ram_mb as number) ?? 2048, diskGb: (body.disk_gb as number) ?? 2,
      template: (body.template as string) ?? 'pt-base', metadata: (body.metadata as Record<string, unknown>) ?? {},
      env: { ...(body.env as Record<string, string>) }, secrets: (body.secrets as unknown[]) ?? [],
      files: new Map(), dirs: new Set(['/', '/tmp', '/root']), procs: new Map(), snapshots: [], createBody: body,
    };
    this.sandboxes.set(s.id, s);
    return json(201, { id: s.id, name, state: s.state, host_id: 'host_1' });
  }

  // ── exec ──────────────────────────────────────────────────────────────────

  private parseRun(s: FakeSandbox, argv: string[]) {
    let i = 0;
    const env: Record<string, string> = {};
    if (argv[0] === 'env') {
      i = argv.indexOf('--') + 1;
      while (argv[i] !== 'sh') {
        const kv = argv[i++]!;
        env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1);
      }
    }
    if (argv[i + 2] !== RUN_SCRIPT) return undefined;
    return { cwd: argv[i + 4] || '/', nullStdin: argv[i + 5] === 'null', command: argv[i + 6]!, env, sbx: s };
  }

  private exec(s: FakeSandbox, body: { cmd: string[]; timeout_ms: number }): Response {
    const argv = body.cmd;
    const script = this.fileScript(s, argv);
    if (script) return json(200, { result: { ok: true, exit_code: script.exit, ...(script.stdout ? { stdout: script.stdout } : {}), ...(script.stderr ? { stderr: script.stderr } : {}) } });
    const run = this.parseRun(s, argv);
    if (!run) return json(200, { result: { ok: false, exit_code: 127, error: `exec: "${argv[0]}": executable file not found in $PATH` }, error: 'not found' });
    if (run.cwd !== '/' && !s.dirs.has(run.cwd)) return json(200, { result: { ok: true, exit_code: 2, stderr: `sh: 1: cd: can't cd to ${run.cwd}\n` } });
    const reply = this.run({ ...run, timeoutMs: body.timeout_ms });
    if ((reply.durationMs ?? 0) > body.timeout_ms) {
      return json(200, { result: { ok: false, ...(reply.stdout ? { stdout: reply.stdout } : {}), exit_code: -1, error: 'timeout', timed_out: true }, error: 'timeout' });
    }
    return json(200, { result: { ok: true, exit_code: reply.exit_code ?? 0, ...(reply.stdout ? { stdout: reply.stdout } : {}), ...(reply.stderr ? { stderr: reply.stderr } : {}) } });
  }

  /** The provider's file scripts, applied to the in-memory disk. */
  private fileScript(s: FakeSandbox, argv: string[]): { exit: number; stdout?: string; stderr?: string } | undefined {
    if (argv[0] === 'find') {
      const root = argv[1]!;
      const maxDepth = Number(argv[argv.indexOf('-maxdepth') + 1]);
      const hidden = !argv.includes('.*');
      const rows: string[] = [];
      const all = [...[...s.dirs].map((d) => [d, 'd'] as const), ...[...s.files.keys()].map((f) => [f, 'f'] as const)];
      for (const [path, type] of all.sort()) {
        if (path === root || !path.startsWith(root === '/' ? '/' : `${root}/`)) continue;
        const rel = posix.relative(root, path);
        if (rel.split('/').length > maxDepth) continue;
        if (!hidden && rel.split('/').some((seg) => seg.startsWith('.'))) continue;
        rows.push(type, type, String(type === 'f' ? s.files.get(path)!.byteLength : 4096), '', rel);
      }
      return { exit: 0, stdout: rows.length ? `${rows.join('\0')}\0` : '' };
    }
    if (argv[0] !== 'sh' || argv[1] !== '-c') return undefined;
    const [script, , a, b, c, d] = argv.slice(2);
    const isDir = (x: string) => s.dirs.has(x);
    const exists = (x: string) => s.dirs.has(x) || s.files.has(x);
    const mkdirp = (x: string) => { for (let cur = x; cur !== '/' && !s.dirs.has(cur); cur = posix.dirname(cur)) s.dirs.add(cur); };
    switch (script) {
      case APPEND_SCRIPT: {
        if (isDir(b!)) { s.files.delete(a!); return { exit: FILE_EXIT.isDirectory }; }
        mkdirp(posix.dirname(b!));
        s.files.set(b!, Buffer.concat([s.files.get(b!) ?? Buffer.alloc(0), s.files.get(a!) ?? Buffer.alloc(0)]));
        s.files.delete(a!);
        return { exit: 0 };
      }
      case LINK_NOCLOBBER_SCRIPT: {
        if (!isDir(posix.dirname(b!))) { s.files.delete(a!); return { exit: FILE_EXIT.notDirectory }; }
        if (exists(b!)) { s.files.delete(a!); return { exit: FILE_EXIT.exists }; }
        s.files.set(b!, s.files.get(a!)!);
        s.files.delete(a!);
        return { exit: 0 };
      }
      case COPY_SCRIPT: {
        const [src, dest, rec, ow] = [a!, b!, c, d];
        if (!exists(src)) return { exit: FILE_EXIT.notFound };
        mkdirp(posix.dirname(dest));
        if (isDir(src)) {
          if (rec !== '1') return { exit: FILE_EXIT.isDirectory };
          if (ow !== '1' && exists(dest)) return { exit: FILE_EXIT.exists };
          mkdirp(dest);
          for (const dir of [...s.dirs]) if (dir.startsWith(`${src}/`)) s.dirs.add(dest + dir.slice(src.length));
          for (const [f, data] of [...s.files]) if (f.startsWith(`${src}/`)) s.files.set(dest + f.slice(src.length), data);
          return { exit: 0 };
        }
        if (isDir(dest)) return { exit: FILE_EXIT.destIsDirectory };
        if (ow !== '1' && exists(dest)) return { exit: FILE_EXIT.exists };
        s.files.set(dest, s.files.get(src)!);
        return { exit: 0 };
      }
      case MOVE_SCRIPT: {
        const [src, dest, ow] = [a!, b!, c];
        if (!exists(src)) return { exit: FILE_EXIT.notFound };
        if (ow !== '1' && exists(dest)) return { exit: FILE_EXIT.exists };
        if (isDir(dest) && !isDir(src)) return { exit: FILE_EXIT.destIsDirectory };
        mkdirp(posix.dirname(dest));
        s.files.set(dest, s.files.get(src)!);
        s.files.delete(src);
        return { exit: 0 };
      }
      case JOIN_PARTS_SCRIPT: {
        const parts = [...s.files.keys()].filter((f) => f.startsWith(`${b}/part-`)).sort();
        mkdirp(posix.dirname(a!));
        s.files.set(a!, Buffer.concat(parts.map((f) => s.files.get(f)!)));
        for (const f of parts) s.files.delete(f);
        s.dirs.delete(b!);
        return { exit: 0 };
      }
      default:
        return undefined;
    }
  }

  // ── processes ─────────────────────────────────────────────────────────────

  private startProc(s: FakeSandbox, body: { cmd: string[]; cwd?: string; env?: Record<string, string>; timeout_ms?: number }): FakeProc | Response {
    const run = this.parseRun(s, body.cmd);
    if (body.cwd && !s.dirs.has(body.cwd)) return err(400, 'process_start_failed', `chdir ${body.cwd}: no such file or directory`);
    let resolveExit!: () => void;
    const proc: FakeProc = {
      handle: `p_${Math.random().toString(16).slice(2, 18)}`, pid: 100 + s.procs.size, cmd: body.cmd,
      stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), running: true, exit_code: 0, timed_out: false, stdin: '',
      exited: new Promise<void>((r) => { resolveExit = r; }),
      finish: (exit, signal, timedOut) => {
        if (!proc.running) return;
        proc.running = false;
        proc.exit_code = exit;
        if (signal) proc.signal = signal;
        proc.timed_out = timedOut === true;
        resolveExit();
      },
    };
    s.procs.set(proc.handle, proc);
    const reply = run
      ? this.run({ command: run.command, cwd: body.cwd ?? '/', env: body.env ?? {}, timeoutMs: body.timeout_ms, sbx: s })
      : { exit_code: 127, stderr: 'not found\n' };
    if (reply.stdout) proc.stdout = Buffer.from(reply.stdout);
    if (reply.stderr) proc.stderr = Buffer.from(reply.stderr);
    const duration = reply.durationMs ?? 0;
    const deadline = body.timeout_ms && body.timeout_ms > 0 ? body.timeout_ms : Infinity;
    if (deadline < duration) setTimeout(() => proc.finish(137, 9, true), deadline);
    else if (duration !== Infinity) setTimeout(() => proc.finish(reply.exit_code ?? 0), duration);
    return proc;
  }

  private procRecord(proc: FakeProc) {
    return {
      handle: proc.handle, pid: proc.pid, cmd: proc.cmd, started_at: 1, running: proc.running,
      exit_code: proc.running ? 0 : proc.exit_code, ...(proc.signal ? { signal: proc.signal } : {}),
      exited_at: proc.running ? 0 : 2, pty: false, timed_out: proc.timed_out,
      stdout_len: proc.stdout.byteLength, stderr_len: proc.stderr.byteLength,
    };
  }

  private async processes(s: FakeSandbox, method: string, sub: string, q: URLSearchParams, body: unknown, signal?: AbortSignal): Promise<Response> {
    if (sub === '/processes' && method === 'POST') {
      const proc = this.startProc(s, body as { cmd: string[] });
      if (proc instanceof Response) return proc;
      return json(201, { handle: proc.handle, pid: proc.pid });
    }
    if (sub === '/processes' && method === 'GET') return json(200, { procs: [...s.procs.values()].map((p) => this.procRecord(p)) });
    const m = sub.match(/^\/processes\/([^/]+)(\/.*)?$/);
    const proc = m && s.procs.get(m[1]!);
    if (!proc) return err(404, 'process_not_found', 'process not found');
    const verb = m![2] ?? '';
    if (verb === '' && method === 'GET') {
      const waitMs = Number(q.get('wait_ms') ?? 0);
      if (waitMs > 0 && proc.running) await Promise.race([proc.exited, new Promise((r) => setTimeout(r, waitMs))]);
      return json(200, { ...this.procRecord(proc), ...(q.has('wait_ms') ? { wait_timed_out: proc.running } : {}) });
    }
    if (verb === '' && method === 'DELETE') {
      proc.finish(137, 9);
      return json(200, { ok: true, handle: proc.handle });
    }
    if (verb === '/stdin' && method === 'POST') {
      const b = body as { data: string; close?: boolean };
      // The real control plane answers a write to an exited process with an untyped 502.
      if (!proc.running && b.data) return err(502, 'guest_error', 'write |1: file already closed');
      proc.stdin += b.data;
      if (proc.cmd.at(-1) === 'cat') proc.stdout = Buffer.concat([proc.stdout, Buffer.from(b.data)]);
      if (b.close) proc.finish(0);
      return json(200, { written: Buffer.byteLength(b.data), closed: b.close === true });
    }
    if (verb === '/logs' && method === 'GET') {
      const so = Number(q.get('stdout_offset') ?? 0);
      const se = Number(q.get('stderr_offset') ?? 0);
      return json(200, {
        handle: proc.handle, stdout: proc.stdout.subarray(so).toString('base64'), stderr: proc.stderr.subarray(se).toString('base64'),
        stdout_offset: proc.stdout.byteLength, stderr_offset: proc.stderr.byteLength, stdout_dropped: 0, stderr_dropped: 0,
        running: proc.running, drained: !proc.running, exit_code: proc.exit_code,
      });
    }
    if (verb === '/stream' && method === 'GET') return this.stream(proc, Number(q.get('stdout_offset') ?? 0), Number(q.get('stderr_offset') ?? 0), signal);
    return err(404, 'not_found', `no route ${method} ${sub}`);
  }

  /** SSE: everything buffered past the offsets, then (when it exits) more output and the exit frame. */
  private stream(proc: FakeProc, so: number, se: number, signal?: AbortSignal): Response {
    const enc = new TextEncoder();
    const frame = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let outAt = so;
    let errAt = se;
    const body = new ReadableStream<Uint8Array>({
      start: async (ctl) => {
        const flush = () => {
          if (proc.stdout.byteLength > outAt) {
            ctl.enqueue(frame('stdout', { data: proc.stdout.subarray(outAt).toString('base64'), offset: proc.stdout.byteLength, dropped: 0 }));
            outAt = proc.stdout.byteLength;
          }
          if (proc.stderr.byteLength > errAt) {
            ctl.enqueue(frame('stderr', { data: proc.stderr.subarray(errAt).toString('base64'), offset: proc.stderr.byteLength, dropped: 0 }));
            errAt = proc.stderr.byteLength;
          }
        };
        flush();
        while (proc.running) {
          if (signal?.aborted) { ctl.close(); return; }
          await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 10))]);
          flush();
        }
        flush();
        ctl.enqueue(frame('exit', { exit_code: proc.exit_code, ...(proc.signal ? { signal: proc.signal } : {}), timed_out: proc.timed_out, stdout_offset: outAt, stderr_offset: errAt }));
        ctl.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  // ── files ─────────────────────────────────────────────────────────────────

  private filesRoute(s: FakeSandbox, method: string, sub: string, q: URLSearchParams, body: unknown): Response {
    const path = q.get('path') ?? '';
    const parentFile = () => {
      for (let cur = posix.dirname(path); cur !== '/'; cur = posix.dirname(cur)) if (s.files.has(cur)) return true;
      return false;
    };
    if (sub === '/files' && method === 'PUT') {
      if (s.dirs.has(path)) return err(409, 'not_a_file', `cannot write ${path}: it is a directory`);
      if (parentFile()) return err(409, 'not_a_directory', `cannot write ${path}: a component of the path is a regular file`);
      for (let cur = posix.dirname(path); cur !== '/'; cur = posix.dirname(cur)) s.dirs.add(cur);
      const data = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body as Uint8Array);
      s.files.set(path, data);
      return json(200, { ok: true, size: data.byteLength, mode: q.get('mode') ?? '644' });
    }
    if (sub === '/files' && method === 'GET') {
      if (s.dirs.has(path)) return err(404, 'not_found', 'is a directory');
      const data = s.files.get(path);
      if (!data) return err(404, 'path_not_found', `open ${path}: no such file or directory`);
      if (q.has('offset')) {
        const offset = Number(q.get('offset'));
        const limit = Number(q.get('limit'));
        const chunk = data.subarray(offset, offset + limit);
        return new Response(new Uint8Array(chunk), { status: 200, headers: { 'x-total-bytes': String(data.byteLength), 'x-pt-eof': String(offset + chunk.byteLength >= data.byteLength) } });
      }
      return new Response(new Uint8Array(data), { status: 200 });
    }
    if (sub === '/files' && method === 'DELETE') {
      if (s.files.delete(path)) return json(200, { ok: true });
      if (!s.dirs.has(path)) return err(404, 'path_not_found', `no such file or directory: ${path}`);
      const children = [...s.dirs, ...s.files.keys()].filter((x) => x.startsWith(`${path}/`));
      if (children.length && q.get('recurse') !== 'true') return err(409, 'directory_not_empty', `directory ${path} is not empty; pass recurse=true`);
      for (const x of children) { s.dirs.delete(x); s.files.delete(x); }
      s.dirs.delete(path);
      return json(200, { ok: true });
    }
    if (sub === '/files/stat' && method === 'GET') {
      if (s.dirs.has(path)) return json(200, { ok: true, exit_code: 0, size: 4096, mode: 493, mtime: 1_700_000_000_000, is_dir: true });
      const data = s.files.get(path);
      if (!data) return err(404, 'not_found', `stat ${path}: no such file or directory`);
      return json(200, { ok: true, exit_code: 0, size: data.byteLength, mode: 420, mtime: 1_700_000_000_000, is_dir: false });
    }
    if (sub === '/files/list' && method === 'GET') {
      if (s.files.has(path)) return err(404, 'not_found', `open ${path}: not a directory`);
      if (!s.dirs.has(path)) return err(404, 'not_found', `open ${path}: no such file or directory`);
      const prefix = path === '/' ? '/' : `${path}/`;
      const entries = [
        ...[...s.dirs].filter((d) => d !== path && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')).map((d) => ({ name: posix.basename(d), size: 4096, mode: 493, is_dir: true })),
        ...[...s.files].filter(([f]) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/')).map(([f, data]) => ({ name: posix.basename(f), size: data.byteLength, mode: 420, is_dir: false })),
      ];
      return json(200, entries.length ? { ok: true, entries } : { ok: true });
    }
    if (sub === '/files/mkdir' && method === 'POST') {
      if (s.files.has(path) || parentFile()) return err(409, 'not_a_directory', `cannot mkdir ${path}: a component of the path is a regular file, not a directory`);
      for (let cur = path; cur !== '/'; cur = posix.dirname(cur)) s.dirs.add(cur);
      return json(200, { ok: true });
    }
    return err(404, 'not_found', `no route ${method} ${sub}`);
  }
}
