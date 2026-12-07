// A mock Platinum API for the executor tests. It implements the routes the
// executor calls, per the runner contract, and RUNS uploaded scripts with the
// local bash (in a temp dir standing in for the VM), so a test sees exactly
// what a script printed and how it exited.

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

export type Call = { method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: any };

type Proc = {
  handle: string;
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  running: boolean;
  done: Promise<void>;
  kill?: (sig: string) => void;
  signals: string[];
  cmd?: string[];
};

export type MockOptions = {
  /** Status codes to answer the first N creates with (e.g. [429, 503]). */
  createFailures?: number[];
  /** State the create returns; GET returns 'running' after `getsUntilRunning` polls. */
  createState?: string;
  getsUntilRunning?: number;
  finalState?: string;
  /** Cut each stream after this many bytes of output (tests resume). */
  cutStreamAfterBytes?: number;
  /** Emit an `end` frame (the 30-minute cap) before the first exit. */
  endBeforeExit?: boolean;
  oidc?: { token: string; key: string; ttlMs?: number } | null;
  /** Answer every OIDC exchange with this status (an API that is down). */
  exchangeStatus?: number;
  apiKey?: string;
  finishStatus?: number;
  apiUrlInResponse?: string;
  /**
   * What the first N keyed process starts get: a status (refused before any
   * process started), 'lost' (the process starts, its answer is lost: 502),
   * or 'unknown' (the process starts, the server never records its answer, so
   * a retry with the key is 409 idempotency_in_progress).
   */
  startFailures?: Array<number | 'lost' | 'unknown'>;
  /** An API that predates process start keys: the header is ignored. */
  ignoreProcessKeys?: boolean;
  /** The API runs every process under this argv prefix (as it does `env -u KEY` for unset sandbox env keys). */
  argvPrefix?: string[];
};

export class MockApi {
  calls: Call[] = [];
  exchanges = 0;
  files = new Map<string, Buffer>();
  procs = new Map<string, Proc>();
  sandboxes = new Map<string, { id: string; state: string; body: any; gets: number; deleted: boolean; finished?: boolean }>();
  idem = new Map<string, string>();
  procIdem = new Map<string, { body: string; handle: string | null }>();
  /** The process list answers empty (tests the keyed retry without the list's help). */
  procsHiddenFromList = false;
  starts = 0;
  vmRoot = mkdtempSync(join(tmpdir(), 'pt-gitlab-vm-'));
  server: ReturnType<typeof Bun.serve>;
  private n = 0;
  private createFailures: number[];
  private ended = new Set<string>();

  constructor(readonly opts: MockOptions = {}) {
    this.createFailures = [...(opts.createFailures ?? [])];
    this.server = Bun.serve({ port: 0, idleTimeout: 30, fetch: (req) => this.handle(req) });
  }

  get url(): string { return `http://127.0.0.1:${this.server.port}`; }
  stop(): void { this.server.stop(true); }
  callsTo(method: string, re: RegExp): Call[] { return this.calls.filter((c) => c.method === method && re.test(c.path)); }

  private authOk(req: Request): boolean {
    const h = req.headers.get('authorization') ?? '';
    const keys = [this.opts.apiKey ?? 'pt_test_key', this.opts.oidc?.key].filter(Boolean);
    return keys.some((k) => h === `Bearer ${k}`);
  }

