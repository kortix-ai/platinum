// @platinum/sdk — typed TypeScript client.
//
// Pre-built template:
//   import { Platinum } from '@platinum/sdk';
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
//   import { Template, Platinum } from '@platinum/sdk';
//   const image = Template.fromPythonImage('3.12-slim')
//     .pipInstall(['fastapi', 'uvicorn'])
//     .workdir('/app');
//   const sbx = await dn.sandboxes.create(
//     { image, env: { PORT: '8080' } },
//     { waitForRunning: true, waitTimeoutMs: 600_000 },
//   );
//   // sbx is already running here — no waitRunning() needed.
//
// Exec / files / share:
//   const r = await sbx.exec(['uname','-a']);
//   await sbx.runCode('print(2+2)', { lang: 'python' });
//   await sbx.share.put('inputs/data.parquet', fs.readFileSync('./local.parquet'));
//   const twin = await sbx.fork();
//   await sbx.delete();

// ───────────────────────── types ─────────────────────────

export interface PlatinumOptions {
  apiUrl?: string;       // default: process.env.PT_API_URL ?? 'http://127.0.0.1:3000'
  url?: string;          // alias for apiUrl — the form the README/quickstart/docs use
  token: string;         // API key (pt_live_…) OR admin token
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;    // per-request default; share I/O overrides per call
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
  /** Arbitrary metadata — surfaced on GET /v1/sandboxes/:id. */
  metadata?:          Record<string, unknown>;
  /** Inline expose: same as POST /v1/sandboxes/:id/expose but folded into
   *  the create response, saving one round-trip. With `waitForRunning`,
   *  the spawn → reachable URL is a single Atlantic RTT. Max 8 entries. */
  expose?:            Array<{ port: number; public?: boolean; ttl_seconds?: number }>;
}

export interface SandboxState {
  id: string;
  /** Display label, or null when none was set (fall back to `id`). */
  name: string | null;
  orgId: string;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'archived'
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
}

export interface ExecResult {
  stdout:    string;
  stderr:    string;
  exit_code: number;
  error?:    string;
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
  size_bytes: number;
  took_ms: number;
  signed?: boolean;
}

export interface ForkResult {
  id: string;        // new sandbox id
  parent_id: string;
  state: string;
}

export interface ShareEntry {
  name:     string;
  size:     number;
  is_dir:   boolean;
  mode:     string;
  mtime_ms: number;
}
export interface ShareListResult { entries: ShareEntry[]; path: string; }
export interface ShareStatResult { size: number; is_dir: boolean; mode: string; mtime_ms: number; }
export interface SharePutResult  { path: string; bytes: number; }
export interface ShareInfo       { guest_mount: string; sandbox_id: string; fs_type: 'virtio-fs'; }

export interface RegionInfo { region: string; hosts: number; }

class PlatinumError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, message: string) {
    super(message);
    this.name = 'PlatinumError';
  }
}
export { PlatinumError };

// ───────────────────────── client ─────────────────────────

