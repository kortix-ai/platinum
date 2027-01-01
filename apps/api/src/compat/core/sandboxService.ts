// Vendor-neutral sandbox service.
//
// The ONLY module that turns a neutral DTO into a Platinum call. Vendor adapters
// call these functions; they never touch the native route or the DB directly.
// Control-plane ops go through in-process dispatch (internalRequest) so the full
// create/expose/billing path is reused verbatim.

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { sandboxes } from '../../db/schema';
import { internalRequest } from './dispatch';
import { toNeutralState } from './state';
import type { AuthCtx, NeutralCreateSpec, NeutralSandbox } from './types';
import { actorTypeOf, auditRaw } from '../../audit';
import { scopeAllows } from '../../scopes';
import { confinementRoots } from '../../sandboxScope';
import { displayTemplateName } from '../../defaultTemplate';

const shortId = (fullId: string) => fullId.replace(/^sbx_/, '').toLowerCase();
const candidateId = (id: string) => (id.startsWith('sbx_') ? id : 'sbx_' + id);

// Vendors receive the DNS-safe LOWERCASE short id, but Platinum stores ULID ids
// UPPERCASE and the native handlers match case-sensitively (loadSbx uses
// eq(id)). So every id coming back from a vendor must be resolved to the real
// stored id via a case-insensitive, org-scoped lookup — the same shape the edge
// proxy's lookupRoute uses. Throws 404 if the org doesn't own it.
//
// It is also where a `sandbox:<id>` key is confined on this plane, because not
// every caller dispatches afterwards: setLifecycleTimers writes the row
// directly, and e2b connect mints the envd access token off a getSandbox. The
// dispatcher's own object gate (dispatch.ts) would refuse those only AFTER the
// write, or not at all. See resolveConfined.
export async function resolveFullId(auth: AuthCtx, idOrShort: string): Promise<string> {
  const cand = candidateId(idOrShort);
  const roots = confinementRoots(auth);
  if (roots.length) return resolveConfined(auth, cand, roots);
  const scope = auth.role === 'admin'
    ? sql`lower(${sandboxes.id}) = lower(${cand}) and ${sandboxes.deletedAt} is null`
    : sql`lower(${sandboxes.id}) = lower(${cand}) and ${sandboxes.orgId} = ${auth.orgId} and ${sandboxes.deletedAt} is null`;
  const [row] = await db.select({ id: sandboxes.id }).from(sandboxes).where(scope).limit(1);
  if (!row) throw new CompatError(404, 'sandbox not found', 'not_found');
  return row.id;
}

// A `sandbox:<id>` key: the answers the native /v1 gate gives, in its order.
// That gate runs BEFORE the handler's existence check, so anything outside the
// key's subtree is 403 whether or not it exists — no oracle over the rest of
// the org's ids (another org's id included, which an unconfined key still sees
// as a plain 404 above). Inside the subtree, a missing or deleted row is the
// handler's ordinary 404: an SDK that connect()s to a child it already killed
// must still get NotFound, not a scope error it would read as a bad key.
// Deliberately not filtered on deleted_at, for the same reason (inScope is not
// either); lower(id) is indexed (sandboxes_lower_id_idx).
async function resolveConfined(auth: AuthCtx, cand: string, roots: string[]): Promise<string> {
  const [row] = await db.select({ id: sandboxes.id, parentId: sandboxes.parentId, deletedAt: sandboxes.deletedAt })
    .from(sandboxes)
    .where(sql`lower(${sandboxes.id}) = lower(${cand}) and ${sandboxes.orgId} = ${auth.orgId}`)
    .limit(1);
  const isRoot = roots.some((r) => r.toLowerCase() === cand.toLowerCase());
  const inside = isRoot || (!!row && (roots.includes(row.id) || (!!row.parentId && roots.includes(row.parentId))));
  if (!inside) {
    throw new CompatError(403, `this API key is scoped to sandbox ${roots.join(', ')} and its children`, 'sandbox_out_of_scope');
  }
  if (!row || row.deletedAt) throw new CompatError(404, 'sandbox not found', 'not_found');
  return row.id;
}

