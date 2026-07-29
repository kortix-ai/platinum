// @platinum-dev/sdk — typed TypeScript client.
//
// Pre-built template:
//   import { Platinum } from '@platinum-dev/sdk';
//   const dn = new Platinum({ token: process.env.PT_TOKEN! });
//   const sbx = await dn.sandboxes.create({
//     template: 'kortix-computer',
//     type:     'ephemeral',     // auto-stop 15m, archive 7d, delete 30d
//     region:   'fr-par',
//     env:      { OPENAI_API_KEY: '…' },
//   });
//   await sbx.waitRunning();
//
// Inline declarative image — one call, build + boot (cache-hit on repeat):
//   import { Template, Platinum } from '@platinum-dev/sdk';
//   const image = Template.fromPythonImage('3.12-slim')
//     .pipInstall(['fastapi', 'uvicorn'])
//     .workdir('/app');
//   const sbx = await dn.sandboxes.create(
//     { image, env: { PORT: '8080' } },
//     { waitForRunning: true, waitTimeoutMs: 600_000 },
//   );
//   // sbx is already running here — no waitRunning() needed.
//
// Exec / files:
//   const r = await sbx.exec(['uname','-a']);
//   await sbx.runCode('print(2+2)', { lang: 'python' });
//   const twin = await sbx.fork();
//   await sbx.delete();

// ───────────────────────── types ─────────────────────────

export interface PlatinumOptions {
  apiUrl?: string;       // default: process.env.PT_API_URL ?? 'http://127.0.0.1:3000'
  url?: string;          // alias for apiUrl — the form the README/quickstart/docs use
  token?: string;        // API key (pt_live_…) OR admin token; falls back to PT_TOKEN env
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;    // per-request default; file I/O calls override per call
}

export type SandboxType = 'persistent' | 'ephemeral';
export type ExecLang    = 'python' | 'bash' | 'node' | 'sh';

/** Inline declarative image spec — alternative to `template`. Mirror of
 *  `POST /v1/templates/from-spec` body, minus `name`/`version` (Platinum
 *  derives `inline-<hash>` deterministically). Identical specs across any
 *  caller dedupe to one cached template. */
export interface SandboxImageSpec {
  base_image:        string;
  steps?:            Array<Record<string, unknown>>;
  entrypoint?:       string;
  ready_cmd?:        string;
  default_cpu?:      number;
  default_ram_mb?:   number;
  default_disk_gb?:  number;
  size_mb?:          number;
}

export interface SandboxSpec {
  /** Optional human-friendly label. If omitted, the sandbox id is used as the
   *  display name. Must be unique among your org's active sandboxes (reusable
   *  once a sandbox is destroyed); a clash returns 409. */
  name?:              string;
  /** Pre-built template — name or `tpl_<ULID>`. Mutually exclusive with `image`. */
  template?:          string;
  /** Inline image — either a `Template` builder instance OR a raw `SandboxImageSpec`.
   *  Platinum hashes the spec, cache-hits a prior build or materializes a new
   *  template on-demand, then boots the sandbox in one call. With
   *  `waitForRunning: true`, the create resolves when the VM is ready. */
  image?:             SandboxImageSpec | { toImageSpec(): Record<string, unknown> };
  /** persistent (default) | ephemeral (auto-stop 15m, archive 7d, delete 30d). */
  type?:              SandboxType;
  /** Pin to a specific region (must have at least one ready host). */
  region?:            string;
  cpu?:               number;      // default = template default
  ram_mb?:            number;
  disk_gb?:           number;
  gpus?:              number;      // default 0 — requires hosts with vfio-bound GPUs
  /** Env vars — written to /etc/environment on boot AND set on the running guest. */
  env?:               Record<string, string>;
  /** Alias of `env` for E2B compatibility. Both are merged. */
  envVars?:           Record<string, string>;
  /** Pre-existing volume IDs to attach at create-time. */
  volume_ids?:        string[];
  /** OpenSSH public keys, one per line — written to /root/.ssh/authorized_keys. */
  ssh_keys?:          string[];
  /** Default language for `runCode` calls. */
  language?:          ExecLang;
  /** Auto-lifecycle overrides — 0 = disabled. Defaults set by `type`. */
  auto_stop_minutes?:  number;
  auto_archive_days?:  number;
  auto_delete_days?:   number;
  /** Parent sandbox. Omit for a top-level sandbox; set it and this sandbox is
   *  a child of that one, listable via `sandboxes.children(parentId)`. The
   *  parent must be live and in the same organization. */
  parent_id?:         string;
  /** Arbitrary metadata — surfaced on GET /v1/sandboxes/:id. */
  metadata?:          Record<string, unknown>;
  /** Inline expose: same as POST /v1/sandboxes/:id/expose but folded into
   *  the create response, saving one round-trip. With `waitForRunning`,
   *  the spawn → reachable URL is a single Atlantic RTT. Max 8 entries. */
  expose?:            Array<{ port: number; public?: boolean; ttl_seconds?: number }>;
  /** Outbound internet access. Default true. A falsy value is exactly
   *  `network: { denyOut: ['0.0.0.0/0'] }`. Applied to the VM's interface
   *  BEFORE it boots, so a sandbox created with `false` never had a route out. */
  allowInternetAccess?: boolean;
  /** Fine-grained egress: allow/deny lists and per-host request transforms. */
  network?:           NetworkConfig;
}

/** `0.0.0.0/0` — every destination. Prefer the selector form
 *  (`denyOut: ({ allTraffic }) => [allTraffic]`), which reads better and cannot
 *  be typo'd; this constant stays for callers that want the literal. */
export const ALL_TRAFFIC = '0.0.0.0/0';

/** One per-host rule. `transform.headers` is injected into matching outbound
 *  HTTP/HTTPS requests by the egress proxy. */
export interface NetworkRule {
  transform?: { headers?: Record<string, string> };
}

