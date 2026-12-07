// A small Platinum API client: only the routes the executor uses, no
// dependencies, runs on Node >= 18 and Bun.

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) { super(message); }
}

/** Network-level failure (connection refused/reset, timeout): no HTTP status. */
export class TransportError extends Error {}

export type CacheMount = { tag: string; path: string; volume_id?: string; fork_volume_id?: string };

export type CreatedRunner = {
  id: string;
  state: string;
  api_url?: string;
  expires_at?: string | null;
  runner?: { size: string; image: string; expires_at?: string | null; caches?: CacheMount[] };
};

export type SandboxState = { id: string; state: string; errorMessage?: string | null; error_message?: string | null };

export type SseEvent = { event: string; data: string; id?: string };

export type ProcRecord = {
  handle: string;
  running: boolean;
  exit_code?: number | null;
  signal?: string | number | null;
  timed_out?: boolean;
};

export const USER_AGENT = 'platinum-gitlab-executor/0.1.0';

/**
 * The sandbox create response names the API origin that owns the sandbox
 * (its region). Follow it only when it is the configured host or a sibling of
 * it under the same parent domain, and never from https down to http (except
 * loopback, for local development): a response must not be able to send the
 * key anywhere else.
 */
export function pinnableOrigin(configured: string, candidate: string): string | null {
  let home: URL, target: URL;
  try { home = new URL(configured); target = new URL(candidate.trim()); } catch { return null; }
  if (target.username || target.password) return null;
  const host = target.hostname.toLowerCase();
  const homeHost = home.hostname.toLowerCase();
  const loop = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  if (target.protocol === 'http:') {
    if (!loop(host) && home.protocol !== 'http:') return null;
  } else if (target.protocol !== 'https:') return null;
  const o = target.origin;
  if (host === homeHost) return o;
  if (loop(host) && loop(homeHost)) return o;
  if (/^[\d.]+$/.test(host) || host.includes(':') || /^[\d.]+$/.test(homeHost) || homeHost.includes(':')) return null;
  const labels = homeHost.split('.');
  const parent = labels.length > 2 ? labels.slice(1).join('.') : homeHost;
  return host === parent || host.endsWith('.' + parent) ? o : null;
}

function retryAfterMs(h: string | null): number | null {
  if (!h) return null;
  const n = Number(h);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}

export class PlatinumApi {
  constructor(
    readonly baseUrl: string,
    private token: string | null,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    readonly timeoutMs = 90_000,
  ) {}