// Map a raw Platinum sandbox row (create response OR GET row) to a NeutralSandbox.
export function rowToNeutral(row: any): NeutralSandbox {
  const id: string = row.id ?? row.sandbox_id ?? '';
  return {
    id: shortId(id),
    fullId: candidateId(id),
    name: row.name ?? null,
    template: displayTemplateName(row.templateName ?? row.template ?? null),
    state: toNeutralState(row.state),
    cpu: row.cpu ?? null,
    ramMb: row.ramMb ?? row.ram_mb ?? null,
    diskGb: row.diskGb ?? row.disk_gb ?? null,
    // A real column, so it must be carried: dropping it here is what forced the
    // vendor mappers to report a constant 0 GPUs for a GPU-backed sandbox.
    gpus: row.gpus ?? null,
    metadata: (row.metadata ?? {}) as Record<string, string>,
    envVars: (row.envVars ?? row.env_vars ?? {}) as Record<string, string>,
    autoStopMinutes: row.autoStopMinutes ?? row.auto_stop_minutes ?? null,
    autoArchiveDays: row.autoArchiveDays ?? row.auto_archive_days ?? null,
    autoDeleteDays: row.autoDeleteDays ?? row.auto_delete_days ?? null,
    region: row.region ?? null,
    createdAt: row.createdAt ?? row.created_at ?? null,
    updatedAt: row.updatedAt ?? row.updated_at ?? row.createdAt ?? null,
    exposed: Array.isArray(row.exposed) ? row.exposed : [],
  };
}

export class CompatError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

function unwrap<T>(res: { status: number; body: any }): T {
  if (res.status >= 400) {
    const msg = res.body?.error ?? res.body?.message ?? `request failed (${res.status})`;
    throw new CompatError(res.status, String(msg), res.body?.code);
  }
  return res.body as T;
}

// Create → optionally block until running (vendors' create() blocks). Reuses the
// native create path (which already accepts templateID/env/wait/expose).
export async function createSandbox(auth: AuthCtx, spec: NeutralCreateSpec): Promise<NeutralSandbox> {
  const body: Record<string, unknown> = {};
  if (spec.template) body.template = spec.template;
  if (spec.image) body.image = spec.image;
  if (spec.envVars && Object.keys(spec.envVars).length) body.envVars = spec.envVars;
  if (spec.metadata && Object.keys(spec.metadata).length) body.metadata = spec.metadata;
  if (spec.cpu != null) body.cpu = spec.cpu;
  if (spec.ramMb != null) body.ram_mb = spec.ramMb;
  if (spec.diskGb != null) body.disk_gb = spec.diskGb;
  if (spec.region) body.region = spec.region;
  if (spec.autoStopMinutes != null) body.auto_stop_minutes = spec.autoStopMinutes;
  if (spec.autoArchiveDays != null) body.auto_archive_days = spec.autoArchiveDays;
  if (spec.autoDeleteDays != null) body.auto_delete_days = spec.autoDeleteDays;
  if (spec.network !== undefined) body.network = spec.network;
  if (spec.allowInternetAccess !== undefined) body.allow_internet_access = spec.allowInternetAccess;
  // Vendors' create() returns a ready-to-use sandbox, so default to waiting.
  body.wait = spec.wait ?? true;

  const created = unwrap<any>(await internalRequest(auth, 'POST', '/', body));
  // Create returns a slim shape; fetch the full row so the neutral sandbox has
  // template/cpu/ram/timestamps the vendor response needs.
  try {
    return await getSandbox(auth, created.id ?? created.sandbox_id);
  } catch {
    return rowToNeutral(created);
  }
}

/** Replace a running sandbox's egress policy (e2b's updateNetwork). */
export async function updateNetwork(auth: AuthCtx, id: string, network: unknown): Promise<unknown> {
  const full = await resolveFullId(auth, id);
  return unwrap<any>(await internalRequest(auth, 'POST', `/${full}/network`, (network ?? {}) as any));
}

/** The egress policy currently in force. */
export async function getNetwork(auth: AuthCtx, id: string): Promise<unknown> {
  const full = await resolveFullId(auth, id);
  return unwrap<any>(await internalRequest(auth, 'GET', `/${full}/network`));
}

export async function getSandbox(auth: AuthCtx, id: string): Promise<NeutralSandbox> {
  const full = await resolveFullId(auth, id);
  const row = unwrap<any>(await internalRequest(auth, 'GET', '/' + full));
  return rowToNeutral(row);
}

export async function listSandboxes(auth: AuthCtx, opts?: { state?: string }): Promise<NeutralSandbox[]> {
  const rows: NeutralSandbox[] = [];
  const batchSize = 200;
  for (let offset = 0; ; offset += batchSize) {
    const body = unwrap<any>(await internalRequest(auth, 'GET', '/', undefined, {
      state: opts?.state,
      limit: batchSize,
      offset,
      paginated: 'true',
    }));
    const batch: any[] = body.rows ?? [];
    rows.push(...batch.map(rowToNeutral));
    if (!body.has_more) break;
    if (rows.length >= 10_000) {
      throw new CompatError(413, 'result set is too large to adapt safely; add a filter', 'result_too_large');
    }
  }
  return rows;
}

