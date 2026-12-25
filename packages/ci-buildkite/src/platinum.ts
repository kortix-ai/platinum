// The slice of the Platinum API the scaler drives, over plain fetch so the
// scaler ships as one file with no dependencies.
//
//   POST   /v1/sandboxes                      { runner: {...} }  create a runner VM
//   GET    /v1/sandboxes/:id                                     poll until running
//   POST   /v1/sandboxes/:id/processes        start the agent as a managed process
//   GET    /v1/sandboxes/:id/processes/:h     ?wait_ms= block until it exits
//   GET    /v1/sandboxes/:id/processes/:h/logs  tail on failure
//   POST   /v1/sandboxes/:id/runner/finish    { success } promote or discard caches, delete
//   DELETE /v1/sandboxes/:id                  fallback cleanup (caches discarded)
//
// A created sandbox may live in another region; every later call goes to the
// `api_url` the create returned.

import type { CacheSpec, RunnerImage, RunnerSize } from './config.ts';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class PlatinumApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    message: string,
    public readonly body?: unknown,
  ) { super(message); }
  /** Worth retrying the same call: network failure, 429 or a 5xx. */
  get transient(): boolean { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

export interface RunnerCreate {
  size: RunnerSize;
  image: RunnerImage;
  caches: CacheSpec[];
  ttlSeconds: number;
  metadata: Record<string, string>;
  sshKeys: string[];
}

export interface CreatedRunner {
  id: string;
  state: string;
  apiUrl: string;
  expiresAt?: string;
  caches: Array<{ tag: string; path: string; volume_id?: string; fork_volume_id?: string }>;
}

export interface ProcessRecord {
  handle: string;
  running: boolean;
  exit_code: number;
  signal?: number;
  timed_out?: boolean;
}

/** Server-side hold on GET /processes/:h?wait_ms (the API's edge cap is 55 s). */
const PROC_WAIT_MS = 55_000;
/** Server-side hold on POST /v1/sandboxes?wait_for_state=running. */
const CREATE_WAIT_MS = 60_000;

export interface PlatinumClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  userAgent?: string;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Accept a regional api_url only when it shares the configured host or its
 * parent domain and does not downgrade https to http (except loopback).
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

export class PlatinumClient {
  private readonly f: FetchLike;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: PlatinumClientOptions) {
    this.f = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get baseUrl(): string { return this.o.baseUrl; }

  async request<T>(method: string, path: string, opts: {
    base?: string; body?: unknown; query?: Record<string, string | number>; timeoutMs?: number; headers?: Record<string, string>;
  } = {}): Promise<T> {
    const rawBase = opts.base ?? this.o.baseUrl;
    const safeBase = opts.base ? (pinnableOrigin(this.o.baseUrl, opts.base) ?? this.o.baseUrl) : rawBase;
    // Joined as strings: `new URL('/v1/…', base)` would drop a path prefix on base.
    const url = new URL(safeBase.replace(/\/+$/, '') + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await this.f(url, {
        method,
        headers: {
          authorization: `Bearer ${this.o.apiKey}`,
          'user-agent': this.o.userAgent ?? 'platinum-buildkite-scaler/0.1',
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(opts.headers ?? {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      throw new PlatinumApiError(0, 'network', `${method} ${url.pathname}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    let parsed: unknown = undefined;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    if (!res.ok) {
      const p = parsed as { error?: string; code?: string } | undefined;
      const msg = typeof p === 'object' && p && typeof p.error === 'string' ? p.error : text.slice(0, 300);
      throw new PlatinumApiError(res.status, typeof p === 'object' && p ? p.code : undefined,
        `${method} ${url.pathname} → ${res.status}: ${msg}`, parsed);
    }
    return parsed as T;
  }

  /** GETs are safe to repeat; a few retries ride out a CP restart. */
  private async getWithRetry<T>(path: string, opts: { base?: string; query?: Record<string, string | number>; timeoutMs?: number }): Promise<T> {
    let delay = 500;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request<T>('GET', path, opts);
      } catch (e) {
        if (!(e instanceof PlatinumApiError) || !e.transient || attempt >= 5) throw e;
        await this.sleep(delay);
        delay = Math.min(delay * 2, 10_000);
      }
    }
  }

  /** Create a runner VM under `idempotencyKey`. Not retried here: the caller
   *  keeps the key (persisted before this call) and sends it again on a later
   *  pass, so a create whose answer was lost is answered the VM it made, never
   *  a second one. A capacity refusal (429/503) or a cap (402/403) surfaces to
   *  the caller, which leaves the job scheduled for the next pass. */
  async createRunner(req: RunnerCreate, idempotencyKey: string): Promise<CreatedRunner> {
    const body: Record<string, unknown> = {
      runner: {
        size: req.size,
        image: req.image,
        ttl_seconds: req.ttlSeconds,
        ...(req.caches.length ? { caches: req.caches } : {}),
      },
      metadata: req.metadata,
      ...(req.sshKeys.length ? { ssh_keys: req.sshKeys } : {}),
    };
    const r = await this.request<{
      id: string; state: string; api_url?: string; expires_at?: string;
      runner?: { expires_at?: string; caches?: CreatedRunner['caches'] };
    }>('POST', '/v1/sandboxes', {
      body,
      query: { wait_for_state: 'running', wait_timeout_ms: CREATE_WAIT_MS },
      timeoutMs: CREATE_WAIT_MS + 30_000,
      headers: { 'idempotency-key': idempotencyKey },
    });
    if (!r || typeof r.id !== 'string') throw new PlatinumApiError(0, 'bad_response', 'create returned no sandbox id', r);
    const pinned = r.api_url ? pinnableOrigin(this.o.baseUrl, r.api_url) : null;
    return {
      id: r.id,
      state: r.state,
      apiUrl: pinned ?? this.o.baseUrl,
      expiresAt: r.runner?.expires_at ?? r.expires_at,
      caches: r.runner?.caches ?? [],
    };
  }

  /** Poll until the VM is running. Throws on a terminal state or the deadline. */
  async waitRunning(id: string, base: string, deadlineMs: number, intervalMs = 1000): Promise<void> {
    for (;;) {
      const s = await this.getWithRetry<{ state: string; errorMessage?: string }>(`/v1/sandboxes/${encodeURIComponent(id)}`, { base });
      if (s.state === 'running') return;
      if (s.state.startsWith('failed') || s.state === 'lost' || s.state === 'deleted' || s.state === 'stopped' || s.state === 'archived') {
        throw new PlatinumApiError(0, 'terminal_state', `sandbox ${id} is ${s.state}${s.errorMessage ? `: ${s.errorMessage}` : ''}`);
      }
      if (Date.now() + intervalMs > deadlineMs) throw new PlatinumApiError(0, 'timeout', `sandbox ${id} not running in time (last: ${s.state})`);
      await this.sleep(intervalMs);
    }
  }

  async startProcess(id: string, base: string, spec: { cmd: string[]; env: Record<string, string>; timeoutMs: number }): Promise<string> {
    const r = await this.request<{ handle: string }>('POST', `/v1/sandboxes/${encodeURIComponent(id)}/processes`, {
      base,
      body: { cmd: spec.cmd, env: spec.env, timeout_ms: spec.timeoutMs },
    });
    if (!r || typeof r.handle !== 'string') throw new PlatinumApiError(0, 'bad_response', 'process start returned no handle', r);
    return r.handle;
  }

  /** Block until the process exits; one request per 55 s server-side hold. */
  async waitProcess(id: string, base: string, handle: string, signal?: AbortSignal): Promise<ProcessRecord> {
    const path = `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}`;
    for (;;) {
      if (signal?.aborted) throw new PlatinumApiError(0, 'aborted', 'wait aborted');
      const rec = await this.getWithRetry<ProcessRecord>(path, { base, query: { wait_ms: PROC_WAIT_MS }, timeoutMs: PROC_WAIT_MS + 15_000 });
      if (!rec.running) return rec;
    }
  }

  async listProcesses(id: string, base: string): Promise<Array<ProcessRecord & { cmd?: string[] }>> {
    const r = await this.getWithRetry<{ procs?: Array<ProcessRecord & { cmd?: string[] }> }>(
      `/v1/sandboxes/${encodeURIComponent(id)}/processes`, { base });
    return r?.procs ?? [];
  }

  /** Last `limit` bytes of combined output, for the scaler's own log. */
  async processTail(id: string, base: string, handle: string, limit = 8192): Promise<string> {
    const path = `/v1/sandboxes/${encodeURIComponent(id)}/processes/${encodeURIComponent(handle)}/logs`;
    // Offsets are absolute and the guest's ring is bounded (256 KiB default),
    // so one read from 0 returns whatever is still held; keep its end.
    const r = await this.request<{ stdout?: string; stderr?: string }>('GET', path, {
      base, query: { stdout_offset: 0, stderr_offset: 0, limit: 1024 * 1024, encoding: 'utf8' },
    });
    const tail = (s: string | undefined) => (s ?? '').slice(-limit);
    return [tail(r?.stdout), tail(r?.stderr)].filter(Boolean).join('\n');
  }

  async finish(id: string, base: string, success: boolean): Promise<void> {
    await this.request('POST', `/v1/sandboxes/${encodeURIComponent(id)}/runner/finish`, {
      base, body: { success }, timeoutMs: 120_000,
    });
  }

  /** Delete, treating "already gone" as done. */
  async deleteSandbox(id: string, base: string): Promise<void> {
    try {
      await this.request('DELETE', `/v1/sandboxes/${encodeURIComponent(id)}`, { base });
    } catch (e) {
      if (e instanceof PlatinumApiError && e.status === 404) return;
      throw e;
    }
  }
}
