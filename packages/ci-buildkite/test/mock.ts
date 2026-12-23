// In-process mocks of the Buildkite agent-metrics + REST APIs and the Platinum
// runner API, on one Bun.serve port each. Tests drive their state directly.

export interface MockJob {
  id: string;
  state: string;
  type?: string;
  agent_query_rules?: string[];
}
export interface MockBuild {
  number: number;
  created_at: string;
  /** The REST build's branch and pull request (null when the build is not for one). */
  branch?: string;
  pull_request?: { id: string; base?: string; repository?: string } | null;
  /** What created the build: webhook, schedule, ui, api, trigger_job. */
  source?: string;
  pipeline: { slug: string; default_branch?: string };
  jobs: MockJob[];
}

export class MockBuildkite {
  builds: MockBuild[] = [];
  metrics = { scheduled: 0, running: 0, waiting: 0, idle: 0, busy: 0 };
  pageSize = 100;
  requests: Array<{ path: string; auth: string | null; query: string }> = [];
  failNext = 0;
  server = Bun.serve({
    port: 0,
    fetch: (req) => this.handle(req),
  });
  get url(): string { return `http://127.0.0.1:${this.server.port}`; }

  private handle(req: Request): Response {
    const u = new URL(req.url);
    this.requests.push({ path: u.pathname, auth: req.headers.get('authorization'), query: u.search });
    if (this.failNext > 0) { this.failNext--; return new Response('boom', { status: 502 }); }
    if (u.pathname === '/v3/metrics/queue') {
      if (req.headers.get('authorization') !== 'Token agent-tok') return new Response('{"message":"unauthorized"}', { status: 401 });
      return Response.json({
        agents: { idle: this.metrics.idle, busy: this.metrics.busy, total: this.metrics.idle + this.metrics.busy },
        jobs: { scheduled: this.metrics.scheduled, running: this.metrics.running, waiting: this.metrics.waiting, total: 0 },
        organization: { slug: 'acme' },
      });
    }
    const m = /^\/v2\/organizations\/([^/]+)\/builds$/.exec(u.pathname);
    if (m) {
      if (req.headers.get('authorization') !== 'Bearer api-tok') return new Response('{"message":"unauthorized"}', { status: 401 });
      const states = u.searchParams.getAll('state[]');
      const matching = this.builds.filter((b) => {
        const bs = b.jobs.some((j) => j.state === 'scheduled') ? 'scheduled' : 'running';
        return states.length === 0 || states.includes(bs);
      });
      // Newest first, like the real API.
      const sorted = [...matching].sort((a, b) => b.created_at.localeCompare(a.created_at));
      const page = Number(u.searchParams.get('page') ?? '1');
      const slice = sorted.slice((page - 1) * this.pageSize, page * this.pageSize);
      const headers: Record<string, string> = {};
      if (page * this.pageSize < sorted.length) {
        const next = new URL(u);
        next.searchParams.set('page', String(page + 1));
        headers.link = `<${next}>; rel="next"`;
      }
      return Response.json(slice.map((b) => ({ ...b, jobs: b.jobs.map((j) => ({ type: 'script', ...j })) })), { headers });
    }
    return new Response('not found', { status: 404 });
  }

  stop(): void { this.server.stop(true); }
}

export interface MockSandbox {
  id: string;
  state: string;
  body: any;
  procs: Map<string, { cmd: string[]; env: Record<string, string>; timeout_ms: number; running: boolean; exit_code: number; signal?: number; timed_out?: boolean; stdout: string }>;
  finished?: boolean;
  deleted?: boolean;
}