  private async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const ct = req.headers.get('content-type') ?? '';
    let body: any = null;
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      const buf = Buffer.from(await req.arrayBuffer());
      body = ct.includes('json') ? JSON.parse(buf.toString() || 'null') : buf;
    }
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    this.calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers, body });
    const json = (d: unknown, status = 200, h: Record<string, string> = {}) => Response.json(d, { status, headers: h });
    const p = u.pathname;

    if (req.method === 'POST' && p === '/v1/auth/oidc/exchange') {
      if (this.opts.exchangeStatus) return json({ error: 'unavailable' }, this.opts.exchangeStatus);
      if (!this.opts.oidc || body?.token !== this.opts.oidc.token) return json({ error: 'no trust matches this token', code: 'oidc_no_trust' }, 403);
      this.exchanges++;
      return json({ api_key: this.opts.oidc.key, expires_at: new Date(Date.now() + (this.opts.oidc.ttlMs ?? 3600e3)).toISOString(), org_id: 'org_test', scopes: ['sandboxes:*'] });
    }
    if (!this.authOk(req)) return json({ error: 'unauthorized' }, 401);

    if (req.method === 'POST' && p === '/v1/sandboxes') {
      const f = this.createFailures.shift();
      if (f) return json({ error: 'busy', code: 'capacity' }, f, f === 429 ? { 'retry-after': '0' } : {});
      const key = headers['idempotency-key'];
      if (key && this.idem.has(key)) return json(this.view(this.sandboxes.get(this.idem.get(key)!)!), 201);
      const id = `sbx_${++this.n}`;
      const sb = { id, state: this.opts.createState ?? 'running', body, gets: 0, deleted: false };
      this.sandboxes.set(id, sb);
      if (key) this.idem.set(key, id);
      return json(this.view(sb), 201);
    }
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)$/))) {
      const sb = this.sandboxes.get(m[1]!);
      if (!sb || sb.deleted) return json({ error: 'not found', code: 'sandbox_not_found' }, 404);
      if (req.method === 'GET') {
        sb.gets++;
        if (sb.state !== 'running' && sb.gets >= (this.opts.getsUntilRunning ?? 1)) sb.state = this.opts.finalState ?? 'running';
        return json({ id: sb.id, state: sb.state, errorMessage: sb.state.startsWith('failed') ? 'boom' : null });
      }
      if (req.method === 'DELETE') { sb.deleted = true; return json({ ok: true }); }
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/runner\/finish$/)) && req.method === 'POST') {
      const sb = this.sandboxes.get(m[1]!);
      if (!sb || sb.deleted) return json({ error: 'not found' }, 404);
      if (this.opts.finishStatus === 502) return json({ id: sb.id, deleted: false, error: 'the VM could not be deleted', code: 'delete_failed' }, 502);
      if (this.opts.finishStatus && this.opts.finishStatus !== 200) return json({ error: 'finish failed' }, this.opts.finishStatus);
      if (!sb.body?.runner) return json({ error: 'this sandbox is not a runner VM', code: 'not_a_runner' }, 409);
      sb.finished = true; sb.deleted = true;
      return json({ id: sb.id, success: body?.success === true, deleted: true, finished_at: new Date().toISOString(), caches: [] });
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/files$/)) && req.method === 'PUT') {
      this.files.set(u.searchParams.get('path')!, body as Buffer);
      return json({ ok: true });
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/processes$/)) && req.method === 'POST') {
      const key = this.opts.ignoreProcessKeys ? undefined : headers['idempotency-key'];
      if (key) {
        const prev = this.procIdem.get(key);
        if (prev && prev.body !== JSON.stringify(body)) return json({ error: 'key reused', code: 'idempotency_key_reused' }, 422);
        if (prev && prev.handle === null) return json({ error: 'in progress', code: 'idempotency_in_progress' }, 409);
        if (prev) return json({ handle: prev.handle, pid: 1, pty: false, replayed: true, idempotency_key: key });
      }
      const f = (this.opts.startFailures ??= []).shift();
      if (typeof f === 'number') return json({ error: 'busy' }, f);
      this.starts++;
      const r = this.start(body.cmd as string[]);
      if (key) this.procIdem.set(key, { body: JSON.stringify(body), handle: f === 'unknown' ? null : r.handle });
      if (f === 'lost' || f === 'unknown') return json({ error: 'bad gateway' }, 502);
      return json({ ...r, ...(key ? { replayed: false, idempotency_key: key } : {}) }, 201);
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/processes$/)) && req.method === 'GET') {
      if (this.procsHiddenFromList) return json({ procs: [] });
      // Listed as the guest records them: under the API's own prefix when it sets one (env -u for unset keys).
      return json({ procs: [...this.procs.values()].map((x) => ({ handle: x.handle, pid: 1, cmd: [...(this.opts.argvPrefix ?? []), ...(x.cmd ?? [])], running: x.running })) });
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/processes\/([^/]+)\/stream$/))) {
      const pr = this.procs.get(m[2]!);
      if (!pr) return json({ error: 'no such process' }, 404);
      return this.stream(pr, Number(u.searchParams.get('stdout_offset') ?? 0), Number(u.searchParams.get('stderr_offset') ?? 0));
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/processes\/([^/]+)\/signal$/)) && req.method === 'POST') {
      const pr = this.procs.get(m[2]!);
      pr?.signals.push(String(body.signal));
      pr?.kill?.(String(body.signal));
      return json({ ok: true });
    }
    if ((m = p.match(/^\/v1\/sandboxes\/([^/]+)\/processes\/([^/]+)$/))) {
      const pr = this.procs.get(m[2]!);
      if (!pr) return json({ error: 'no such process' }, 404);
      if (req.method === 'DELETE') { pr.kill?.('KILL'); return json({ ok: true }); }
      const wait = Number(u.searchParams.get('wait_ms') ?? 0);
      if (wait) await Promise.race([pr.done, Bun.sleep(wait)]);
      return json({ handle: pr.handle, running: pr.running, exit_code: pr.exitCode });
    }
    return json({ error: `mock: no route ${req.method} ${p}` }, 404);
  }

  private view(sb: { id: string; state: string; body: any }) {
    const r = sb.body?.runner;
    return {
      id: sb.id, state: sb.state, host_id: 'h1',
      ...(this.opts.apiUrlInResponse ? { api_url: this.opts.apiUrlInResponse } : {}),
      expires_at: new Date(Date.now() + (r?.ttl_seconds ?? 3600) * 1000).toISOString(),
      ...(r ? { runner: { size: r.size, image: r.image ?? 'ubuntu-2404', caches: (r.caches ?? []).map((c: any, i: number) => ({ ...c, volume_id: `vol_${i}`, fork_volume_id: `fork_${i}` })) } } : {}),
    };
  }

  /** Runs the executor's wrapper with local bash; the uploaded script comes from `files`. */
  private start(cmd: string[]) {
    const handle = `p${++this.n}`;
    const pr: Proc = { handle, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: null, running: true, done: Promise.resolve(), signals: [], cmd };
    this.procs.set(handle, pr);
    if (cmd[0] === 'bash' && cmd[1] === '-c') {
      const guestPath = cmd[4]!;
      const local = join(this.vmRoot, guestPath);
      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, this.files.get(guestPath) ?? Buffer.alloc(0), { mode: 0o700 });
      // Its own session, so a signal reaches the whole group (the guest's
      // proc_signal with group:true), not only the wrapper shell.
      const child = Bun.spawn(['setsid', 'bash', '-c', cmd[2]!, cmd[3]!, local], { stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' } });
      pr.kill = (sig) => { try { process.kill(-child.pid, sig === 'KILL' ? 'SIGKILL' : 'SIGTERM'); } catch { /* gone */ } };
      const pump = async (s: ReadableStream<Uint8Array>, k: 'stdout' | 'stderr') => {
        for await (const chunk of s) pr[k] = Buffer.concat([pr[k], Buffer.from(chunk)]);
      };
      pr.done = Promise.all([pump(child.stdout, 'stdout'), pump(child.stderr, 'stderr'), child.exited]).then(([, , code]) => {
        pr.exitCode = child.signalCode ? null : code; pr.running = false;
      });
    } else {
      pr.running = false; pr.exitCode = 0;   // dockerd and anything else: a no-op
    }
    return { handle, pid: 1000 + this.n };
  }

  private stream(pr: Proc, outOff: number, errOff: number): Response {
    const enc = new TextEncoder();
    const self = this;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const send = (event: string, d: unknown) => ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`));
        ctrl.enqueue(enc.encode(': hello\n\n'));
        for (;;) {
          let progressed = false;
          for (const k of ['stdout', 'stderr'] as const) {
            const off = k === 'stdout' ? outOff : errOff;
            const buf = pr[k];
            if (buf.length > off) {
              let chunk = buf.subarray(off);
              const cut = self.opts.cutStreamAfterBytes;
              if (cut && sent + chunk.length > cut) chunk = chunk.subarray(0, Math.max(1, cut - sent));
              const next = off + chunk.length;
              send(k, { type: k, data: chunk.toString('base64'), encoding: 'base64', offset: next });
              sent += chunk.length;
              if (k === 'stdout') outOff = next; else errOff = next;
              progressed = true;
              if (cut && sent >= cut) {
                // A torn frame, then the connection drops.
                ctrl.enqueue(enc.encode('event: stdout\ndata: {"type":"std'));
                ctrl.close();
                return;
              }
            }
          }
          if (!pr.running && !progressed && outOff >= pr.stdout.length && errOff >= pr.stderr.length) {
            if (self.opts.endBeforeExit && !self.ended.has(pr.handle)) {
              self.ended.add(pr.handle);
              send('end', { type: 'end', reason: 'max_duration', stdout_offset: outOff, stderr_offset: errOff });
            } else {
              send('exit', { type: 'exit', exit_code: pr.exitCode, ...(pr.exitCode === null ? { signal: 'SIGTERM' } : {}), stdout_offset: outOff, stderr_offset: errOff });
            }
            ctrl.close();
            return;
          }
          if (!progressed) await Bun.sleep(10);
        }
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }
}