/** Context handed to the selector callbacks. */
export interface NetworkSelectorCtx {
  allTraffic: typeof ALL_TRAFFIC;
  rules: Map<string, NetworkRule[]>;
}

type NetworkList = string[] | ((ctx: NetworkSelectorCtx) => string[]);

/**
 * Per-sandbox egress policy.
 *
 * Entries in `allowOut` may be IPs, CIDRs, hostnames or `*.wildcards`;
 * `denyOut` takes addresses only. **Allow always wins over deny.** Using a
 * hostname requires denying everything else, so a domain list cannot read like
 * a restriction while leaving egress open.
 *
 *   // only google.com is reachable
 *   { allowOut: ['google.com'], denyOut: ({ allTraffic }) => [allTraffic] }
 *
 *   // inject a header on calls to one host, everything else untouched
 *   { rules: { 'api.example.com': [{ transform: { headers: { 'X-H': 'v' } } }] } }
 *
 * Registering a rule grants no egress by itself — reference the host in
 * `allowOut` too (`allowOut: ({ rules }) => [...rules.keys()]`).
 *
 * Domain matching reads the TLS SNI on :443 and the Host header on :80. Other
 * ports are filtered by address only. Header injection into HTTPS terminates
 * TLS at the host for THAT host alone, using a certificate authority generated
 * per sandbox and trusted only inside it; every other connection is passed
 * through untouched.
 */
export interface NetworkConfig {
  allowOut?: NetworkList;
  denyOut?:  NetworkList;
  rules?:    Record<string, NetworkRule[]> | Map<string, NetworkRule[]>;
  /** Also settable at the top level of the create options. */
  allowInternetAccess?: boolean;
}

/** Resolve the selector callbacks and Map form into the plain JSON the API
 *  takes. Exported for the SDK's own tests; callers never need it. */
export function serializeNetwork(net: NetworkConfig | undefined): Record<string, unknown> | undefined {
  if (!net) return undefined;
  const rules = net.rules instanceof Map ? Object.fromEntries(net.rules) : (net.rules ?? {});
  const ctx: NetworkSelectorCtx = { allTraffic: ALL_TRAFFIC, rules: new Map(Object.entries(rules)) };
  const list = (v: NetworkList | undefined) => (typeof v === 'function' ? v(ctx) : v);
  const out: Record<string, unknown> = {};
  const allowOut = list(net.allowOut);
  const denyOut  = list(net.denyOut);
  if (allowOut) out.allow_out = allowOut;
  if (denyOut)  out.deny_out  = denyOut;
  if (net.rules) out.rules = rules;
  if (net.allowInternetAccess !== undefined) out.allow_internet_access = net.allowInternetAccess;
  return out;
}

/** Read-back shape of GET /:id/network. */
export interface NetworkView {
  allow_internet_access: boolean;
  allow_out: string[];
  deny_out: string[];
  rules: Record<string, NetworkRule[]>;
  proxy: boolean;
  applied_at?: string;
  /** Present when the sandbox's host is too old to enforce hostname rules or
   *  transforms; the address part of the policy is in force and the rest is
   *  denied. */
  warning?: string;
}

export interface SandboxState {
  id: string;
  /** Display label, or null when none was set (fall back to `id`). */
  name: string | null;
  orgId: string;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'restoring' | 'archiving' | 'archived' | 'unarchiving'
       | 'failed-provision' | 'failed-start' | 'lost' | 'deleted';
  type?: SandboxType;
  region: string | null;
  cpu: number;
  ramMb: number;
  diskGb: number;
  vsockCid: number | null;
  internalIp: string | null;
  exposedPorts: number[];
  metadata: Record<string, unknown>;
  errorMessage: string | null;
  autoStopMinutes?: number;
  autoArchiveDays?: number;
  autoDeleteDays?:  number;
  lastActivityAt?:  string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  deletedAt: string | null;
  /** Public region + datacenter labels the API derives per row. */
  datacenter?: string | null;
  /** True once the in-VM agent has answered on vsock (exec/files are usable). */
  agent_ready?: boolean;
  templateName?: string | null;
}

/** Result of exec/sh/runCode. stdout/stderr are ALWAYS strings — the in-VM
 *  agent omits empty fields on the wire and the SDK normalizes them back. */
export class ExecResult {
  constructor(
    public readonly stdout: string,
    public readonly stderr: string,
    public readonly exit_code: number,
    public readonly error?: string,
    /** runCode only — wall time measured by the API. */
    public readonly duration_ms?: number,
    /** runCode only — the language that actually ran (after server-side fallback). */
    public readonly lang?: string,
  ) {}

  /** Throw if exit_code != 0 (analogous to subprocess.check_output). */
  check(): this {
    if (this.exit_code !== 0) {
      throw new PlatinumError(0, this, `exec exit_code=${this.exit_code}: ${this.stderr || this.error || ''}`, 'exec_nonzero_exit');
    }
    return this;
  }
}

export interface ExposeResult {
  url: string;
  port: number;
  sandbox_id: string;
  token?: string;   // present when public:false; undefined for public exposures
  public: boolean;
}

export interface SnapshotResult {
  id: string;
  /** Present on the synchronous path; a slow snapshot returns 202 with
   *  state:'in_progress' instead — poll listSnapshots() for the row. */
  size_bytes?: number;
  took_ms?: number;
  signed?: boolean;
  state?: 'in_progress';
  detail?: string;
}

export interface ForkResult {
  id: string;           // new sandbox id
  forked_from: string;  // source sandbox id
  snapshot_id: string;  // the snapshot the fork booted from
  state: string;        // 'resuming' — poll the new sandbox until 'running'
  snapshot_size_bytes?: number;
  snapshot_took_ms?: number;
}

export interface CloneResult {
  id: string;
  cloned_from: string;
  snapshot_id: string;
  state: string;
}

export interface SandboxSnapshotRow {
  id: string;
  sandboxId: string;
  sizeBytes?: number;
  createdAt?: string;
  [k: string]: unknown;
}