// Single-page variant of listSandboxes: one paginated native GET so the DB does
// the offset/limit/state narrowing (no fetch-all-then-slice). Returns the mapped
// rows plus the DB's total count and has-more flag. Additive — listSandboxes is
// unchanged and still used by the fetch-all-then-filter paths.
export async function listSandboxesPage(
  auth: AuthCtx,
  opts: { state?: string; limit: number; offset: number },
): Promise<{ rows: NeutralSandbox[]; total: number; hasMore: boolean }> {
  const body = unwrap<any>(await internalRequest(auth, 'GET', '/', undefined, {
    state: opts.state,
    limit: opts.limit,
    offset: opts.offset,
    paginated: 'true',
  }));
  const rows: NeutralSandbox[] = (body.rows ?? []).map(rowToNeutral);
  return { rows, total: body.total ?? rows.length, hasMore: !!body.has_more };
}

export async function deleteSandbox(auth: AuthCtx, id: string): Promise<void> {
  const full = await resolveFullId(auth, id);
  // DESTROY(compat-delete-sandbox): the caller's own delete, forwarded to the sandbox route.
  unwrap<any>(await internalRequest(auth, 'DELETE', '/' + full));
}

export async function renameSandbox(auth: AuthCtx, id: string, name: string | null): Promise<NeutralSandbox> {
  const full = await resolveFullId(auth, id);
  const row = unwrap<any>(await internalRequest(auth, 'PATCH', '/' + full, { name }));
  return rowToNeutral(row);
}

// Lifecycle passthroughs — each maps to a native sub-route.
async function lifecycle(
  auth: AuthCtx, id: string, action: string, body?: unknown, query?: Record<string, string | number | undefined>,
): Promise<NeutralSandbox> {
  const full = await resolveFullId(auth, id);
  const res = unwrap<any>(await internalRequest(auth, 'POST', `/${full}/${action}`, body ?? {}, query));
  // A start/resume answer says what it restored; carry it to the vendor answer.
  const lastRestore = typeof res?.restore === 'string' && typeof res?.ram_restored === 'boolean'
    ? { restore: res.restore as string, ramRestored: res.ram_restored as boolean } : undefined;
  // Some lifecycle endpoints return {id,state}; re-fetch for a full neutral row.
  let row: NeutralSandbox;
  try { row = await getSandbox(auth, full); } catch { row = rowToNeutral({ id: full, ...res }); }
  return lastRestore ? { ...row, lastRestore } : row;
}

export const startSandbox = (auth: AuthCtx, id: string) => lifecycle(auth, id, 'start');
export const stopSandbox = (auth: AuthCtx, id: string) => lifecycle(auth, id, 'stop');
export const pauseSandbox = (auth: AuthCtx, id: string) => lifecycle(auth, id, 'pause');
/** `waitForRunning` holds the answer until the host confirms (native
 *  ?wait_for_state=running, capped at 60 s there): a vendor whose resume or
 *  connect hands back a usable sandbox must not answer while it is `starting`. */
export const resumeSandbox = (auth: AuthCtx, id: string, opts?: { waitForRunning?: boolean }) =>
  lifecycle(auth, id, 'resume', undefined,
    opts?.waitForRunning ? { wait_for_state: 'running', wait_timeout_ms: 60_000 } : undefined);

/** Freeze a STOPPED sandbox to cold storage (native POST /:id/archive).
 *
 *  Native answers 409 unless the sandbox is already stopped. That precondition
 *  is surfaced verbatim rather than papered over with an implicit stop: a
 *  caller who thinks a running workload was archived is worse off than one who
 *  gets told to stop it first. */
export const archiveSandbox = (auth: AuthCtx, id: string) => lifecycle(auth, id, 'archive');

/** Snapshot a RUNNING sandbox and boot a clone from that snapshot (native
 *  POST /:id/fork).
 *
 *  Native requires state=running, is credit-gated and spawn-throttled, and
 *  answers 201 with a receipt — `{id, forked_from, snapshot_id, state, …}`,
 *  not a sandbox row. Vendors expect the new sandbox back, so the row is
 *  fetched here. Every native precondition failure propagates unchanged. */
