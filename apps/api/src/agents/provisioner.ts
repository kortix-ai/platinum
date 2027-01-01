// Where a session runs.
//
// A session is two volumes and a disposable sandbox. The volumes are the
// session: its state (/state: PI's session file and the event log, root only)
// and its workspace (the tools' working directory). The sandbox is built from
// the agent's image with the worker added and both volumes mounted; PI runs
// there, and so do the agent's tools, as an unprivileged user. Any sandbox can
// be thrown away and built again on the same volumes, so a lost sandbox, a new
// worker release and a change of agent version are the same operation:
// ensureWorker builds a new one where the old is gone, broken or (while not
// running) out of date.
//
// PlatinumProvisioner composes the platform's own primitives and invents none.
// Every call goes through the in-process dispatcher (compat/core/dispatch.ts),
// so the spend gate, the scope checks and the audit net apply exactly as for a
// client's own call.
//
// LocalProvisioner runs the worker as a process on this machine and a
// directory as its computer. Development and tests only.

import { createServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Hono } from 'hono';
import { LIVE_MOUNT_STATES } from '../vol/volumeMountState';
import type { AuthCtx } from '../auth';
import { internalRequest } from '../compat/core/dispatch';
import { exclusiveMountsEnabled, orgSpecLimits } from '../config';
import { DEFAULT_SIZE, sessionImageSpec, WORKER_PORT, WORKER_STATE_DIR, type SessionImage } from './workerImage';

export interface SessionRef {
  id: string;
  sandboxId: string | null;
  /** sessionImageKey of the image and size the sandbox was built with. */
  imageKey: string | null;
  stateVolumeId: string | null;
  workspaceVolumeId: string | null;
}

/** The session's sandbox, as its agent version describes it. */
export interface SandboxSpec extends SessionImage {
  cpu?: number;
  ram_mb?: number;
  disk_gb?: number;
}

export interface WorkerEndpoint {
  url: string;
  /** The private preview token, sent as x-pt-token. Absent for a local worker. */
  previewToken?: string;
}

export interface CreateWorkerInput {
  session: SessionRef;
  /** The session's worker token: the worker's env, and its credential both ways. */
  token: string;
  /** The URL the worker calls back on (/agent-worker/v1). */
  apiUrl: string;
  /** Org secrets the egress proxy injects into the sandbox's requests (the model key, the session's own). */
  secrets: string[];
  sandbox: SandboxSpec;
  /** Volumes the session mounts besides its own: shared, never deleted with it. */
  mounts: SessionMount[];
  /** Allow the worker's scripted test model (agents.test_model_enabled). */
  testModel?: boolean;
  /** Records a new sandbox as soon as it exists, so a delete or a crash mid-create can still find it. */
  onSandbox?: (r: { sandboxId: string; imageKey: string }) => Promise<void>;
}

export interface SessionVolumes { stateVolumeId: string; workspaceVolumeId: string }

/** The versions of a running session's volumes a fork is made at. Absent: the volume's newest, once its last writer is done. */
export interface VolumesAt { state?: string; workspace?: string }

export interface SessionMount { volume: string; path: string; read_only: boolean }

/** A mount as GET /v1/volumes/:v/mounts lists it: the fields the provisioner reads. */
interface VolumeMountRow { id: string; sandbox_id: string; read_only: boolean; state: string }

export interface WorkerUp {
  sandboxId: string;
  imageKey: string;
  endpoint: WorkerEndpoint;
  /** What it took: the sandbox was already running, was started, or was built. */
  how: 'running' | 'started' | 'built';
  /** Why a sandbox was built: the session had none yet, or its old one was gone, broken, would not start, or out of date. */
  reason?: 'first' | 'gone' | 'broken' | 'would_not_start' | 'outdated';
  /** The sandbox it replaced. */
  replaced?: string;
}

export class ProvisionError extends Error {
  constructor(message: string, readonly status = 502, readonly code = 'provision_failed') { super(message); }
}