export interface SandboxMetrics {
  ts: string;
  state: string;
  cpu_count: number;
  mem_total_mb: number;
  disk_total_gb: number;
  gpus?: number;
  created_at: string;
  started_at: string | null;
  last_activity_at?: string | null;
  age_seconds: number;
  /** null until the first heartbeat sample lands (~30 s after start) or when stale. */
  cpu_pct: number | null;
  mem_used_mb: number | null;
  disk_used_mb: number | null;
}

/** One event from files.watch(). 'ready' fires once the server has armed the
 *  baseline (safe to create files from then on); 'change' carries the changed
 *  path; 'heartbeat' ticks every poll interval. */
export type WatchEvent =
  | { event: 'ready' | 'heartbeat'; data: string }
  | { event: 'change'; data: { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };

export interface RegionInfo {
  region: string;
  label?: string;
  /** True if the region has GPU capacity. Host/DC counts are not exposed. */
  gpuAvailable?: boolean;
}

// Typed error hierarchy lives in ./errors — PlatinumError remains the base
// class of everything the SDK throws.
import {
  PlatinumError, PlatinumTimeoutError, PlatinumConnectionError,
  errorFromResponse,
} from './errors.js';
export {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
} from './errors.js';

// ───────────────────────── client ─────────────────────────

export class Platinum {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(opts: PlatinumOptions = {}) {
    // Accept both `apiUrl` and `url` — every doc/quickstart uses `url`, so
    // honoring it stops a copy-pasted `new Platinum({url})` from silently
    // falling back to localhost and never reaching prod. `|| undefined`
    // guards runtimes without `process` (an empty string is not nullish, so
    // `??` alone left apiUrl === '').
    const envUrl = typeof process !== 'undefined' ? process.env?.PT_API_URL : undefined;
    this.apiUrl = (opts.apiUrl ?? opts.url ?? (envUrl || undefined) ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = opts.token
      ?? (typeof process !== 'undefined' ? process.env?.PT_TOKEN : undefined);
    if (!token) {
      throw new PlatinumError(0, undefined, 'Platinum: token required — pass { token } or set PT_TOKEN', 'missing_token');
    }
    this.token = token;
    this._fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  // ──────────── low-level request ────────────
  async request<T = unknown>(
    method: string, path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; rawBody?: Uint8Array | string | ArrayBuffer | Blob; rawResponse?: boolean; query?: Record<string, string | number | boolean | undefined>; signal?: AbortSignal },
  ): Promise<T> {
    const q = opts?.query
      ? '?' + Object.entries(opts.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    // fetch accepts Uint8Array at runtime in every modern runtime (Bun/Node/Deno/
    // browsers); the lib.dom.d.ts BodyInit union doesn't include it cleanly across
    // versions, so cast through `any` once at the boundary instead of polluting
    // every call site.
    let payload: any;
    if (opts?.rawBody !== undefined) {
      payload = opts.rawBody;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const url = this.apiUrl + path + q;

    // Raw-response WITH a caller-owned signal: the caller owns the deadline, and
    // its timer must span reading the body — which happens AFTER we hand the
    // Response back. Skip our own controller/timer entirely; otherwise the
    // finally below would clear the timer the instant we return, before the body
    // is ever read (the stalled-body hang this fixes). Forward the caller's
    // signal to fetch verbatim; the caller maps a fired signal to
    // timeout-vs-cancel from its own flag.
    if (opts?.rawResponse && opts.signal) {
      try {
        const res = await this._fetch(url, { method, headers, body: payload, signal: opts.signal });
        return res as unknown as T;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
    }

    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    // A caller signal on the non-raw path is forwarded onto our internal
    // controller so a user abort cuts the in-flight request; the flag keeps a
    // user cancel from being mislabeled as a client-side timeout.
    const callerSignal = opts?.signal;
    const onCallerAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort);
    }
    try {
      let res: Response;
      try {
        res = await this._fetch(url, { method, headers, body: payload, signal: ctl.signal });
      } catch (e: unknown) {
        // Transport never yields a Response: a caller abort, our own timer fired,
        // or the connection itself failed (DNS/refused/TLS). All become typed
        // errors so callers only ever deal with the PlatinumError family.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms (client-side)`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
      if (opts?.rawResponse) return res as unknown as T;
      let text: string;
      try {
        text = await res.text();
      } catch (e: unknown) {
        // The body read can also be cut by a caller abort, our own timer (server
        // sent headers, then stalled), or a dropped connection — keep the typed-
        // error contract on this path too.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms while reading the response body`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed reading response body: ${msg}`, e);
      }
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        const ra = res.headers?.get?.('retry-after');
        const retryAfter = ra != null && /^\d+$/.test(ra) ? parseInt(ra, 10) : undefined;
        throw errorFromResponse(method, path, res.status, parsed ?? text, retryAfter);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  // ──────────── high-level: sandboxes ────────────
  readonly sandboxes = {
    /**
     * Create a sandbox. Pass `template` (pre-built name/id) or `image`
     * (inline spec — either a `Template` builder or raw `SandboxImageSpec`).
     *
     * With `waitForRunning: true` (or `waitTimeoutMs` set), the server holds
     * the POST open until the sandbox reaches `running` — single Atlantic
     * RTT, no client-side polling. Inline-image creates pay the build cost
     * the first time and cache-hit thereafter, so bump the timeout when you
     * expect a fresh build (default 60s; recommend 600000 for inline).
     * Note: inline-image builds run in-handler for the full timeout, but the
     * post-boot STATE wait is clamped to 60s server-side — check the returned
     * state (or waitRunning()) if your boot can exceed that.
     */
    create: async (
      spec: SandboxSpec,
      opts?: { waitForRunning?: boolean; waitTimeoutMs?: number; signal?: AbortSignal },
    ): Promise<Sandbox> => {
      const body: Record<string, unknown> = { ...spec };
      // Convert a Template builder into the wire shape Platinum expects.
      if (spec.image && typeof (spec.image as { toImageSpec?: unknown }).toImageSpec === 'function') {
        body.image = (spec.image as { toImageSpec(): Record<string, unknown> }).toImageSpec();
      }
      // Resolve the network selector callbacks / Map form into plain JSON. A
      // function or a Map would serialize to `{}` and the caller would get an
      // open sandbox while believing it was locked down, so this conversion is
      // never optional.
      if (spec.network) body.network = serializeNetwork(spec.network);
      const wait = opts?.waitForRunning || opts?.waitTimeoutMs;
      const query = wait
        ? { wait_for_state: 'running', wait_timeout_ms: opts?.waitTimeoutMs ?? 60_000 }
        : undefined;
      // RPC timeout slightly above the server-side wait so the connection
      // outlives the hold. Inline-image builds can run minutes — caller
      // controls via waitTimeoutMs.
      const rpcMs = wait ? (opts?.waitTimeoutMs ?? 60_000) + 30_000 : this.timeoutMs;
      const created = await this.request<{
        id: string; name?: string | null; state: string; host_id: string; warm?: boolean;
        exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
      }>(
        'POST', '/v1/sandboxes', body, { query, timeoutMs: rpcMs, signal: opts?.signal },
      );
      return new Sandbox(this, created.id, {
        state: created.state, name: created.name ?? null, hostId: created.host_id, warm: created.warm,
        exposed: created.exposed,
      });
    },
    get:    async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${id}`),
    /** Fetch an existing sandbox by id and return a hydrated handle (name,
     *  hostId populated; verifies the sandbox exists — 404 → NotFoundError). */
    connect: async (id: string): Promise<Sandbox> => {
      const s = await this.sandboxes.get(id);
      return new Sandbox(this, s.id, { state: s.state, name: s.name ?? null, hostId: s.hostId ?? null });
    },
    list:   async (opts?: { limit?: number; offset?: number; state?: string; parent_id?: string; rootsOnly?: boolean }): Promise<{ rows: SandboxState[]; total: number; has_more: boolean }> => {
      return this.request('GET', '/v1/sandboxes', undefined, {
        query: {
          paginated: 'true', limit: opts?.limit ?? 50, offset: opts?.offset ?? 0, state: opts?.state,
          // 'none' is the server's sentinel for "no parent". rootsOnly wins so
          // passing both can't silently produce a contradictory filter.
          parent_id: opts?.rootsOnly ? 'none' : opts?.parent_id,
        },
      });
    },
    /** GET /v1/sandboxes/:id/children — the direct children of one sandbox.
     *  Throws NotFoundError(404) for a sandbox you don't own, rather than
     *  returning an empty list. */
    children: async (id: string): Promise<SandboxState[]> =>
      this.request('GET', `/v1/sandboxes/${id}/children`),
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${id}`); },
    /** Set or clear a sandbox's display label by id. Pass null/'' to clear it.
     *  Throws ConflictError(409) if another active sandbox already uses the name. */
    rename: async (id: string, name: string | null): Promise<SandboxState> =>
      this.request('PATCH', `/v1/sandboxes/${id}`, { name }),
    /** Iterate ALL sandboxes (auto-pagination over list()):
     *    for await (const s of dn.sandboxes.iterate({ state: 'running' })) ...
     */
    iterate: (opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> =>
      this._iterateSandboxes(opts),
  };

  private async *_iterateSandboxes(opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> {
    const limit = Math.min(opts?.pageSize ?? 100, 200);   // server caps limit at 200
    let offset = 0;
    for (;;) {
      const page = await this.sandboxes.list({ limit, offset, state: opts?.state });
      for (const row of page.rows) yield row;
      if (!page.has_more || page.rows.length === 0) return;
      offset += page.rows.length;
    }
  }

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string; defaultCpu?: number; defaultRamMb?: number; defaultDiskGb?: number; region?: string | null }>> =>
      this.request('GET', '/v1/templates'),
    /** GET /v1/templates/:id — one template incl. state/build fields
     *  (build internals are stripped unless you own it). */
    get: async (id: string): Promise<Record<string, unknown>> =>
      this.request('GET', `/v1/templates/${id}`),
    /** DELETE /v1/templates/:id — refuses while a build is in flight or a
     *  live sandbox still uses the template (409). */
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/templates/${id}`);
    },
  };

  /** Org webhooks — lifecycle events POSTed to your endpoint, HMAC-signed
   *  (x-pt-signature: sha256=<hex> over the JSON body). */
  readonly webhooks = {
    /** POST /v1/webhooks — subscribe a URL. `events` defaults to ['*'];
     *  `secret` is generated when omitted and returned ONCE. */
    create: async (spec: { url: string; secret?: string; events?: string[] }): Promise<{ id: string; url: string; events: string[]; secret_returned_once: string }> =>
      this.request('POST', '/v1/webhooks', spec),
    list: async (opts?: { limit?: number; offset?: number }): Promise<Array<Record<string, unknown>>> =>
      this.request('GET', '/v1/webhooks', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
    /** PATCH /v1/webhooks/:id — pause/resume (enabled), change url or events. */
    update: async (id: string, patch: { enabled?: boolean; url?: string; events?: string[] }): Promise<Record<string, unknown>> =>
      this.request('PATCH', `/v1/webhooks/${id}`, patch),
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/webhooks/${id}`);
    },
    /** POST /v1/webhooks/:id/test — synthetic `ping` through the real
     *  delivery path (HMAC + reachability). Poll deliveries() for the result. */
    test: async (id: string): Promise<{ delivery_id: string; status: string }> =>
      this.request('POST', `/v1/webhooks/${id}/test`, {}),
    deliveries: async (id: string, opts?: { status?: 'pending' | 'success' | 'failed' | 'dead_letter'; limit?: number; offset?: number }): Promise<{ rows: Array<Record<string, unknown>>; total: number; has_more: boolean }> =>
      this.request('GET', `/v1/webhooks/${id}/deliveries`, undefined, { query: { status: opts?.status, limit: opts?.limit, offset: opts?.offset } }),
    /** POST /v1/webhooks/:id/deliveries/:dlvId/retry — retry a failed or
     *  dead-lettered delivery now, with a fresh attempt budget. */
    retryDelivery: async (id: string, deliveryId: string): Promise<Record<string, unknown>> =>
      this.request('POST', `/v1/webhooks/${id}/deliveries/${deliveryId}/retry`, {}),
  };

  /** Persistent volumes (feature-gated server-side — routes 404 when the
   *  deployment has volumes disabled). Host-local, single-attach. */
  readonly volumes = {
    /** POST /v1/volumes — allocate. Pass sandbox_id to pin to that sandbox's
     *  host AND auto-attach when it's running (one call to mounted). */
    create: async (spec?: { size_gb?: number; mount_path?: string; sandbox_id?: string; host_id?: string }): Promise<Record<string, unknown>> =>
      this.request('POST', '/v1/volumes', spec ?? {}),
    list: async (opts?: { includeDeleted?: boolean }): Promise<Array<Record<string, unknown>>> =>
      this.request('GET', '/v1/volumes', undefined, { query: { include_deleted: opts?.includeDeleted ? 'true' : undefined } }),
    get: async (id: string): Promise<Record<string, unknown>> =>
      this.request('GET', `/v1/volumes/${id}`),
    delete: async (id: string): Promise<Record<string, unknown>> =>
      this.request('DELETE', `/v1/volumes/${id}`),
    /** POST /v1/volumes/:id/attach — hot-attach to a RUNNING sandbox on the
     *  same host (virtio-blk + guest mount, ~1 s). */
    attach: async (id: string, sandboxId: string, opts?: { mountPath?: string }): Promise<Record<string, unknown>> =>
      this.request('POST', `/v1/volumes/${id}/attach`, { sandbox_id: sandboxId, ...(opts?.mountPath ? { mount_path: opts.mountPath } : {}) }),
    detach: async (id: string): Promise<Record<string, unknown>> =>
      this.request('POST', `/v1/volumes/${id}/detach`, {}),
  };

  readonly regions = {
    /** GET /v1/regions — regions with at least one ready host. */
    list: async (): Promise<RegionInfo[]> => this.request('GET', '/v1/regions'),
  };

  readonly health = {
    check: async (): Promise<{ status: string; ts: string }> => this.request('GET', '/health'),
  };

  /** Identity + role of the current bearer. */
  async me(): Promise<{ orgId: string; role: 'admin' | 'org'; userId?: string; orgRole?: 'owner' | 'admin' | 'member' }> {
    return this.request('GET', '/v1/me');
  }
}

// ───────────────────────── sandbox handle ─────────────────────────

export interface SandboxInit {
  state?: string;
  name?:  string | null;
  hostId?: string | null;
  warm?:  boolean;
  /** Ports the create() call already exposed via the inline `expose:` field
   *  on the spawn request. Skips a follow-up POST /v1/sandboxes/:id/expose. */
  exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
}

export class Sandbox {
  /** True if the create() returned a warm-pool VM (claim, not spawn). */
  readonly warm: boolean;
  /** Display label set at create (or via .rename()), or null if none. */
  name: string | null;
  /** Host that runs this sandbox — may change on cross-host resume. */
  hostId: string | null;
  /** Ports currently exposed on this handle. Seeded from the create response's
   *  inline `expose:` and kept in sync as you call `.expose()` / `.unexpose()`. */
  private _exposed: Array<{ port: number; url: string; token?: string; public: boolean }>;
  get exposed(): ReadonlyArray<{ port: number; url: string; token?: string; public: boolean }> { return this._exposed; }

  constructor(public readonly client: Platinum, public readonly id: string, init: SandboxInit = {}) {
    this.warm = !!init.warm;
    this.name = init.name ?? null;
    this.hostId = init.hostId ?? null;
    this._exposed = init.exposed ? [...init.exposed] : [];
  }

  /** Convenience: URL of an exposed port — whether from the inline `expose:` at
   *  create or a later `.expose()` call — or null if that port isn't exposed. */
  exposedUrl(port: number): string | null {
    return this.exposed.find((e) => e.port === port)?.url ?? null;
  }

  // ── lifecycle ──
  async refresh(): Promise<SandboxState> {
    const s = await this.client.sandboxes.get(this.id);
    this.hostId = s.hostId;
    this.name = s.name ?? null;
    return s;
  }

  /** Block until the sandbox reaches state='running'. */
  async waitRunning(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    return this.waitState('running', opts);
  }

  /** Block until the sandbox reaches `target` (e.g. 'stopped' after .stop()
   *  or .pause()). Throws PlatinumError on a terminal failure state and
   *  PlatinumTimeoutError when the deadline expires. Always polls at least
   *  once, even with timeoutMs <= 0. */
  async waitState(target: SandboxState['state'], opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const intervalMs = opts?.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    let last: SandboxState;
    do {
      last = await this.refresh();
      if (last.state === target) return last;
      if (last.state.startsWith('failed') || last.state === 'lost' || last.state === 'deleted') {
        throw new PlatinumError(0, last, `sandbox ${this.id} entered terminal state: ${last.state}`, 'terminal_state');
      }
      if (Date.now() + intervalMs >= deadline) break;
      await sleep(intervalMs);
    } while (Date.now() < deadline);
    throw new PlatinumTimeoutError(last, `timeout waiting for ${target} (last: ${last.state})`);
  }

  async delete(): Promise<void> { await this.client.sandboxes.delete(this.id); }

  async pause():    Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/pause`, {}); }
  async resume():   Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/resume`, {}); }
  async fork():     Promise<ForkResult> { return this.client.request('POST', `/v1/sandboxes/${this.id}/fork`, {}); }
  /** Take a disk+memory snapshot. Optional scrub flags wipe secrets before
   *  the memory image is taken (useful when the snapshot will be shared).
   *  Note: snapshots capture DISK state — tmpfs paths like /tmp do not
   *  survive into clones/restores. */
  async snapshot(opts?: { scrub_env?: string[]; clear_tmp?: boolean; clear_ssh_keys?: boolean }): Promise<SnapshotResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/snapshot`, opts ?? {});
  }
  async archive():  Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/archive`, {}); }
  /** Set or clear this sandbox's display label. Pass null/'' to clear it (the
   *  id is shown again). Throws PlatinumError(409) if another active sandbox in
   *  the org already uses the name. Returns the updated sandbox state. */
  async rename(name: string | null): Promise<SandboxState> {
    const s = await this.client.request<SandboxState>('PATCH', `/v1/sandboxes/${this.id}`, { name });
    this.name = s.name ?? null;
    return s;
  }
  async backup():   Promise<{ id: string; backup_state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/backup`, {});
  }
  /** Alias of delete() — the name most sandbox users reach for first. */
  async kill(): Promise<void> { await this.delete(); }

  /** POST /:id/stop — stop the VM, keep identity + disk (restart later with
   *  .start()). `waitForStopped` holds the response server-side until the host
   *  confirms (no client polling; server caps the hold at 60 s). */
  async stop(opts?: { waitForStopped?: boolean; waitTimeoutMs?: number }): Promise<{ id: string; state: string }> {
    const wait = opts?.waitForStopped || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    return this.client.request('POST', `/v1/sandboxes/${this.id}/stop`, {}, {
      query: wait ? { wait_for_state: 'stopped', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
  }

  /** POST /:id/start — start a stopped/archived sandbox (also retries a
   *  transiently failed resume). Same wait semantics as .stop(). */
  async start(opts?: { waitForRunning?: boolean; waitTimeoutMs?: number }): Promise<{ id: string; state: string; host_id?: string }> {
    const wait = opts?.waitForRunning || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    return this.client.request('POST', `/v1/sandboxes/${this.id}/start`, {}, {
      query: wait ? { wait_for_state: 'running', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
  }

  /** POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox and
   *  cold-boot it at the new size. Disk survives; in-memory state does not.
   *  disk_gb can only grow. */
  async resize(spec: { cpu?: number; ram_mb?: number; disk_gb?: number }): Promise<{ id: string; state: string; cpu: number; ram_mb: number; disk_gb: number; host_id?: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/resize`, spec);
  }

  /** POST /:id/clone — boot a NEW sandbox from one of this sandbox's
   *  snapshots (latest when snapshotId is omitted). The source keeps running. */
  async clone(opts?: { snapshotId?: string }): Promise<CloneResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/clone`,
      opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {});
  }

  /** GET /:id/snapshots — snapshots taken of this sandbox (newest first). */
  async listSnapshots(): Promise<SandboxSnapshotRow[]> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/snapshots`);
  }

  /** DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob. */
  async deleteSnapshot(snapshotId: string): Promise<{ id: string; deleted: boolean }> {
    return this.client.request('DELETE', `/v1/sandboxes/${this.id}/snapshots/${snapshotId}`);
  }

  /** POST /:id/restore — roll THIS sandbox back to a snapshot (latest when
   *  omitted). Returns state:'resuming'; waitRunning() to block until up. */
  async restore(opts?: { snapshotId?: string }): Promise<{ id: string; snapshot_id: string; state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore`,
      opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {});
  }

  /** POST /:id/restore-from-backup — rebuild this sandbox from its off-host
   *  backup (409 when no backup exists). */
  async restoreFromBackup(): Promise<{ id: string; state: string; host_id?: string; prev_host_id?: string | null }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore-from-backup`, {});
  }

  // ── exec / run-code ──
  /** Run a command. Pass argv (`['ls','-la']`, direct execve) or a plain
   *  string (`'echo hi && ls'`, wrapped in sh -c by the API). */
  async exec(cmd: string | string[], opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const r = await this.client.request<{ result?: { stdout?: string; stderr?: string; exit_code?: number; error?: string }; error?: string }>(
      'POST', `/v1/sandboxes/${this.id}/exec`,
      { cmd, timeout_ms: timeoutMs },
      // Client deadline sits comfortably above the server's own guest timeout
      // + queued-path hold so the server always answers first. `signal` (if the
      // caller passed one) can cancel the wait independently of the timer.
      { timeoutMs: timeoutMs + 10_000, signal: opts?.signal },
    );
    if (r.error) throw new PlatinumError(0, r, r.error, 'exec_failed');
    const rr = r.result ?? {};
    return new ExecResult(rr.stdout ?? '', rr.stderr ?? '', rr.exit_code ?? 0, rr.error);
  }
  /** Wrap a shell script — sugar for exec(['sh','-c', script]). */
  async sh(script: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }
  /** POST /v1/sandboxes/:id/run-code — run a snippet. When `lang` is omitted
   *  the sandbox's create-time `language` applies (server default: python). */
  async runCode(code: string, opts?: { lang?: ExecLang; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    // `lang: undefined` is dropped by JSON.stringify → server-side fallback applies.
    const r = await this.client.request<{ stdout?: string; stderr?: string; exit_code?: number; error?: string; duration_ms?: number; lang?: string }>(
      'POST', `/v1/sandboxes/${this.id}/run-code`,
      { code, lang: opts?.lang, timeout_ms: timeoutMs },
      { timeoutMs: timeoutMs + 10_000, signal: opts?.signal },
    );
    return new ExecResult(r.stdout ?? '', r.stderr ?? '', r.exit_code ?? 0, r.error, r.duration_ms, r.lang);
  }

  // ── networking ──
  /** POST /:id/expose — publish a port through the edge proxy. Default is a
   *  private HMAC-token URL; `public: true` skips the token. `ttlSeconds`
   *  bounds how long the signed URL stays valid. */
  async expose(port: number, opts?: { public?: boolean; ttlSeconds?: number }): Promise<ExposeResult> {
    const body: Record<string, unknown> = { port };
    if (opts?.public !== undefined) body.public = opts.public;
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
    const res = await this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, body);
    // keep the local cache (and exposedUrl()) in sync with this post-create expose
    const entry = { port, url: res.url, token: res.token, public: res.token === undefined };
    const i = this._exposed.findIndex((e) => e.port === port);
    if (i >= 0) this._exposed[i] = entry; else this._exposed.push(entry);
    return res;
  }
  async unexpose(port: number): Promise<void> {
    await this.client.request('DELETE', `/v1/sandboxes/${this.id}/expose/${port}`);
    this._exposed = this._exposed.filter((e) => e.port !== port);
  }
  /** POST /:id/expose/revoke — kill ONE leaked preview token without tearing
   *  down the port (other clients' tokens keep working). */
  async revokeExposeToken(token: string, reason?: string): Promise<{ ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/expose/revoke`,
      reason !== undefined ? { token, reason } : { token });
  }
  /** POST /:id/egress-policy — outbound network policy (nftables on the host).
   *  mode names the LIST's role, not the default verdict:
   *  'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
   *  'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
   *  Kill all egress: {mode:'deny', cidrs:[]} or {mode:'allow', cidrs:['0.0.0.0/0']}. */
  async setEgressPolicy(policy: { mode: 'allow' | 'deny'; cidrs: string[] }): Promise<{ ok: boolean; mode: string; cidrs: string[] }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/egress-policy`, policy);
  }
  /** POST /:id/network — replace this sandbox's egress policy in place, no
   *  restart.
   *
   *  REPLACE, not merge: the argument is the complete new policy, and
   *  `updateNetwork({})` clears every rule. Merging would make "lock this down"
   *  depend on whatever was set before, which is the wrong default for a
   *  security control.
   *
   *      await sbx.updateNetwork({ allowInternetAccess: false });
   *      await sbx.updateNetwork({
   *        denyOut: ({ allTraffic }) => [allTraffic],
   *        allowOut: ['api.example.com'],
   *      });
   */
  async updateNetwork(net: NetworkConfig = {}): Promise<NetworkView & { ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/network`, serializeNetwork(net) ?? {});
  }
  /** GET /:id/network — the policy currently in force. */
  async getNetwork(): Promise<NetworkView> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/network`);
  }
  /** POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys. */
  async addSshKeys(keys: string[]): Promise<{ ok: boolean; count: number }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/ssh-keys`, { keys });
  }

  // ── observability ──
  /** GET /:id/metrics — allocated resources + live cpu/mem/disk utilisation
   *  (live values are null until the first heartbeat sample, ~30 s after start). */
  async metrics(): Promise<SandboxMetrics> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/metrics`);
  }
  /** GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours, cost)
   *  plus live utilisation; `sinceMs` bounds the window (epoch millis). */
  async usage(opts?: { sinceMs?: number }): Promise<Record<string, unknown>> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/usage`, undefined,
      { query: { since_ms: opts?.sinceMs } });
  }

  // ── files (vsock — small reads/writes anywhere in the guest FS) ──
  readonly files = {
    read:  async (path: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array> => {
      // Own the timeout here so it spans BOTH the fetch AND the arrayBuffer()
      // body read — request()'s own timer would be cleared the moment it handed
      // the Response back, leaving a stalled body to hang forever.
      const timeoutMs = opts?.timeoutMs ?? this.client.timeoutMs;
      const ctl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
      const sig = opts?.signal;
      const onAbort = () => ctl.abort();
      if (sig) { if (sig.aborted) ctl.abort(); else sig.addEventListener('abort', onAbort); }
      try {
        const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
          { query: { path }, rawResponse: true, signal: ctl.signal });
        if (!res.ok) {
          const text = await res.text();
          throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
        }
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (timedOut) throw new PlatinumTimeoutError(undefined, `GET /v1/sandboxes/${this.id}/files timed out after ${timeoutMs}ms while reading the response body`);
        if (e instanceof PlatinumError) throw e;   // HTTP error or an already-typed transport error
        throw new PlatinumConnectionError(undefined, `GET /v1/sandboxes/${this.id}/files failed: ${e instanceof Error ? e.message : String(e)}`, e);
      } finally {
        clearTimeout(timer);
        if (sig) sig.removeEventListener('abort', onAbort);
      }
    },
    /** GET /:id/files (ranged) — read only the byte window [offset, offset+length)
     *  instead of the whole file. Returns the bytes, the file's total size, and
     *  whether the window reached EOF. `read()` (whole file) is unchanged; use this
     *  to page through large files without transferring them in full. */
    readRange: async (path: string, opts: { offset: number; length: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ data: Uint8Array; totalBytes: number; eof: boolean }> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, offset: opts.offset, limit: opts.length }, rawResponse: true, timeoutMs: opts.timeoutMs, signal: opts.signal });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
      }
      const data = new Uint8Array(await res.arrayBuffer());
      const totalHdr = res.headers?.get?.('x-total-bytes');
      const totalBytes = totalHdr != null && /^\d+$/.test(totalHdr) ? parseInt(totalHdr, 10) : opts.offset + data.byteLength;
      const eofHdr = res.headers?.get?.('x-pt-eof');
      const eof = eofHdr != null ? eofHdr === 'true' : opts.offset + data.byteLength >= totalBytes;
      return { data, totalBytes, eof };
    },
    write: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
      await this.client.request('PUT', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path }, rawBody: body, timeoutMs: opts?.timeoutMs, signal: opts?.signal });
    },
    delete: async (path: string, opts?: { recurse?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, recurse: opts?.recurse ? 'true' : undefined } });
    },
    /** stat() that answers false instead of throwing NotFoundError. */
    exists: async (path: string): Promise<boolean> => {
      try {
        await this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } });
        return true;
      } catch (e) {
        if (e instanceof PlatinumError && e.status === 404) return false;
        throw e;
      }
    },
    /** GET /:id/files/find — filenames under `path` matching a glob
     *  (whatever `find -name` accepts). Returns matched paths. */
    find: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; matches: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/find`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.matches ?? [];
    },
    /** GET /:id/files/grep — recursive content search. Returns one
     *  `file:line:content` string per match. */
    grep: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; lines: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/grep`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.lines ?? [];
    },
    /** POST /:id/files/replace — in-place sed -E find/replace across files
     *  under `path` (glob restricts which files, default '*'). */
    replace: async (path: string, find: string, replace: string, opts?: { glob?: string }): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
      return this.client.request('POST', `/v1/sandboxes/${this.id}/files/replace`,
        { path, find, replace, glob: opts?.glob ?? '*' });
    },
    /** GET /:id/files/watch — stream file-change events under `path` as an
     *  async iterator. Yields {event, data} where event is
     *  'ready' | 'change' | 'heartbeat'; 'change' data is
     *  {ts, type: 'file'|'dir'|'link'|'other', path}. Ends after
     *  maxSeconds (default 300). Break out of the loop to stop early.
     *
     *    for await (const ev of sbx.files.watch('/workspace', { maxSeconds: 60 })) {
     *      if (ev.event === 'change') console.log(ev.data.path);
     *    }
     */
    watch: (path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }) =>
      this._watchFiles(path, opts),
    list:  async (path: string): Promise<Array<{ name: string; size: number; mode: number; is_dir: boolean }>> => {
      // The API returns { ok, entries } (entries omitted when the dir is empty),
      // NOT a bare array — unwrap it so callers can iterate the result directly.
      const r = await this.client.request<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/list`, undefined, { query: { path } });
      if (r && r.ok === false) throw new PlatinumError(0, r, (r as { error?: string }).error || `files.list ${path} failed`);
      return r?.entries ?? [];
    },
    stat:  async (path: string): Promise<{ size: number; mode: number; mtime?: number; is_dir?: boolean; ok?: boolean; exit_code?: number }> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/files/mkdir`, undefined, { query: { path } });
    },
  };

  // ── share (virtio-fs) — DISABLED 2026-07-15 ────────────────────────────────
  // Removed from the SDK surface (`sbx.share` no longer exists): nothing uses
  // /mnt/pt-share (clients use exec + the files API), it caused repeated
  // boot/resume incidents, so the platform no longer attaches it and the API
  // doesn't register the /share/* routes. Implementation kept below (commented)
  // so re-enabling is a straight revert.
  /*
  readonly share = {
    info:  async (): Promise<ShareInfo> => this.client.request('GET', `/v1/sandboxes/${this.id}/share/info`),
    list:  async (path = ''): Promise<ShareListResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/list`, undefined, { query: { path } }),
    stat:  async (path: string): Promise<ShareStatResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/stat`, undefined, { query: { path } }),
    get:   async (path: string, opts?: { timeoutMs?: number }): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/share/get`, undefined,
        { query: { path }, rawResponse: true, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/share/get?path=${path}`, res.status, safeParse(text) ?? text);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    put:   async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number }): Promise<SharePutResult> =>
      this.client.request<SharePutResult>('POST', `/v1/sandboxes/${this.id}/share/put`, undefined,
        { query: { path }, rawBody: body, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/share/mkdir`, undefined, { query: { path } });
    },
    delete: async (path: string, opts?: { recursive?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/share/delete`, undefined,
        { query: { path, recursive: opts?.recursive ? '1' : undefined } });
    },
  };
  */

  /** SSE reader behind files.watch(). */
  private async *_watchFiles(path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }): AsyncGenerator<WatchEvent, void, unknown> {
    const maxSeconds = opts?.maxSeconds ?? 300;
    const watchPath = `/v1/sandboxes/${this.id}/files/watch`;
    // Own the deadline so it spans BOTH the fetch AND the whole reader loop —
    // request()'s timer would be cleared the moment it handed the Response back,
    // leaving a stalled stream to hang forever. A caller signal ends the
    // generator cleanly (return, not throw).
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, (maxSeconds + 30) * 1000);
    const sig = opts?.signal;
    const onAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
    try {
      const res = await this.client.request<Response>('GET', watchPath, undefined, {
        query: { path, interval_ms: opts?.intervalMs, max_seconds: maxSeconds },
        rawResponse: true,
        signal: ctl.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', watchPath, res.status, safeParse(text) ?? text);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new PlatinumError(0, undefined, 'files.watch: response has no body stream', 'no_stream');
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
            }
            if (event === 'error') throw new PlatinumError(0, data, `files.watch: ${data}`, 'watch_error');
            if (event === 'change') {
              let parsed: WatchEvent['data'];
              try { parsed = JSON.parse(data); } catch { continue; }
              yield { event: 'change', data: parsed as { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };
            } else if (event === 'ready' || event === 'heartbeat') {
              yield { event, data };
            }
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch (e) {
      // A caller abort ends the stream cleanly; our own timer surfaces as a
      // timeout; everything else propagates as-is.
      if (abortedByCaller) return;
      if (timedOut) throw new PlatinumTimeoutError(undefined, `files.watch timed out after ${(maxSeconds + 30)}s (client-side)`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (sig) sig.removeEventListener('abort', onAbort);
    }
  }
}

// ───────────────────────── helpers ─────────────────────────

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template parity).
export { Template } from './template.js';
export type { BuildStep, BuildOpts, BuildResult } from './template.js';

// Generated OpenAPI types, sourced from apps/api/openapi.json (regenerate with
// `bun run gen`). Import these for exact request/response shapes straight off
// the spec — e.g. `Schemas['SandboxState']`, `Schemas['ExecResult']`.
export type { components as Schemas, paths as ApiPaths, operations as ApiOperations } from './generated/schema.js';