export async function forkSandbox(auth: AuthCtx, id: string): Promise<NeutralSandbox> {
  const full = await resolveFullId(auth, id);
  const res = unwrap<any>(await internalRequest(auth, 'POST', `/${full}/fork`, {}));
  const newId: string = res?.id ?? res?.sandbox_id ?? '';
  // A 2xx with no id means the fork ran but we cannot name what it produced —
  // report it instead of handing back a sandbox object built around ''.
  if (!newId) throw new CompatError(502, 'fork did not return a sandbox id', 'upstream_error');
  // The clone row is inserted by the same request that answered, so this is a
  // read-after-own-write, not a race. Only a 404 falls back to the receipt:
  // swallowing a 402/403/500 here would render cpu/ram/disk as 0 — plausible
  // and wrong — instead of telling the caller what went wrong.
  //
  // A `sandbox:<id>` key needs no fallback of its own any more: native fork
  // makes its copy a child of the key's scope root (confinedCopyParent), so the
  // read below is in scope. It used to leave the copy unparented — a 201
  // receipt, then 403 sandbox_out_of_scope on the GET — and this caught that
  // 403 so the caller at least learnt the id of a sandbox it could not touch.
  try {
    return await getSandbox(auth, newId);
  } catch (e) {
    if (e instanceof CompatError && e.status === 404) return rowToNeutral({ ...res, id: newId });
    throw e;
  }
}

/** Allocated resources + live utilisation (native GET /:id/metrics).
 *
 *  `cpu_pct`, `mem_used_mb` and `disk_used_mb` are NULL until the first
 *  heartbeat sample lands (~30 s after start) and whenever the sample goes
 *  stale. Callers must render "no sample yet", never coerce the null to 0. */
export async function getMetrics(auth: AuthCtx, id: string): Promise<Record<string, unknown>> {
  const full = await resolveFullId(auth, id);
  return unwrap<Record<string, unknown>>(await internalRequest(auth, 'GET', `/${full}/metrics`));
}

export async function resizeSandbox(auth: AuthCtx, id: string, spec: { cpu?: number; ramMb?: number; diskGb?: number }): Promise<NeutralSandbox> {
  return lifecycle(auth, id, 'resize', { cpu: spec.cpu, ram_mb: spec.ramMb, disk_gb: spec.diskGb });
}

// Set the idle-stop / archive / delete timers. The native PATCH /:id changes
// only auto_stop_minutes of these (no archive or delete timer after create),
// so this writes the columns directly, org-scoped and only for a live (not
// deleted) sandbox. Additive, idempotent; no other side effects on these fields.
// Both write the audit action sandbox.lifecycle_timers.update.
export async function setLifecycleTimers(
  auth: AuthCtx, id: string,
  timers: { autoStopMinutes?: number; autoArchiveDays?: number; autoDeleteDays?: number },
): Promise<NeutralSandbox> {
  if (auth.role !== 'admin' && Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'sandboxes', 'write')) {
    throw new CompatError(403, 'this API key is not authorized for sandboxes:write', 'insufficient_scope');
  }
  const full = await resolveFullId(auth, id);
  const patch: Partial<typeof sandboxes.$inferInsert> = {};
  if (timers.autoStopMinutes != null) patch.autoStopMinutes = timers.autoStopMinutes;
  if (timers.autoArchiveDays != null) patch.autoArchiveDays = timers.autoArchiveDays;
  if (timers.autoDeleteDays != null) patch.autoDeleteDays = timers.autoDeleteDays;
  if (Object.keys(patch).length) {
    await db.update(sandboxes).set(patch).where(and(eq(sandboxes.id, full), isNull(sandboxes.deletedAt)));
    await auditRaw({
      orgId: auth.orgId,
      apiKeyId: auth.apiKeyId,
      actorUserId: auth.userId,
      actorType: actorTypeOf(auth),
      action: 'sandbox.lifecycle_timers.update',
      resourceType: 'sandbox',
      resourceId: full,
      metadata: patch,
      status: 'ok',
      source: 'sdk',
    });
  }
  return getSandbox(auth, full);
}

// Expose a port through the edge. Native route is POST /:id/expose with the port
// in the body. Returns { port, url, token?, public }.
export async function exposePort(
  auth: AuthCtx, id: string, port: number, opts?: { public?: boolean; ttlSeconds?: number },
): Promise<{ port: number; url: string; token?: string; public: boolean }> {
  const full = await resolveFullId(auth, id);
  const body: Record<string, unknown> = { port, public: opts?.public ?? false };
  if (opts?.ttlSeconds != null) body.ttl_seconds = opts.ttlSeconds;
  return unwrap<any>(await internalRequest(auth, 'POST', `/${full}/expose`, body));
}

