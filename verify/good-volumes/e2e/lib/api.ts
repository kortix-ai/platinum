// Thin REST client for the volumes contract (section 4) and the sandbox calls
// the scenarios need. Raw fetch on purpose: the harness pins the WIRE shape, so
// an SDK bug cannot hide a server bug or the other way round.

export class ApiError extends Error {
  constructor(public status: number, public code: string, public body: any, public method: string, public path: string) {
    super(`${method} ${path} -> ${status} ${code}: ${typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
  }
}

export type Volume = {
  id: string; name: string; kind: string; temporary: boolean; head_commit_id: string; size_limit_bytes: number;
  logical_bytes: number; unique_bytes: number; file_count: number; region: string;
  forked_from: null | { volume_id: string; commit_id: string }; created_at: string; last_commit_at: string | null; live_mounts: number;
};
export type FileEntry = { path: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number; mtime: number };
export type Stat = FileEntry & { mode: number; uid: number; gid: number; symlink_target: string | null; version: string; commit_id: string };
export type Overwrite = { path: string; reason: string };
export type CommitResult = {
  commit_id: string; outcome: 'fast' | 'merged' | 'queued' | 'noop'; head_commit_id: string;
  overwritten: Overwrite[]; skipped: Overwrite[]; overwritten_count: number; duration_ms: number;
};
export type Commit = {
  id: string; volume_id: string; seq: number | null; on_head: boolean; kind: string; parent_id: string | null; base_id: string | null;
  merged_from: string[]; author: { kind: string; id: string | null; mount_id?: string }; created_at: string;
  logical_bytes: number; file_count: number; overwritten_count: number; tags: string[]; stats: Record<string, number>;
  overwritten?: Overwrite[];
};
export type Mount = {
  id: string; sandbox_id: string; volume_id: string; volume_name: string; mount_path: string; read_only: boolean; subdir: string;
  state: string; generation: number; base_commit_id: string; mounted_commit_id: string; last_commit_id: string | null;
  last_commit_at: string | null; dirty_bytes: number; unflushed: boolean; created_at: string;
};
export type Tag = { name: string; commit_id: string; created_at: string };
export type MountSpec = { volume: string; read_only?: boolean; subdir?: string };
export type ExecResult = { ok: boolean; stdout: string; stderr: string; exit_code: number; error?: string };

type Req = { body?: unknown; raw?: BodyInit; query?: Record<string, string | number | boolean | undefined>; headers?: Record<string, string>; timeoutMs?: number };

export class Http {
  constructor(public base: string, private token: string) {}

  async fetch(method: string, path: string, r: Req = {}): Promise<Response> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(r.query ?? {})) if (v !== undefined) q.set(k, String(v));
    const url = `${this.base}${path}${q.size ? `?${q}` : ''}`;
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, ...(r.headers ?? {}) };
    let body: BodyInit | undefined = r.raw;
    if (r.body !== undefined) { body = JSON.stringify(r.body); headers['content-type'] = 'application/json'; }
    // timeout:false turns off Bun's own 5 min fetch cap; the signal is the limit.
    const once = () => fetch(url, { method, headers, body, signal: AbortSignal.timeout(r.timeoutMs ?? 120_000), timeout: false } as RequestInit);
    // The rig is reached through a tunnel that a loaded laptop can drop for a
    // moment. A read is retried; a write only when it never got out.
    for (let attempt = 1; ; attempt++) {
      try {
        return await once();
      } catch (e) {
        const msg = String(e);
        const notSent = /Unable to connect|ECONNREFUSED|ConnectionRefused/i.test(msg);
        if (attempt >= 6 || !(notSent || (method === 'GET' && /socket connection was closed|ECONNRESET/i.test(msg)))) throw e;
        await Bun.sleep(2000 * attempt);
      }
    }
  }

  async json<T = any>(method: string, path: string, r: Req = {}): Promise<T> {
    const res = await this.fetch(method, path, r);
    const text = await res.text();
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    if (!res.ok) throw new ApiError(res.status, parsed?.code ?? `http_${res.status}`, parsed, method, path);
    return parsed as T;
  }
}

const enc = encodeURIComponent;
const mountRef = (m: string) => (m.startsWith('vm_') ? m : enc(m));

export class Api {
  readonly http: Http;
  constructor(base: string, token: string) { this.http = new Http(base, token); }

  // ---- volumes (4.2)
  createVolume(name: string, syncMode: 'git' | 'drive' = 'git') { return this.http.json<Volume>('POST', '/v1/volumes', { body: { name, sync_mode: syncMode } }); }
  createTemp() { return this.http.json<Volume>('POST', '/v1/volumes', { body: { temporary: true } }); }
  openVolume(name: string) { return this.http.json<Volume>('PUT', `/v1/volumes/${enc(name)}`, { body: {} }); }
  getVolume(v: string) { return this.http.json<Volume>('GET', `/v1/volumes/${enc(v)}`); }
  listVolumes(q: { limit?: number; before?: string; include_temporary?: boolean } = {}) {
    return this.http.json<{ volumes: Volume[]; next_cursor: string | null }>('GET', '/v1/volumes', { query: q });
  }
  deleteVolume(v: string, missingOk = false) { return this.http.json('DELETE', `/v1/volumes/${enc(v)}`, { query: { missing_ok: missingOk } }); }
  renameVolume(v: string, name: string) { return this.http.json<Volume>('PATCH', `/v1/volumes/${enc(v)}`, { body: { name } }); }
  heartbeat(v: string) { return this.http.json('POST', `/v1/volumes/${enc(v)}/heartbeat`); }
  limits() { return this.http.json<Record<string, number>>('GET', '/v1/volumes/limits'); }
  volumeMounts(v: string) { return this.http.json<{ mounts: Mount[] }>('GET', `/v1/volumes/${enc(v)}/mounts`); }
  history(v: string, q: { limit?: number; before?: string; include_side?: boolean } = {}) {
    return this.http.json<{ commits: Commit[]; next_cursor: string | null }>('GET', `/v1/volumes/${enc(v)}/commits`, { query: q });
  }
  commit(v: string, ref: string) { return this.http.json<Commit>('GET', `/v1/volumes/${enc(v)}/commits/${enc(ref)}`); }
  tag(v: string, tag: string, commit?: string) { return this.http.json<Tag>('PUT', `/v1/volumes/${enc(v)}/tags/${enc(tag)}`, { body: commit ? { commit } : {} }); }
  untag(v: string, tag: string) { return this.http.json('DELETE', `/v1/volumes/${enc(v)}/tags/${enc(tag)}`); }
  tags(v: string) { return this.http.json<{ tags: Tag[] }>('GET', `/v1/volumes/${enc(v)}/tags`); }
  restore(v: string, to: string) { return this.http.json<Commit>('POST', `/v1/volumes/${enc(v)}/restore`, { body: { to } }); }
  fork(v: string, name: string, at?: string) { return this.http.json<Volume>('POST', `/v1/volumes/${enc(v)}/fork`, { body: at ? { name, at } : { name } }); }

  // ---- files (4.3)
  ls(v: string, path = '/', q: { recursive?: boolean; limit?: number; cursor?: string; at?: string } = {}) {
    return this.http.json<{ entries: FileEntry[]; next_cursor: string | null; commit_id: string }>('GET', `/v1/volumes/${enc(v)}/files`, { query: { path, ...q } });
  }
  async lsAll(v: string, path = '/', at?: string): Promise<FileEntry[]> {
    const out: FileEntry[] = []; let cursor: string | undefined;
    do {
      const p = await this.ls(v, path, { recursive: true, limit: 1000, cursor, at });
      out.push(...p.entries); cursor = p.next_cursor ?? undefined;
    } while (cursor);
    return out;
  }
  stat(v: string, path: string, at?: string) { return this.http.json<Stat>('GET', `/v1/volumes/${enc(v)}/files/stat`, { query: { path, at } }); }
  async read(v: string, path: string, o: { at?: string; range?: string } = {}): Promise<{ status: number; body: Uint8Array; commit: string | null; etag: string | null }> {
    const res = await this.http.fetch('GET', `/v1/volumes/${enc(v)}/files/content`, { query: { path, at: o.at }, headers: o.range ? { range: o.range } : {} });
    if (!res.ok) { const t = await res.text(); let b: any = t; try { b = JSON.parse(t); } catch {} throw new ApiError(res.status, b?.code ?? `http_${res.status}`, b, 'GET', path); }
    return { status: res.status, body: new Uint8Array(await res.arrayBuffer()), commit: res.headers.get('x-pt-commit'), etag: res.headers.get('etag') };
  }
  async readText(v: string, path: string, at?: string) { return new TextDecoder().decode((await this.read(v, path, { at })).body); }
  write(v: string, path: string, data: string | Uint8Array, o: { overwrite?: boolean; mode?: string } = {}) {
    return this.http.json<CommitResult & { path: string; size: number; version: string }>('PUT', `/v1/volumes/${enc(v)}/files/content`,
      { query: { path, overwrite: o.overwrite ?? true, mode: o.mode }, raw: data as BodyInit, headers: { 'content-type': 'application/octet-stream' } });
  }
  uploadPlan(v: string, plan: { overwrite?: boolean; files: { path: string; size: number; mode?: number; mtime?: number; blocks: string[] }[]; dirs?: string[] }) {
    return this.http.json<{ upload_id: string; missing: string[]; expires_at: string; reserved_bytes?: number }>('POST', `/v1/volumes/${enc(v)}/files/upload`, { body: plan });
  }
  uploadBlock(v: string, uploadId: string, sha: string, data: Uint8Array) {
    return this.http.json('PUT', `/v1/volumes/${enc(v)}/files/upload/${uploadId}/blocks/${sha}`, { raw: data as BodyInit, headers: { 'content-type': 'application/octet-stream' } });
  }
  listUploads(v: string) {
    return this.http.json<{ uploads: { upload_id: string; created_at: string; expires_at: string; reserved_bytes: number }[] }>('GET', `/v1/volumes/${enc(v)}/files/upload`);
  }
  cancelUpload(v: string, uploadId: string) {
    return this.http.json<{ upload_id: string; cancelled: boolean; staged_bytes: number | null }>('DELETE', `/v1/volumes/${enc(v)}/files/upload/${uploadId}`);
  }
  uploadCommit(v: string, uploadId: string) { return this.http.json<CommitResult & { files: number }>('POST', `/v1/volumes/${enc(v)}/files/upload/${uploadId}/commit`, { body: {} }); }
  copy(v: string, src: string, dst: string, o: { recursive?: boolean; overwrite?: boolean } = {}) {
    return this.http.json<CommitResult>('POST', `/v1/volumes/${enc(v)}/files/copy`, { body: { src, dst, recursive: o.recursive ?? false, overwrite: o.overwrite ?? false } });
  }
  move(v: string, src: string, dst: string, o: { overwrite?: boolean } = {}) {
    return this.http.json<CommitResult>('POST', `/v1/volumes/${enc(v)}/files/move`, { body: { src, dst, overwrite: o.overwrite ?? false } });
  }
  remove(v: string, path: string, recursive = false) { return this.http.json<CommitResult>('DELETE', `/v1/volumes/${enc(v)}/files`, { query: { path, recursive } }); }

  // ---- sandboxes (4.4 plus lifecycle)
  createSandbox(body: { template: string; cpu?: number; ram_mb?: number; disk_gb?: number; volumes?: Record<string, MountSpec> | unknown[]; volume_ids?: string[] }) {
    return this.http.json<any>('POST', '/v1/sandboxes', { body, timeoutMs: 180_000 });
  }
  getSandbox(id: string) { return this.http.json<any>('GET', `/v1/sandboxes/${id}`); }
  deleteSandbox(id: string) { return this.http.json('DELETE', `/v1/sandboxes/${id}`); }
  lifecycle(id: string, op: 'stop' | 'start' | 'pause' | 'resume' | 'archive') { return this.http.json<any>('POST', `/v1/sandboxes/${id}/${op}`, { body: {}, timeoutMs: 300_000 }); }
  cloneSandbox(id: string) { return this.http.json<any>('POST', `/v1/sandboxes/${id}/clone`, { body: {}, timeoutMs: 300_000 }); }
  async exec(id: string, cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
    const r = await this.http.json<{ result: ExecResult; error?: string }>('POST', `/v1/sandboxes/${id}/exec`, { body: { cmd, timeout_ms: timeoutMs }, timeoutMs: timeoutMs + 30_000 });
    return { ok: r.result?.ok ?? false, stdout: r.result?.stdout ?? '', stderr: r.result?.stderr ?? '', exit_code: r.result?.exit_code ?? -1, error: r.result?.error ?? r.error };
  }
  /** A managed process (POST /processes): it outlives the request, unlike an exec's children. */
  startProcess(id: string, cmd: string, cwd?: string) {
    return this.http.json<{ handle: string; pid: number }>('POST', `/v1/sandboxes/${id}/processes`, { body: cwd ? { cmd, cwd } : { cmd } });
  }
  killProcess(id: string, handle: string) { return this.http.json('DELETE', `/v1/sandboxes/${id}/processes/${handle}`); }
  attach(id: string, mountPath: string, spec: MountSpec) { return this.http.json<Mount>('POST', `/v1/sandboxes/${id}/volumes/${mountRef(mountPath)}`, { body: spec, timeoutMs: 60_000 }); }
  detach(id: string, mount: string, commit = true) { return this.http.json<{ commit: CommitResult | null }>('DELETE', `/v1/sandboxes/${id}/volumes/${mountRef(mount)}`, { query: { commit }, timeoutMs: 120_000 }); }
  sandboxMounts(id: string) { return this.http.json<{ mounts: Mount[] }>('GET', `/v1/sandboxes/${id}/volumes`); }
  sandboxMount(id: string, mount: string) { return this.http.json<Mount>('GET', `/v1/sandboxes/${id}/volumes/${mountRef(mount)}`); }
  mountCommit(id: string, mount: string, wait = true) { return this.http.json<CommitResult>('POST', `/v1/sandboxes/${id}/volumes/${mountRef(mount)}/commit`, { body: { wait }, timeoutMs: 120_000 }); }
  mountPull(id: string, mount: string) {
    return this.http.json<{ commit: CommitResult | null; head_commit_id: string; mounted_commit_id: string; generation: number }>('POST', `/v1/sandboxes/${id}/volumes/${mountRef(mount)}/pull`, { body: {}, timeoutMs: 120_000 });
  }
}

export class Admin {
  readonly http: Http;
  constructor(base: string, token: string) { this.http = new Http(base, token); }
  hosts() { return this.http.json<any>('GET', '/v1/admin/hosts').then((r) => (Array.isArray(r) ? r : r.hosts ?? [])); }
  setConfig(key: string, value: unknown) { return this.http.json('PUT', `/internal/admin/config/${enc(key)}`, { body: { value } }); }
  orgOverride(orgId: string, patch: Record<string, unknown>, unset: string[] = []) { return this.http.json('PATCH', `/internal/admin/org-overrides/${enc(orgId)}`, { body: { set: patch, unset } }); }
}

/** Runs fn and returns the ApiError it threw, or fails when it did not throw. */
export async function expectError(fn: () => Promise<unknown>, status: number, code: string): Promise<ApiError> {
  try { await fn(); } catch (e) {
    if (e instanceof ApiError && e.status === status && e.code === code) return e;
    throw new Error(`expected ${status} ${code}, got ${e instanceof ApiError ? `${e.status} ${e.code}: ${JSON.stringify(e.body).slice(0, 300)}` : String(e)}`);
  }
  throw new Error(`expected ${status} ${code}, the call succeeded`);
}