export class MockPlatinum {
  sandboxes = new Map<string, MockSandbox>();
  calls: Array<{ method: string; path: string; body?: any; query: string }> = [];
  /** Exit status the next started process reports (per sandbox order). */
  exitCodes: number[] = [];
  /** Exit codes by job id, for jobs that run at the same time: their VMs come up in any order. */
  exitCodeOf: Record<string, number> = {};
  /** Respond to POST /v1/sandboxes with this status instead (once each). */
  createFailures: number[] = [];
  /** Make the VM but lose the answer (502) for the next N creates. */
  createLost = 0;
  /** Idempotency-Key -> the VM its create made. */
  createKeys = new Map<string, string>();
  createHeaders: string[] = [];
  /** Answer the next create 503 cache_bind_failed with deleted: true (the API made and removed its VM). */
  createDeletedAgain = 0;
  finishStatus = 200;
  createState = 'running';
  /** Hold processes running until released. */
  holdProcesses = false;
  private n = 0;
  server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) });
  get url(): string { return `http://127.0.0.1:${this.server.port}`; }

  release(id?: string, exitCode?: number): void {
    for (const s of this.sandboxes.values()) {
      if (id && s.id !== id) continue;
      for (const p of s.procs.values()) {
        if (p.running) { p.running = false; if (exitCode !== undefined) p.exit_code = exitCode; }
      }
    }
  }

  calledFinish(): Array<{ id: string; success: boolean }> {
    return this.calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/runner/finish'))
      .map((c) => ({ id: c.path.split('/')[3]!, success: c.body.success }));
  }
  creates(): any[] { return this.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sandboxes').map((c) => c.body); }

  private async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const body = req.method === 'POST' || req.method === 'PATCH' ? await req.json().catch(() => undefined) : undefined;
    this.calls.push({ method: req.method, path: u.pathname, body, query: u.search });
    if (req.headers.get('authorization') !== 'Bearer pt-key') return Response.json({ error: 'unauthorized' }, { status: 401 });
    const parts = u.pathname.split('/').filter(Boolean); // v1 sandboxes :id ...
    if (parts[0] !== 'v1' || parts[1] !== 'sandboxes') return new Response('nf', { status: 404 });

    if (req.method === 'POST' && parts.length === 2) {
      const key = req.headers.get('idempotency-key') ?? '';
      this.createHeaders.push(key);
      const made = key ? this.createKeys.get(key) : undefined;
      if (made && !this.sandboxes.get(made)?.deleted) {
        return Response.json({ id: made, state: 'running', api_url: this.url, replayed: true, runner: { caches: [] } }, { status: 200 });
      }
      const fail = this.createFailures.shift();
      if (fail) return Response.json({ error: 'no capacity', code: 'capacity' }, { status: fail });
      if (this.createDeletedAgain > 0) {
        this.createDeletedAgain--;
        return Response.json({ error: 'caches not attached', code: 'cache_bind_failed', sandbox_id: 'sbx_gone', deleted: true }, { status: 503 });
      }
      const id = `sbx_${++this.n}`;
      this.sandboxes.set(id, { id, state: this.createState, body, procs: new Map() });
      if (key) this.createKeys.set(key, id);
      if (this.createLost > 0) { this.createLost--; return Response.json({ error: 'bad gateway' }, { status: 502 }); }
      return Response.json({
        id, state: this.createState, api_url: this.url,
        expires_at: '2026-12-03T13:00:00Z',
        runner: { size: body.runner.size, image: body.runner.image, expires_at: '2026-12-03T13:00:00Z',
          caches: (body.runner.caches ?? []).map((c: any) => ({ ...c, volume_id: `vol_${c.tag}`, fork_volume_id: `vol_${c.tag}_f${id}` })) },
      }, { status: 201 });
    }
    const s = this.sandboxes.get(parts[2]!);
    if (!s || s.deleted) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });

    if (req.method === 'GET' && parts.length === 3) {
      if (s.state !== 'running') s.state = 'running'; // becomes running on the next poll
      return Response.json({ id: s.id, state: s.state });
    }
    if (req.method === 'DELETE' && parts.length === 3) { s.deleted = true; return Response.json({ ok: true }); }
    if (parts[3] === 'runner' && parts[4] === 'finish' && req.method === 'POST') {
      if (this.finishStatus !== 200) return Response.json({ error: 'finish broke' }, { status: this.finishStatus });
      s.finished = true; s.deleted = true;
      return Response.json({ ok: true, promoted: body.success });
    }
    if (parts[3] === 'processes') {
      if (req.method === 'POST' && parts.length === 4) {
        const h = `p${s.procs.size + 1}`;
        const exit = this.exitCodeOf[body.env?.BK_JOB_ID] ?? this.exitCodes.shift() ?? 0;
        s.procs.set(h, { cmd: body.cmd, env: body.env, timeout_ms: body.timeout_ms, running: this.holdProcesses, exit_code: exit, stdout: `agent output for ${s.id}\n` });
        return Response.json({ handle: h, pid: 42 });
      }
      if (req.method === 'GET' && parts.length === 4) {
        return Response.json({ procs: [...s.procs.entries()].map(([handle, p]) => ({ handle, ...p })) });
      }
      const p = s.procs.get(parts[4]!);
      if (!p) return Response.json({ error: 'no such process', code: 'process_not_found' }, { status: 404 });
      if (req.method === 'GET' && parts.length === 5) {
        // A short server-side hold so tests that release later still finish quickly.
        const wait = Number(u.searchParams.get('wait_ms') ?? '0');
        const until = Date.now() + Math.min(wait, 50);
        while (p.running && Date.now() < until) await Bun.sleep(5);
        return Response.json({ handle: parts[4], running: p.running, exit_code: p.running ? 0 : p.exit_code, ...(p.signal ? { signal: p.signal } : {}), ...(p.timed_out !== undefined ? { timed_out: p.timed_out } : {}) });
      }
      if (req.method === 'GET' && parts[5] === 'logs') {
        return Response.json({ stdout: p.stdout, stderr: '', stdout_offset: p.stdout.length, stderr_offset: 0, running: p.running, exit_code: p.exit_code });
      }
    }
    return new Response('nf', { status: 404 });
  }

  stop(): void { this.server.stop(true); }
}