export class Platinum {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(opts: PlatinumOptions) {
    // Accept both `apiUrl` and `url` — every doc/quickstart uses `url`, so
    // honoring it stops a copy-pasted `new Platinum({url})` from silently
    // falling back to localhost and never reaching prod.
    this.apiUrl = (opts.apiUrl
      ?? opts.url
      ?? (typeof process !== 'undefined' ? process.env?.PT_API_URL : '')
      ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    this.token = opts.token;
    this._fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  // ──────────── low-level request ────────────
  async request<T = unknown>(
    method: string, path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; rawBody?: Uint8Array | string | ArrayBuffer | Blob; rawResponse?: boolean; query?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts?.timeoutMs ?? this.timeoutMs);
    try {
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
      const res = await this._fetch(this.apiUrl + path + q, { method, headers, body: payload, signal: ctl.signal });
      if (opts?.rawResponse) return res as unknown as T;
      const text = await res.text();
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        throw new PlatinumError(res.status, parsed ?? text, `${method} ${path} → ${res.status}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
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
     */
    create: async (
      spec: SandboxSpec,
      opts?: { waitForRunning?: boolean; waitTimeoutMs?: number },
    ): Promise<Sandbox> => {
      const body: Record<string, unknown> = { ...spec };
      // Convert a Template builder into the wire shape Platinum expects.
      if (spec.image && typeof (spec.image as { toImageSpec?: unknown }).toImageSpec === 'function') {
        body.image = (spec.image as { toImageSpec(): Record<string, unknown> }).toImageSpec();
      }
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
        'POST', '/v1/sandboxes', body, { query, timeoutMs: rpcMs },
      );
      return new Sandbox(this, created.id, {
        state: created.state, name: created.name ?? null, hostId: created.host_id, warm: created.warm,
        exposed: created.exposed,
      });
    },
    get:    async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${id}`),
    list:   async (opts?: { limit?: number; offset?: number; state?: string }): Promise<{ rows: SandboxState[]; total: number; has_more: boolean }> => {
      return this.request('GET', '/v1/sandboxes', undefined, {
        query: { paginated: 'true', limit: opts?.limit ?? 50, offset: opts?.offset ?? 0, state: opts?.state },
      });
    },
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${id}`); },
    /** Set or clear a sandbox's display label by id. Pass null/'' to clear it.
     *  Throws PlatinumError(409) if another active sandbox already uses the name. */
    rename: async (id: string, name: string | null): Promise<SandboxState> =>
      this.request('PATCH', `/v1/sandboxes/${id}`, { name }),
  };

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string; defaultCpu?: number; defaultRamMb?: number; defaultDiskGb?: number; region?: string | null }>> =>
      this.request('GET', '/v1/templates'),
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
  /** Ports that came pre-exposed in the create response (inline `expose:`).
   *  Populated only when spec.expose was set AND state reached `running`. */
  readonly exposed: ReadonlyArray<{ port: number; url: string; token?: string; public: boolean }>;

  constructor(public readonly client: Platinum, public readonly id: string, init: SandboxInit = {}) {
    this.warm = !!init.warm;
    this.name = init.name ?? null;
    this.hostId = init.hostId ?? null;
    this.exposed = init.exposed ?? [];
  }

  /** Convenience: URL of a port from the inline expose, or null if it
   *  wasn't pre-exposed. For ports added after create, call .expose(). */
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
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const intervalMs = opts?.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    let last: SandboxState;
    while (Date.now() < deadline) {
      last = await this.refresh();
      if (last.state === 'running') return last;
      if (last.state.startsWith('failed') || last.state === 'lost' || last.state === 'deleted') {
        throw new PlatinumError(0, last, `sandbox ${this.id} entered terminal state: ${last.state}`);
      }
      await sleep(intervalMs);
    }
    throw new PlatinumError(0, last!, `timeout waiting for running (last: ${last!.state})`);
  }

  async delete(): Promise<void> { await this.client.sandboxes.delete(this.id); }

  async pause():    Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/pause`, {}); }
  async resume():   Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/resume`, {}); }
  async fork():     Promise<ForkResult> { return this.client.request('POST', `/v1/sandboxes/${this.id}/fork`, {}); }
  async snapshot(opts?: { name?: string }): Promise<SnapshotResult> {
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

  // ── exec / run-code ──
  async exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const r = await this.client.request<{ result: ExecResult; error?: string }>(
      'POST', `/v1/sandboxes/${this.id}/exec`,
      { cmd, timeout_ms: opts?.timeoutMs ?? 30_000 },
      { timeoutMs: (opts?.timeoutMs ?? 30_000) + 5_000 },
    );
    if (r.error) throw new PlatinumError(0, r, r.error);
    return r.result;
  }
  /** Wrap a shell script — sugar for exec(['sh','-c', script]). */
  async sh(script: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }
  /** POST /v1/sandboxes/:id/run-code — run a snippet in a given language. */
  async runCode(code: string, opts?: { lang?: ExecLang; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exit_code: number }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/run-code`,
      { code, lang: opts?.lang ?? 'python', timeout_ms: opts?.timeoutMs ?? 30_000 });
  }

  // ── networking ──
  async expose(port: number): Promise<ExposeResult> {
    return this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, { port });
  }
  async unexpose(port: number): Promise<void> {
    await this.client.request('DELETE', `/v1/sandboxes/${this.id}/expose/${port}`);
  }

  // ── files (vsock — small reads/writes anywhere in the guest FS) ──
  readonly files = {
    read:  async (path: string): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path }, rawResponse: true });
      if (!res.ok) throw new PlatinumError(res.status, await res.text(), `read ${path}: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    write: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob): Promise<void> => {
      await this.client.request('PUT', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path }, rawBody: body });
    },
    delete: async (path: string): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path } });
    },
    list:  async (path: string): Promise<Array<{ name: string; size: number; mode: number; is_dir: boolean }>> => {
      // The API returns { ok, entries } (entries omitted when the dir is empty),
      // NOT a bare array — unwrap it so callers can iterate the result directly.
      const r = await this.client.request<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/list`, undefined, { query: { path } });
      if (r && r.ok === false) throw new PlatinumError(0, r, (r as { error?: string }).error || `files.list ${path} failed`);
      return r?.entries ?? [];
    },
    stat:  async (path: string): Promise<{ size: number; mode: string; mtime_ms: number }> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/files/mkdir`, undefined, { query: { path } });
    },
  };

  // ── share (virtio-fs — bulk file transfer; works while sandbox is paused) ──
  readonly share = {
    info:  async (): Promise<ShareInfo> => this.client.request('GET', `/v1/sandboxes/${this.id}/share/info`),
    list:  async (path = ''): Promise<ShareListResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/list`, undefined, { query: { path } }),
    stat:  async (path: string): Promise<ShareStatResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/stat`, undefined, { query: { path } }),
    get:   async (path: string, opts?: { timeoutMs?: number }): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/share/get`, undefined,
        { query: { path }, rawResponse: true, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 });
      if (!res.ok) throw new PlatinumError(res.status, await res.text(), `share get ${path}: ${res.status}`);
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
}

// ───────────────────────── helpers ─────────────────────────

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template parity).
export { Template } from './template';
export type { BuildStep, BuildOpts, BuildResult } from './template';