export interface Provisioner {
  readonly kind: 'platinum' | 'local';
  /** A volume a session asks to mount: its id when the caller may use it, else a refusal. */
  checkVolume(auth: AuthCtx, ref: string, write: boolean, opts?: { isSessionVolume?: (id: string) => Promise<boolean> }): Promise<string>;
  /** The session's two volumes, made once at create. */
  createVolumes(auth: AuthCtx, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes>;
  /** Saves a running session's two volumes as they are now, for a fork of them. */
  commitVolumes(auth: AuthCtx, s: SessionRef, cwd: string): Promise<VolumesAt>;
  /** Waits until a stopped session's volumes hold everything its sandbox wrote. Refused, retryable, when that takes too long. */
  untilSaved(auth: AuthCtx, s: SessionRef): Promise<void>;
  /** Two volumes for a new session, copy-on-write copies of another session's. */
  forkVolumes(auth: AuthCtx, from: SessionRef, at: VolumesAt, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes>;
  /**
   * The session's worker, answering. A running sandbox is used as it is. A
   * stopped one is started, unless its image is out of date: then, like a
   * sandbox that is gone or broken (or none yet), it is replaced by a new one
   * on the same volumes.
   */
  ensureWorker(auth: AuthCtx, s: SessionRef, input: CreateWorkerInput): Promise<WorkerUp>;
  /** What ensureWorker would build the session's sandbox from now: one made from another key is out of date. */
  imageKey(auth: AuthCtx, input: CreateWorkerInput): string;
  /**
   * Stops the session's sandbox; the volumes stay. Its memory is kept, so the
   * same worker process goes on when it starts, unless `fresh`: then the next
   * start boots a new one. False: it was not running, and nothing changed.
   */
  stopWorker(auth: AuthCtx, s: SessionRef, opts?: { fresh?: boolean }): Promise<boolean>;
  /** Whether the session's sandbox is running now. Never wakes it. `unknown`: the platform did not say. */
  isRunning(auth: AuthCtx, s: SessionRef): Promise<'running' | 'stopped' | 'unknown'>;
  /** The sandbox's own log (the worker's stdout), for when the worker cannot answer. Never wakes it. */
  sandboxLog(auth: AuthCtx, s: SessionRef, tail: number): Promise<string[] | null>;
  /** Deletes the session's sandbox and both volumes. Missing parts are fine. */
  destroy(auth: AuthCtx, s: SessionRef): Promise<void>;
}

/**
 * What a session's sandbox is built from: its image spec (which carries the
 * worker bundle), its size and the secrets bound to it, all fixed when it is
 * made. A sandbox whose key differs from the session's current one is out of
 * date.
 */
export function sessionImageKey(spec: SandboxSpec, size: { cpu: number; ram_mb: number; disk_gb: number }, secrets: string[] = []): string {
  return createHash('sha256').update(JSON.stringify({ image: sessionImageSpec(spec), size, ...(secrets.length ? { secrets: [...secrets].sort() } : {}) })).digest('hex').slice(0, 16);
}

/**
 * The sandbox's size: the agent's own, else DEFAULT_SIZE held to the
 * organization's per-sandbox limit, so the default fits every plan. A size
 * the agent names is passed as it is, and a plan too small for it says so.
 */
export function sessionSize(spec: SandboxSpec, limits: { maxCpu: number; maxRamMb: number; maxDiskGb: number }) {
  return {
    cpu: spec.cpu ?? Math.min(DEFAULT_SIZE.cpu, limits.maxCpu),
    ram_mb: spec.ram_mb ?? Math.min(DEFAULT_SIZE.ram_mb, limits.maxRamMb),
    disk_gb: spec.disk_gb ?? Math.min(DEFAULT_SIZE.disk_gb, limits.maxDiskGb),
  };
}
/** How long the first session on a deployment may wait for the worker image to build. */
const IMAGE_BUILD_TIMEOUT_MS = 15 * 60_000;
const WORKER_READY_TIMEOUT_MS = 90_000;
/** Between two looks at a worker that is coming up: a session's first token waits on it. */
const HEALTH_POLL_MS = 50;

// ── Platinum ──────────────────────────────────────────────────────────────

// The route already checked agents:<action>. The in-process sandbox and
// volume calls act only on this session's own resources, so the agents grant
// is carried as the sandboxes/volumes grant those calls need. A key's
// secrets:use (to bind the model secret to the sandbox) and its sandbox:<id>
// confinement are carried as they are: never widened, never dropped.
export function platformCaller(auth: AuthCtx): AuthCtx {
  if (!Array.isArray(auth.scopes) || auth.scopes.includes('*')) return auth;
  const keep = auth.scopes.filter((sc) => sc.startsWith('sandbox:') || (sc === 'secrets:use' || sc === 'secrets:*'));
  // Reading a session wakes its stopped worker, which is a start: a write on its own sandbox.
  // The session's image is an inline image spec, which builds (or reuses) a template.
  return { ...auth, scopes: ['sandboxes:write', 'volumes:write', 'templates:write', ...keep] };
}

async function volumeCall(auth: AuthCtx, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const { volumesRoute } = await import('../api/volumes');
  const app = new Hono<any>();
  // inProcessCaller: this request carries no credential of its own (auth is set here), so the volume routes
  // never forward it to another region (vol/defaultRegion.ts): there it would arrive unauthenticated.
  app.use('*', async (c, next) => { c.set('auth', platformCaller(auth)); c.set('inProcessCaller', true); await next(); });
  app.route('/', volumesRoute);
  const init: RequestInit = { method };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
  const res = await app.request(path, init);
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/**
 * The platform calls PlatinumProvisioner makes. In the control plane they go
 * through the in-process dispatcher; a live end-to-end run of a branch points
 * them at a deployed API over HTTP instead (scripts/agents-live-e2e.ts), so
 * the provisioner under test is this one, unchanged.
 */
export interface PlatformApi {
  /** /v1/sandboxes{path}: JSON in, JSON out. */
  sandboxes(auth: AuthCtx, method: string, path: string, body?: unknown, query?: Record<string, string | number>, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  /** /v1/volumes{path}. */
  volumes(auth: AuthCtx, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  exclusiveMounts(auth: AuthCtx): boolean;
  /** The organization's per-sandbox size limit. */
  sizeLimits(auth: AuthCtx): { maxCpu: number; maxRamMb: number; maxDiskGb: number };
}

export const inProcessPlatform: PlatformApi = {
  sandboxes: (auth, method, path, body, query, headers) => internalRequest<any>(platformCaller(auth), method, path, body, query, undefined, headers ? { headers } : undefined),
  volumes: volumeCall,
  exclusiveMounts: (auth) => exclusiveMountsEnabled(auth.orgId),
  sizeLimits: (auth) => orgSpecLimits(auth.orgId),
};

/** An answer that is not the platform's own: a gateway's 502/503/504, with no JSON error of the platform's. */
export function lostAnswer(r: { status: number; body: any }): boolean {
  return [502, 503, 504].includes(r.status) && !(r.body && typeof r.body === 'object' && typeof r.body.code === 'string');
}

/** A create the platform says to retry: its image is still building, or the build lost its host. */
export function buildPending(r: { status: number; body: any }): boolean {
  return r.status === 503 && (r.body?.code === 'image_build_pending' || (r.body?.code === 'image_build_unavailable' && r.body?.retryable === true));
}

function fail(what: string, r: { status: number; body: any }): never {
  const msg = r.body?.error ?? r.body?.message ?? `HTTP ${r.status}`;
  // A spend or scope refusal is the caller's to see as it is.
  if (r.status === 402 || r.status === 403 || r.status === 409 || r.status === 429) throw new ProvisionError(`${what}: ${msg}`, r.status, r.body?.code ?? 'provision_refused');
  throw new ProvisionError(`${what}: ${msg}`);
}

export async function waitForHealth(endpoint: WorkerEndpoint, timeoutMs = WORKER_READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${endpoint.url}/health`, { headers: endpoint.previewToken ? { 'x-pt-token': endpoint.previewToken } : {}, signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (e: any) { last = String(e?.message ?? e); }
    await Bun.sleep(HEALTH_POLL_MS);
  }
  throw new ProvisionError(`the worker did not answer within ${Math.round(timeoutMs / 1000)}s (${last})`, 504, 'worker_not_ready');
}

/** The last error in a worker's log lines (pi-worker log.ts writes JSON); null when it logged none. */
export function workerError(lines: string[] | null): string | null {
  for (const line of [...(lines ?? [])].reverse()) {
    const json = line.slice(Math.max(line.indexOf('{'), 0));
    try { const e = JSON.parse(json); if (e?.event === 'error' && typeof e.message === 'string') return e.message.slice(0, 500); } catch { /* not the worker's */ }
  }
  return null;
}

/** Refusals that are the caller's own (spend, scope, rate): never worked around. */
const CALLERS_REFUSAL = [402, 403, 429];
/**
 * A session's own volumes are its alone: its transcript (agent-state-*) and its
 * workspace (agent-workspace-*) are never mounted into another session, where
 * that session's agent could read or change them.
 */
function refuseSessionVolume(ref: string, name: string) {
  if (/^agent-(state|workspace)-/.test(name)) {
    throw new ProvisionError(`${ref} is a session's own volume and cannot be mounted into another session`, 400, 'session_volume');
  }
}

/** The platform's answers for a sandbox that is gone or will never run again. */
const DEAD_STATES = ['error', 'failed', 'deleted', 'deleting', 'destroyed'];
/**
 * A create that names a volume an old sandbox is still letting go of: busy,
 * its last writes still being saved (volume_flushing), unsaved, in use. The
 * platform says to retry shortly.
 */
const volumeHeld = (code: unknown) => typeof code === 'string' && /^(exclusive_|root_)?volume_(busy|flushing|unsaved|in_use)$/.test(code);

const EXPOSE_WORKER = { port: WORKER_PORT, public: false, ttl_seconds: 7 * 86400 };
/** The token rides in a header, not in the URL. */
const exposedEndpoint = (e: { url: string; token?: string }): WorkerEndpoint => ({ url: String(e.url).replace(/\?t=.*$/, '').replace(/\/$/, ''), previewToken: e.token });
const volumeSlug = (sessionId: string) => sessionId.toLowerCase().replace(/_/g, '-');

/** How long a fork of a just-stopped session waits for its last writes. */
const SAVE_WAIT_MS = 15_000;

export class PlatinumProvisioner implements Provisioner {
  readonly kind = 'platinum' as const;
  constructor(private readonly api: PlatformApi = inProcessPlatform) {}

  private async expose(auth: AuthCtx, sandboxId: string): Promise<WorkerEndpoint> {
    const r = await this.api.sandboxes(auth, 'POST', `/${sandboxId}/expose`, EXPOSE_WORKER);
    if (r.status !== 200) fail('expose the worker', r);
    return exposedEndpoint(r.body);
  }

  async checkVolume(auth: AuthCtx, ref: string, _write: boolean, opts: { isSessionVolume?: (id: string) => Promise<boolean> } = {}): Promise<string> {
    const r = await this.api.volumes(auth, 'GET', `/${encodeURIComponent(ref)}`);
    if (r.status === 404) throw new ProvisionError(`no volume ${ref} in this organization`, 404, 'volume_not_found');
    if (r.status !== 200 || !r.body?.id) fail(`read volume ${ref}`, r);
    refuseSessionVolume(ref, String(r.body.name ?? ''));
    await opts.isSessionVolume?.(r.body.id as string).then((own) => { if (own) refuseSessionVolume(ref, 'agent-state-'); });
    return r.body.id as string;
  }

  async createVolumes(auth: AuthCtx, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes> {
    // Mounted exclusive (createSandbox) where the organization has exclusive
    // mounts, and only a block volume takes an exclusive mount: without a type
    // the volume took the API's default, a shared one wherever shared volumes
    // are served, and the session's sandbox was refused ("exclusive applies to
    // block volumes only").
    const exclusive = this.api.exclusiveMounts(auth);
    const spec = (name: string) => (exclusive ? { name, type: 'block' } : { name });
    return this.makeVolumes(auth, sessionId, onCreated, (_which, name) => this.api.volumes(auth, 'POST', '/', spec(name)));
  }

  // A session's mounts are read and saved through the volume routes, never
  // /v1/sandboxes/:id/volumes*: api/volumes.ts serves those beside the
  // sandboxes route on the public app only, and the in-process dispatcher
  // (compat/core/dispatch.ts) mounts the sandboxes route alone. There every
  // fork of a running session was a bare 404, "save /workspace: HTTP 404"
  // (the pre-prod gate's agents.session_fork, 2026-12-27), and a fork of a
  // stopped one never waited for its last writes: the mount list was a 404
  // too, read as "no sandbox".

  /** The live mounts of a session volume. Null: the volume is gone. */
  private async mountsOf(auth: AuthCtx, volumeId: string): Promise<VolumeMountRow[] | null> {
    const r = await this.api.volumes(auth, 'GET', `/${volumeId}/mounts`);
    if (r.status === 404) return null;
    if (r.status !== 200 || !Array.isArray(r.body?.mounts)) fail(`read the mounts of volume ${volumeId}`, r);
    return r.body.mounts as VolumeMountRow[];
  }

  async commitVolumes(auth: AuthCtx, s: SessionRef, cwd: string): Promise<VolumesAt> {
    const commit = async (volumeId: string | null, path: string) => {
      const mine = volumeId && s.sandboxId ? (await this.mountsOf(auth, volumeId))?.find((m) => m.sandbox_id === s.sandboxId && !m.read_only) : undefined;
      if (!volumeId || !mine) throw new ProvisionError(`${path} is not mounted in the session's sandbox; retry shortly`, 409, 'sandbox_not_running');
      // That one mount: POST /v1/volumes/:v/commit with mount_id, the route that replaces the sandbox's.
      const r = await this.api.volumes(auth, 'POST', `/${volumeId}/commit`, { mount_id: mine.id });
      // Still running past the route's hold (reason commit_pending), or a host commit that failed and may be tried
      // again: both retryable 503s, the caller's to retry, not a failed fork.
      if (r.status === 503 && r.body?.retryable === true) {
        throw new ProvisionError(r.body?.reason === 'commit_pending' ? `${path} is still being saved; retry shortly` : `save ${path}: ${r.body?.error ?? 'the commit did not complete'}; retry shortly`, 409, 'volume_busy');
      }
      if (r.status !== 200 || !r.body?.commit_id) fail(`save ${path}`, r);
      return r.body.commit_id as string;
    };
    const [state, workspace] = await Promise.all([commit(s.stateVolumeId, WORKER_STATE_DIR), commit(s.workspaceVolumeId, cwd)]);
    return { state, workspace };
  }

  async untilSaved(auth: AuthCtx, s: SessionRef): Promise<void> {
    if (!s.sandboxId) return;
    const until = Date.now() + SAVE_WAIT_MS;
    const ids = [s.stateVolumeId, s.workspaceVolumeId].filter((v): v is string => !!v);
    for (;;) {
      // A read that failed is no answer: looked at again until the wait runs out. A refusal of the caller's (spend, scope, rate) stands.
      const lists = await Promise.all(ids.map((v) => this.mountsOf(auth, v).catch((e) => { if (e instanceof ProvisionError && e.status !== 502) throw e; return undefined; })));
      const open = lists.some((ms) => ms === undefined || ms?.some((m) => m.sandbox_id === s.sandboxId && (LIVE_MOUNT_STATES as readonly string[]).includes(m.state)));
      if (!open) return;
      if (Date.now() > until) throw new ProvisionError('the session was just stopped and its files are still being saved; retry shortly', 409, 'volume_busy');
      await Bun.sleep(250);
    }
  }

  async forkVolumes(auth: AuthCtx, from: SessionRef, at: VolumesAt, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes> {
    return this.makeVolumes(auth, sessionId, onCreated, (which, name) => {
      const [src, commit] = which === 'state' ? [from.stateVolumeId, at.state] : [from.workspaceVolumeId, at.workspace];
      return this.api.volumes(auth, 'POST', `/${src}/fork`, { name, ...(commit ? { at: commit } : {}) });
    });
  }

  /** The session's two volumes, side by side. Nothing half-made outlives a failure. */
  private async makeVolumes(auth: AuthCtx, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>,
    make: (which: 'state' | 'workspace', name: string) => Promise<{ status: number; body: any }>): Promise<SessionVolumes> {
    const made: Partial<SessionVolumes> = {};
    const one = async (which: 'state' | 'workspace') => {
      const r = await make(which, `agent-${which}-${volumeSlug(sessionId)}`);
      if (r.status !== 200 && r.status !== 201) fail(`create the ${which} volume`, r);
      const got = which === 'state' ? { stateVolumeId: r.body.id as string } : { workspaceVolumeId: r.body.id as string };
      Object.assign(made, got);
      await onCreated(got);
      // One writer, and an fsync that returns only once the write is off the
      // host: what events.jsonl's fsync relies on. Where an organization has
      // no exclusive mounts the volume is shared and keeps its default.
      if (which === 'state' && this.api.exclusiveMounts(auth)) {
        const d = await this.api.volumes(auth, 'PATCH', `/${made.stateVolumeId}`, { durability: 'fsync' });
        if (d.status >= 400) fail('make the state volume durable', d);
      }
    };
    // Both settled before either's failure is acted on, so the cleanup knows both.
    const failed = (await Promise.allSettled([one('state'), one('workspace')])).find((r) => r.status === 'rejected');
    if (!failed) return made as SessionVolumes;
    await this.destroy(auth, { id: sessionId, sandboxId: null, imageKey: null, stateVolumeId: made.stateVolumeId ?? null, workspaceVolumeId: made.workspaceVolumeId ?? null }).catch(() => {});
    throw (failed as PromiseRejectedResult).reason;
  }

  async ensureWorker(auth: AuthCtx, s: SessionRef, input: CreateWorkerInput): Promise<WorkerUp> {
    if (!s.stateVolumeId || !s.workspaceVolumeId) throw new ProvisionError('the session has no volumes', 409, 'no_volumes');
    const size = sessionSize(input.sandbox, this.api.sizeLimits(auth));
    const key = sessionImageKey(input.sandbox, size, input.secrets);
    let reason: WorkerUp['reason'];
    if (s.sandboxId) {
      const got = await this.api.sandboxes(auth, 'GET', `/${s.sandboxId}`);
      if (got.status !== 200 && got.status !== 404) fail('read the session sandbox', got);
      const state: string | undefined = got.status === 200 ? got.body.state : undefined;
      // Running is left alone, even on an older image: it is replaced the next
      // time it is stopped, never under a client.
      if (state === 'running') return this.answering(auth, s.sandboxId, s.imageKey ?? key, { how: 'running' });
      if (state && !DEAD_STATES.includes(state) && s.imageKey === key) {
        const started = await this.api.sandboxes(auth, 'POST', `/${s.sandboxId}/start`, undefined, { wait_for_state: 'running', wait_timeout_ms: 60_000 });
        // The caller's own limits (spend, scope, rate) stand; a new sandbox
        // would be refused the same way.
        if (CALLERS_REFUSAL.includes(started.status)) fail('start the session sandbox', started);
        let up = started.status < 400 || started.status === 409;
        if (up) up = await this.untilRunning(auth, s.sandboxId, 120_000).then(() => true, () => false);
        if (up) return this.answering(auth, s.sandboxId, key, { how: 'started' });
        reason = 'would_not_start';
        // It would not start (its host is full, or it broke): the volumes are
        // the session, so a new sandbox anywhere else will do.
        console.warn(`[agents] ${s.id}: sandbox ${s.sandboxId} did not start (${started.status} ${started.body?.code ?? started.body?.error ?? ''}); building a new one`);
      }
      // Gone, broken, or stopped on an older image: everything it had that
      // matters is on the volumes. Let it go and build a new one.
      reason ??= !state ? 'gone' : DEAD_STATES.includes(state) ? 'broken' : 'outdated';
      if (state) await this.deleteSandbox(auth, s.sandboxId);
    }
    const { id: sandboxId, endpoint } = await this.createSandbox(auth, s, input, size);
    try {
      await input.onSandbox?.({ sandboxId, imageKey: key });
      return await this.answering(auth, sandboxId, key, { how: 'built', reason: reason ?? 'first', ...(s.sandboxId ? { replaced: s.sandboxId } : {}) }, endpoint);
    } catch (e) {
      // Why, from the worker's own log, before the sandbox that holds it goes.
      const why = e instanceof ProvisionError && e.code === 'worker_not_ready' ? workerError(await this.sandboxLog(auth, { ...s, sandboxId }, 50).catch(() => null)) : null;
      await this.deleteSandbox(auth, sandboxId).catch(() => {});
      throw why ? new ProvisionError(`the worker could not start: ${why}`, 504, 'worker_not_ready') : e;
    }
  }

  private async answering(auth: AuthCtx, sandboxId: string, imageKey: string, what: Pick<WorkerUp, 'how' | 'reason' | 'replaced'>, exposed?: WorkerEndpoint): Promise<WorkerUp> {
    const endpoint = exposed ?? await this.expose(auth, sandboxId);
    await waitForHealth(endpoint);
    return { sandboxId, imageKey, endpoint, ...what };
  }

  private async createSandbox(auth: AuthCtx, s: SessionRef, input: CreateWorkerInput, size: { cpu: number; ram_mb: number; disk_gb: number }): Promise<{ id: string; endpoint?: WorkerEndpoint }> {
    const exclusive = this.api.exclusiveMounts(auth);
    const mount = (volume: string) => (exclusive ? { volume, exclusive: true } : { volume });
    // One create, however many times it is sent: a retry with the same key and
    // body gets the sandbox the first attempt made, never a second one.
    const name = `agent-${s.id.toLowerCase().replace(/_/g, '-')}-${Date.now().toString(36)}`;
    let idempotencyKey = `agent-create-${crypto.randomUUID()}`;
    const create = () => this.api.sandboxes(auth, 'POST', '/', {
      name,
      image: sessionImageSpec(input.sandbox),
      ...size,
      env: { PT_AGENT_API: input.apiUrl, PT_AGENT_SESSION_ID: s.id, PT_AGENT_TOKEN: input.token, ...(input.testModel ? { PI_WORKER_TEST_MODEL: '1' } : {}) },
      volumes: {
        [WORKER_STATE_DIR]: mount(s.stateVolumeId!),
        [input.sandbox.cwd]: mount(s.workspaceVolumeId!),
        // Shared with whoever else mounts them: never exclusive.
        ...Object.fromEntries(input.mounts.map((m) => [m.path, { volume: m.volume, read_only: m.read_only }])),
      },
      secrets: input.secrets.length ? input.secrets : undefined,
      // Exposed with the create: its answer carries the worker's URL, so the start waits on one call less.
      expose: [EXPOSE_WORKER],
      // Idle, it stops and costs only its disks; the worker heartbeats while
      // a run is in flight, and a request to its private URL wakes it.
      auto_stop_minutes: 30,
      auto_resume: true,
      metadata: { agent_session_id: s.id, role: 'agent-session' },
    }, { wait_for_state: 'running', wait_timeout_ms: 60_000 }, { 'idempotency-key': idempotencyKey });
    // The first session of an image builds it: the create answers 503
    // image_build_pending (or a retryable build-host loss) until the build is
    // done, and a retry joins the build. A sandbox that replaces another may
    // find its volumes still being let go of for a moment.
    let created = await create();
    const buildUntil = Date.now() + IMAGE_BUILD_TIMEOUT_MS;
    const heldUntil = Date.now() + 90_000;
    let lostAnswers = 0;
    for (;;) {
      if (lostAnswer(created) && lostAnswers++ < 4) {
        await Bun.sleep(3000);
      } else if (created.status === 409 && created.body?.code === 'idempotency_replay_gone' && lostAnswers++ < 4) {
        idempotencyKey = `agent-create-${crypto.randomUUID()}`;
      } else if (buildPending(created) && Date.now() < buildUntil) {
        await Bun.sleep(Math.min(Math.max(Number(created.body?.retry_after) || 10, 2), 30) * 1000);
      } else if (created.status === 409 && volumeHeld(created.body?.code) && Date.now() < heldUntil) {
        await Bun.sleep(2000);
      } else break;
      created = await create();
    }
    // 202: created, but not running within the wait. The box is real either way.
    if (![200, 201, 202].includes(created.status) || !created.body?.id) fail('create the session sandbox', created);
    const id = created.body.id as string;
    if (created.status === 202) {
      try { await this.untilRunning(auth, id, IMAGE_BUILD_TIMEOUT_MS); }
      catch (e) { await this.deleteSandbox(auth, id).catch(() => {}); throw e; }
    }
    // A replayed or unfinished create answers without its ports: exposed again then.
    const exposed = (created.body.exposed as any[] | undefined)?.find((e) => e?.port === WORKER_PORT && e.url && e.token);
    return { id, endpoint: exposed ? exposedEndpoint(exposed) : undefined };
  }

  private async untilRunning(auth: AuthCtx, id: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.api.sandboxes(auth, 'GET', `/${id}`);
      if (r.status === 200 && r.body.state === 'running') return;
      if (r.status === 200 && DEAD_STATES.includes(r.body.state)) {
        throw new ProvisionError(`sandbox ${id} went ${r.body.state}: ${r.body.error ?? r.body.error_message ?? 'no reason given'}`);
      }
      if (r.status === 404) throw new ProvisionError(`sandbox ${id} is gone`);
      if (Date.now() > deadline) throw new ProvisionError(`sandbox ${id} was not running within ${Math.round(timeoutMs / 1000)}s`, 504, 'worker_not_ready');
      await Bun.sleep(3000);
    }
  }

  private async deleteSandbox(auth: AuthCtx, id: string) {
    // DESTROY(agents-sandbox-delete)
    const r = await this.api.sandboxes(auth, 'DELETE', `/${id}`);
    if (r.status >= 400 && r.status !== 404) fail(`delete sandbox ${id}`, r);
  }

  async isRunning(auth: AuthCtx, s: SessionRef): Promise<'running' | 'stopped' | 'unknown'> {
    if (!s.sandboxId) return 'stopped';
    const r = await this.api.sandboxes(auth, 'GET', `/${s.sandboxId}`).catch(() => null);
    if (!r) return 'unknown';
    if (r.status === 404) return 'stopped';
    if (r.status !== 200) return 'unknown';
    return r.body?.state === 'running' ? 'running' : 'stopped';
  }

  async sandboxLog(auth: AuthCtx, s: SessionRef, tail: number): Promise<string[] | null> {
    if (!s.sandboxId) return null;
    const r = await this.api.sandboxes(auth, 'GET', `/${s.sandboxId}/logs`, undefined, { tail });
    return r.status === 200 && Array.isArray(r.body?.lines) ? r.body.lines.map(String) : null;
  }

  imageKey(auth: AuthCtx, input: CreateWorkerInput) {
    return sessionImageKey(input.sandbox, sessionSize(input.sandbox, this.api.sizeLimits(auth)), input.secrets);
  }

  async stopWorker(auth: AuthCtx, s: SessionRef, opts: { fresh?: boolean } = {}) {
    if (!s.sandboxId) return false;
    const r = await this.api.sandboxes(auth, 'POST', `/${s.sandboxId}/stop`, opts.fresh ? { memory: 'discard' } : undefined);
    if (r.status >= 400 && r.status !== 409 && r.status !== 404) fail(`stop sandbox ${s.sandboxId}`, r);
    return r.status < 400;
  }

  async destroy(auth: AuthCtx, s: SessionRef) {
    if (s.sandboxId) await this.deleteSandbox(auth, s.sandboxId);
    for (const [what, id] of [['state', s.stateVolumeId], ['workspace', s.workspaceVolumeId]] as const) {
      if (!id) continue;
      // A volume's mount is released once its sandbox is gone; a busy volume
      // is retried briefly rather than left behind.
      let done = false;
      for (let i = 0; i < 30 && !done; i++) {
        const r = await this.api.volumes(auth, 'DELETE', `/${id}?missing_ok=true`);
        if (r.status < 400) done = true;
        else if (r.status !== 409) fail(`delete the ${what} volume`, r);
        else await Bun.sleep(1000);
      }
      if (!done) throw new ProvisionError(`the ${what} volume is still mounted`, 409, 'volume_busy');
    }
  }
}

// ── Local ─────────────────────────────────────────────────────────────────

const WORKER_MAIN = resolve(import.meta.dir, '../../../../packages/pi-worker/src/main.ts');

/**
 * A port nothing listens on, below the range the kernel gives outgoing connections (32768 up on Linux): a
 * worker handed a used one exits with EADDRINUSE, and its session fails as worker_not_ready 30 s later.
 */
async function freeLocalPort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer().once('error', () => resolve(false));
      probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error('no free local port for an agent worker');
}

/**
 * A worker process per session on this machine, under PT_AGENTS_LOCAL_DIR,
 * with a plain directory as its computer, so an agent's commands run
 * unsandboxed on this host: it needs PT_AGENTS_LOCAL=1 in the process
 * environment, which no deployed control plane sets, on top of
 * agents.provisioner=local. Its "volumes" are two directories; a respawned
 * process is its "new sandbox".
 */
export class LocalProvisioner implements Provisioner {
  readonly kind = 'local' as const;
  private readonly procs = new Map<string, { child: ChildProcess; port: number }>();

  constructor(private readonly baseDir = process.env.PT_AGENTS_LOCAL_DIR ?? join(process.cwd(), '.agents-local')) {}

  private dir(sessionId: string) { return join(this.baseDir, sessionId); }
  /** The session's computer: the paths its tools see, rooted here. */
  computerRoot(sessionId: string) { return join(this.dir(sessionId), 'computer'); }

  /** A shared volume here: a directory every session that mounts it links to. */
  volumeDir(ref: string) { return join(this.baseDir, '.volumes', ref); }

  async checkVolume(_auth: AuthCtx, ref: string): Promise<string> {
    if (!/^[\w.-]{1,128}$/.test(ref)) throw new ProvisionError(`no volume ${ref}`, 404, 'volume_not_found');
    refuseSessionVolume(ref, ref);
    mkdirSync(this.volumeDir(ref), { recursive: true });
    return ref;
  }

  async createVolumes(_auth: AuthCtx, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes> {
    mkdirSync(join(this.dir(sessionId), 'state'), { recursive: true });
    mkdirSync(this.computerRoot(sessionId), { recursive: true });
    const v = { stateVolumeId: `local-state-${sessionId}`, workspaceVolumeId: `local-workspace-${sessionId}` };
    await onCreated(v);
    return v;
  }

  async commitVolumes(_auth: AuthCtx, s: SessionRef): Promise<VolumesAt> {
    const at = join(this.dir(s.id), 'commits', crypto.randomUUID());
    for (const d of ['state', 'computer']) cpSync(join(this.dir(s.id), d), join(at, d), { recursive: true, verbatimSymlinks: true });
    return { state: at, workspace: at };
  }
  async untilSaved(): Promise<void> {}

  async forkVolumes(auth: AuthCtx, from: SessionRef, at: VolumesAt, sessionId: string, onCreated: (v: Partial<SessionVolumes>) => Promise<void>): Promise<SessionVolumes> {
    const v = await this.createVolumes(auth, sessionId, onCreated);
    for (const d of ['state', 'computer']) cpSync(join(at.state ?? this.dir(from.id), d), join(this.dir(sessionId), d), { recursive: true, verbatimSymlinks: true });
    return v;
  }

  async ensureWorker(_auth: AuthCtx, s: SessionRef, input: CreateWorkerInput): Promise<WorkerUp> {
    const key = this.imageKey(_auth, input);
    const p = this.procs.get(s.id);
    if (p) return { sandboxId: s.sandboxId!, imageKey: s.imageKey ?? key, endpoint: { url: `http://127.0.0.1:${p.port}` }, how: 'running' };
    const sandboxId = `local-${s.id}-${Date.now().toString(36)}`;
    await input.onSandbox?.({ sandboxId, imageKey: key });
    const endpoint = await this.spawnWorker(s, input);
    return { sandboxId, imageKey: key, endpoint, how: 'built', reason: s.sandboxId ? 'gone' : 'first', ...(s.sandboxId ? { replaced: s.sandboxId } : {}) };
  }

  private async spawnWorker(s: SessionRef, input: CreateWorkerInput): Promise<WorkerEndpoint> {
    const port = await freeLocalPort();
    mkdirSync(resolve(this.computerRoot(s.id), `.${resolve('/', input.sandbox.cwd)}`), { recursive: true });
    for (const m of input.mounts) {
      const at = resolve(this.computerRoot(s.id), `.${resolve('/', m.path)}`);
      mkdirSync(dirname(at), { recursive: true });
      if (!existsSync(at)) symlinkSync(this.volumeDir(m.volume), at);
    }
    const child = spawn(process.execPath, [WORKER_MAIN], {
      env: {
        ...process.env,
        PT_AGENT_API: input.apiUrl, PT_AGENT_SESSION_ID: s.id, PT_AGENT_TOKEN: input.token,
        PI_WORKER_STATE_DIR: join(this.dir(s.id), 'state'), PI_WORKER_PORT: String(port),
        PI_WORKER_COMPUTER_DIR: this.computerRoot(s.id),
        PI_WORKER_TEST_MODEL: input.testModel ? '1' : '',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    this.procs.set(s.id, { child, port });
    child.on('exit', () => { if (this.procs.get(s.id)?.child === child) this.procs.delete(s.id); });
    const endpoint = { url: `http://127.0.0.1:${port}` };
    await waitForHealth(endpoint, 30_000);
    return endpoint;
  }

  async sandboxLog(): Promise<string[] | null> { return null; }

  async isRunning(_auth: AuthCtx, s: SessionRef): Promise<'running' | 'stopped' | 'unknown'> { return this.procs.has(s.id) ? 'running' : 'stopped'; }

  imageKey(_auth: AuthCtx, input: CreateWorkerInput) {
    return sessionImageKey(input.sandbox, sessionSize(input.sandbox, { maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100 }), input.secrets);
  }

  async stopWorker(_auth: AuthCtx, s: SessionRef) {
    const p = this.procs.get(s.id);
    if (!p) return false;
    this.procs.delete(s.id);
    p.child.kill('SIGTERM');
    await new Promise((r) => p.child.once('exit', r));
    return true;
  }

  /** Kills the worker without letting it shut down: a host loss, for tests. */
  crashWorker(sessionId: string) {
    const p = this.procs.get(sessionId);
    if (!p) return;
    this.procs.delete(sessionId);
    p.child.kill('SIGKILL');
  }

  async destroy(auth: AuthCtx, s: SessionRef) {
    await this.stopWorker(auth, s);
    rmSync(this.dir(s.id), { recursive: true, force: true });
  }
}
