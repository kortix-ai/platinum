// What an agent run needs of the sandbox it runs in. Every call is one of the
// public sandbox routes (exec, processes, files), so ownership, confinement,
// rate limits, the spend gate and host routing are theirs, not repeated here.

/** One request to a sandbox route, `path` relative to /v1/sandboxes/:id. */
export type SandboxRequest = (method: string, path: string, o?: {
  query?: Record<string, string | number>; json?: unknown; bytes?: Uint8Array;
}) => Promise<{ status: number; bytes: Uint8Array }>;

/** A sandbox route's refusal, passed to the caller as it was answered. */
export class GuestError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(String(body.error ?? `the sandbox answered ${status}`));
    this.name = 'GuestError';
  }
  get code(): string | undefined { return typeof this.body.code === 'string' ? this.body.code : undefined; }
}

export interface Guest {
  exec(cmd: string[]): Promise<{ exit_code: number; stderr: string }>;
  start(cmd: string[]): Promise<void>;
  processes(): Promise<{ handle: string; cmd: string[]; running: boolean }[]>;
  stdin(handle: string, data: string): Promise<void>;
  kill(handle: string): Promise<void>;
  /** Up to `limit` bytes from `offset`; null when there is no such file. */
  read(path: string, offset: number, limit: number): Promise<Uint8Array | null>;
  write(path: string, data: string): Promise<void>;
  /** The names in a directory; empty when there is none. */
  list(path: string): Promise<string[]>;
}

/**
 * A process handle as a path segment. The guest reports it and the caller's key is what calls the
 * path, so a handle like `../../sbx_other/stop` from a sandbox whose agent was replaced must not
 * reach another route: no character that could leave the segment is let through.
 */
const segment = (handle: string): string => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(handle)) throw new GuestError(502, { error: 'the sandbox reported an invalid process handle', code: 'guest_invalid_reply' });
  return handle;
};

export function sandboxGuest(request: SandboxRequest): Guest {
  const parse = (bytes: Uint8Array): any => {
    const text = new TextDecoder().decode(bytes);
    try { return JSON.parse(text); } catch { return { error: text.slice(0, 500) }; }
  };
  const ok = async (...args: Parameters<SandboxRequest>) => {
    const r = await request(...args);
    if (r.status >= 300) throw new GuestError(r.status, parse(r.bytes));
    return r.bytes;
  };
  const missing = (e: unknown) => e instanceof GuestError && e.status === 404 && e.code !== 'sandbox_not_found';
  return {
    async exec(cmd) { return parse(await ok('POST', '/exec', { json: { cmd, timeout_ms: 30_000 } })).result; },
    async start(cmd) { await ok('POST', '/processes', { json: { cmd } }); },
    async processes() { return parse(await ok('GET', '/processes')).procs ?? []; },
    async stdin(handle, data) { await ok('POST', `/processes/${segment(handle)}/stdin`, { json: { data } }); },
    async kill(handle) { await ok('DELETE', `/processes/${segment(handle)}`); },
    async write(path, data) { await ok('PUT', '/files', { query: { path }, bytes: new TextEncoder().encode(data) }); },
    async read(path, offset, limit) {
      try { return await ok('GET', '/files', { query: { path, offset, limit } }); }
      catch (e) { if (missing(e)) return null; throw e; }
    },
    async list(path) {
      try { return (parse(await ok('GET', '/files/list', { query: { path } })).entries ?? []).map((e: { name: string }) => e.name); }
      catch (e) { if (missing(e)) return []; throw e; }
    },
  };
}