  withToken(token: string): PlatinumApi { return new PlatinumApi(this.baseUrl, token, this.fetchFn, this.timeoutMs); }
  withBase(url: string): PlatinumApi { return new PlatinumApi(url.replace(/\/+$/, ''), this.token, this.fetchFn, this.timeoutMs); }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      'user-agent': USER_AGENT,
      accept: 'application/json',
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(extra ?? {}),
    };
  }

  async raw(method: string, path: string, init: { body?: BodyInit; json?: unknown; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Response> {
    const headers = this.headers(init.headers);
    let body = init.body;
    if (init.json !== undefined) { body = JSON.stringify(init.json); headers['content-type'] = 'application/json'; }
    const signals: AbortSignal[] = [];
    if (init.timeoutMs !== 0) signals.push(AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs));
    if (init.signal) signals.push(init.signal);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    try {
      return await this.fetchFn(this.baseUrl + path, { method, headers, body, signal });
    } catch (e: any) {
      if (init.signal?.aborted) throw e;
      throw new TransportError(`${method} ${path}: ${e?.message ?? e}`);
    }
  }

  async json<T>(method: string, path: string, init: Parameters<PlatinumApi['raw']>[2] = {}): Promise<T> {
    const r = await this.raw(method, path, init);
    const text = await r.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    if (!r.ok) {
      const msg = data?.message ?? data?.error?.message ?? (typeof data?.error === 'string' ? data.error : null) ?? text.slice(0, 300);
      const code = data?.code ?? data?.error?.code ?? null;
      throw new ApiError(r.status, code, `${method} ${path}: ${r.status} ${msg || r.statusText}`, retryAfterMs(r.headers.get('retry-after')));
    }
    return data as T;
  }

  // ── auth ────────────────────────────────────────────────────────────
  oidcExchange(token: string): Promise<{ api_key: string; expires_at: string; org_id: string; scopes: string[] }> {
    return this.json('POST', '/v1/auth/oidc/exchange', { json: { token } });
  }

  // ── runner VMs ──────────────────────────────────────────────────────
  createRunner(body: Record<string, unknown>, idempotencyKey: string): Promise<CreatedRunner> {
    return this.json('POST', '/v1/sandboxes?wait_for_state=running&wait_timeout_ms=55000', {
      json: body, headers: { 'idempotency-key': idempotencyKey }, timeoutMs: 120_000,
    });
  }
  getSandbox(id: string): Promise<SandboxState> {
    return this.json('GET', `/v1/sandboxes/${encodeURIComponent(id)}`);
  }
  finishRunner(id: string, success: boolean): Promise<unknown> {
    return this.json('POST', `/v1/sandboxes/${encodeURIComponent(id)}/runner/finish`, { json: { success }, timeoutMs: 300_000 });
  }
  deleteSandbox(id: string): Promise<unknown> {
    return this.json('DELETE', `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  // ── files + processes (the ordinary sandbox routes) ─────────────────
  writeFile(id: string, path: string, content: string | Uint8Array, mode = '0700'): Promise<unknown> {
    const q = `path=${encodeURIComponent(path)}&mode=${mode}`;
    return this.json('PUT', `/v1/sandboxes/${encodeURIComponent(id)}/files?${q}`, {
      body: content, headers: { 'content-type': 'application/octet-stream' }, timeoutMs: 180_000,
    });
  }
  /**
   * Starts a process. With `idempotencyKey`, a retry of a start whose answer
   * was lost is answered the original handle (`replayed`), never a second
   * process; `idempotency_key` in the answer is the API confirming it honoured
   * the key (an API that predates keys leaves it out).
   */
  startProcess(id: string, body: { cmd: string[]; cwd?: string; env?: Record<string, string>; timeout_ms?: number }, idempotencyKey?: string):
    Promise<{ handle: string; pid: number; replayed?: boolean; idempotency_key?: string }> {
    return this.json('POST', `/v1/sandboxes/${encodeURIComponent(id)}/processes`, {
      json: body, ...(idempotencyKey ? { headers: { 'idempotency-key': idempotencyKey } } : {}),
    });
  }
  /** Every process the guest's registry holds, exited ones included (retained ~10 minutes). */
  listProcesses(id: string): Promise<{ procs: Array<{ handle: string; pid: number; cmd?: string[]; running: boolean }> }> {
    return this.json('GET', `/v1/sandboxes/${encodeURIComponent(id)}/processes`);
  }
  waitProcess(id: string, handle: string, waitMs: number): Promise<ProcRecord & { wait_timed_out?: boolean }> {
    return this.json('GET', `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}?wait_ms=${waitMs}`, { timeoutMs: waitMs + 30_000 });
  }
  signalProcess(id: string, handle: string, signal: string): Promise<unknown> {
    return this.json('POST', `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}/signal`, { json: { signal, group: true } });
  }
  killProcess(id: string, handle: string): Promise<unknown> {
    return this.json('DELETE', `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}`);
  }

  /** Opens the SSE tail of a process from the given absolute offsets. */
  async *streamProcess(id: string, handle: string, from: { stdout: number; stderr: number }, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const q = `encoding=base64&max_seconds=1800&stdout_offset=${from.stdout}&stderr_offset=${from.stderr}`;
    const r = await this.raw('GET', `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}/stream?${q}`, {
      headers: { accept: 'text/event-stream' }, timeoutMs: 0, signal,
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      let data: any = null; try { data = JSON.parse(text); } catch { /* */ }
      throw new ApiError(r.status, data?.code ?? null, `stream ${handle}: ${r.status} ${data?.message ?? data?.error ?? text.slice(0, 200)}`, retryAfterMs(r.headers.get('retry-after')));
    }
    if (!r.body) throw new TransportError(`stream ${handle}: no body`);
    yield* parseSse(r.body);
  }
}

/** Server-Sent Events from a byte stream. Comment frames (keepalives) are skipped. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const dec = new TextDecoder();
  const reader = body.getReader();
  let buf = '';
  let event = 'message';
  let data: string[] = [];
  let id: string | undefined;
  const flush = (): SseEvent | null => {
    if (data.length === 0) { event = 'message'; id = undefined; return null; }
    const ev: SseEvent = { event, data: data.join('\n'), ...(id !== undefined ? { id } : {}) };
    event = 'message'; data = []; id = undefined;
    return ev;
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.search(/\r?\n|\r/)) >= 0) {
        const line = buf.slice(0, nl);
        const sepLen = buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1;
        // A lone \r at the very end might be the first half of \r\n.
        if (buf[nl] === '\r' && nl + 1 === buf.length) break;
        buf = buf.slice(nl + sepLen);
        if (line === '') { const ev = flush(); if (ev) yield ev; continue; }
        if (line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const field = c < 0 ? line : line.slice(0, c);
        let value = c < 0 ? '' : line.slice(c + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
        else if (field === 'id') id = value;
      }
    }
    // An event not terminated by a blank line is incomplete (the connection
    // was cut mid-frame) and is dropped, as the SSE spec says: the caller
    // resumes from the last complete chunk's offset and loses nothing.
  } finally {
    reader.releaseLock();
  }
}
