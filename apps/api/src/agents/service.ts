// Platinum Agents: agents, their versions, and sessions. The HTTP layer is
// api/agents.ts; this file owns the rows and talks to the provisioner and to
// each session's worker.

import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { cfgBool, cfgString, K } from '../config';
import { dbGlobal } from '../db/global';
import { publicApiUrl } from '../publicUrl';
import { decrypt, encrypt } from '../secrets';
import { orgScope } from '../api/_helpers';
import { canManageSecrets } from '../api/secrets';
import { scopeAllows } from '../scopes';
import { deleteHistory } from './history';
import { applyUpdate, configHash, definitionZ, sessionPathRefusal, toWorkerAgent, type AgentDefinition, type updateZ } from './config';
import { LocalProvisioner, PlatinumProvisioner, ProvisionError, type CreateWorkerInput, type Provisioner, type SandboxSpec, type SessionRef, type WorkerEndpoint } from './provisioner';
import { agents, agentSessions, agentVersions } from './schema';
import type { z } from 'zod';

export class AgentsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

/** Live sessions one org may hold (not deleted). */
export const MAX_LIVE_SESSIONS_PER_ORG = 200;
/** A session still provisioning after this long (past an image build's 15 minutes) was abandoned by a control plane that died. */
const PROVISION_STALE_MS = 25 * 60_000;

// ── provisioner ────────────────────────────────────────────────────────────

let override: Provisioner | null = null;
let local: LocalProvisioner | null = null;
const platinum = new PlatinumProvisioner();

/** Tests swap the provisioner; nothing else does. */
export function setProvisionerForTests(p: Provisioner | null) { override = p; }

export function provisioner(): Provisioner {
  if (override) return override;
  if (cfgString(K.AGENTS_PROVISIONER) === 'local') {
    if (process.env.PT_AGENTS_LOCAL !== '1' || process.env.PT_PRODUCTION === '1') {
      throw new AgentsError(503, 'provisioner_unavailable', 'agents.provisioner=local needs PT_AGENTS_LOCAL=1 on the control plane process and is refused in production');
    }
    return (local ??= new LocalProvisioner());
  }
  return platinum;
}

export function workerApiUrl(): string {
  return (cfgString(K.AGENTS_WORKER_API_URL) || publicApiUrl()).replace(/\/$/, '');
}

// ── the lifecycle log ─────────────────────────────────────────────────────

/** Entries a session keeps in its lifecycle log (GET /v1/sessions/:id/logs). */
const LIFECYCLE_KEEP = 100;

/**
 * Records what the control plane did to a session, and why: one JSON line on
 * the control plane's log, and an entry on the session's own log, newest last.
 * Never fails the operation it describes.
 */
export async function note(sessionId: string, op: string, detail: Record<string, unknown> = {}) {
  const entry = { at: new Date().toISOString(), op, ...detail };
  console.log(`[agents] ${JSON.stringify({ session: sessionId, ...entry })}`);
  await dbGlobal.execute(sql`UPDATE agent_sessions SET lifecycle = (
      SELECT coalesce(jsonb_agg(e ORDER BY o), '[]'::jsonb) FROM (
        SELECT e, o FROM jsonb_array_elements(lifecycle || ${JSON.stringify([entry])}::jsonb) WITH ORDINALITY AS t(e, o)
        ORDER BY o DESC LIMIT ${LIFECYCLE_KEEP}) last)
    WHERE id = ${sessionId}`).catch((e) => console.error(`[agents] ${sessionId}: lifecycle note failed:`, e?.message ?? e));
}

const since = (t0: number) => Date.now() - t0;
const errText = (e: unknown) => String((e as any)?.message ?? e).slice(0, 1000);

// ── agents ────────────────────────────────────────────────────────────────

type AgentRow = typeof agents.$inferSelect;
type VersionRow = typeof agentVersions.$inferSelect;
export type SessionRow = typeof agentSessions.$inferSelect;

export function agentView(a: AgentRow, v: VersionRow) {
  const { name: _n, description: _d, metadata: _m, ...config } = v.config;
  return {
    type: 'agent', id: a.id, version: v.version, name: a.name, description: a.description, metadata: a.metadata,
    ...config,
    created_at: a.createdAt.toISOString(), updated_at: a.updatedAt.toISOString(),
    archived_at: a.archivedAt?.toISOString() ?? null,
  };
}

export function versionView(v: VersionRow) {
  return { type: 'agent_version', agent_id: v.agentId, version: v.version, config: v.config, created_at: v.createdAt.toISOString() };
}

/** The provider id of the worker's scripted model (pi-worker/src/testmodel.ts). */
export const TEST_MODEL_PROVIDER = 'platinum-test';

function refuseTestModel(def: AgentDefinition) {
  if (def.model.provider === TEST_MODEL_PROVIDER && !cfgBool(K.AGENTS_TEST_MODEL)) {
    throw new AgentsError(400, 'invalid_request', `model.provider ${TEST_MODEL_PROVIDER} is the scripted test model, switched off here (agents.test_model_enabled)`);
  }
}

export async function createAgent(auth: AuthCtx, input: unknown) {
  const def = definitionZ.parse(input);
  refuseTestModel(def);
  const id = `agt_${ulid()}`;
  return dbGlobal.transaction(async (tx) => {
    const [a] = await tx.insert(agents).values({
      id, orgId: auth.orgId, name: def.name, description: def.description ?? null, metadata: def.metadata,
      latestVersion: 1, createdBy: auth.userId ?? null,
    }).returning();
    const [v] = await tx.insert(agentVersions).values({
      agentId: id, version: 1, orgId: auth.orgId, config: def, configHash: configHash(def), createdBy: auth.userId ?? null,
    }).returning();
    return { agent: a, version: v };
  });
}

export async function getAgent(auth: AuthCtx, id: string, version?: number) {
  const [a] = await dbGlobal.select().from(agents).where(and(eq(agents.id, id), orgScope(auth, agents))).limit(1);
  if (!a) throw new AgentsError(404, 'agent_not_found', 'agent not found');
  const [v] = await dbGlobal.select().from(agentVersions)
    .where(and(eq(agentVersions.agentId, id), eq(agentVersions.version, version ?? a.latestVersion))).limit(1);
  if (!v) throw new AgentsError(404, 'version_not_found', `agent ${id} has no version ${version}`);
  return { agent: a, version: v };
}

export async function listAgents(auth: AuthCtx, opts: { limit: number; after?: string; includeArchived: boolean }) {
  const rows = await dbGlobal.select({ a: agents, v: agentVersions }).from(agents)
    .innerJoin(agentVersions, and(eq(agentVersions.agentId, agents.id), eq(agentVersions.version, agents.latestVersion)))
    .where(and(orgScope(auth, agents), opts.includeArchived ? undefined : isNull(agents.archivedAt), opts.after ? lt(agents.id, opts.after) : undefined))
    .orderBy(desc(agents.id)).limit(opts.limit + 1);
  return { data: rows.slice(0, opts.limit).map((r) => agentView(r.a, r.v)), has_more: rows.length > opts.limit };
}

export async function updateAgent(auth: AuthCtx, id: string, patch: z.output<typeof updateZ>) {
  return dbGlobal.transaction(async (tx) => {
    // FOR UPDATE: two updates of one agent cannot both mint version N+1.
    const [a] = await tx.select().from(agents).where(and(eq(agents.id, id), orgScope(auth, agents))).for('update').limit(1);
    if (!a) throw new AgentsError(404, 'agent_not_found', 'agent not found');
    if (a.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot be changed');
    if (patch.version !== undefined && patch.version !== a.latestVersion) {
      throw new AgentsError(409, 'version_conflict', `the agent is at version ${a.latestVersion}, not ${patch.version}`, { current_version: a.latestVersion });
    }
    const [cur] = await tx.select().from(agentVersions).where(and(eq(agentVersions.agentId, id), eq(agentVersions.version, a.latestVersion))).limit(1);
    const current: AgentDefinition = { ...cur.config, name: a.name, description: a.description, metadata: a.metadata };
    const next = applyUpdate(current, patch);
    refuseTestModel(next);
    const hash = configHash(next);
    let version = cur;
    if (hash !== cur.configHash) {
      [version] = await tx.insert(agentVersions).values({
        agentId: id, version: a.latestVersion + 1, orgId: a.orgId, config: next, configHash: hash, createdBy: auth.userId ?? null,
      }).returning();
    }
    const [updated] = await tx.update(agents).set({
      name: next.name, description: next.description ?? null, metadata: next.metadata,
      latestVersion: version.version, updatedAt: new Date(),
    }).where(eq(agents.id, id)).returning();
    return { agent: updated, version, created: version !== cur };
  });
}

export async function archiveAgent(auth: AuthCtx, id: string) {
  const [a] = await dbGlobal.update(agents).set({ archivedAt: sql`coalesce(${agents.archivedAt}, now())`, updatedAt: new Date() })
    .where(and(eq(agents.id, id), orgScope(auth, agents))).returning();
  if (!a) throw new AgentsError(404, 'agent_not_found', 'agent not found');
  return getAgent(auth, id);
}

export async function listVersions(auth: AuthCtx, id: string) {
  await getAgent(auth, id);
  const rows = await dbGlobal.select().from(agentVersions).where(eq(agentVersions.agentId, id)).orderBy(desc(agentVersions.version));
  return rows.map(versionView);
}

// ── sessions ──────────────────────────────────────────────────────────────

export function sessionRef(s: SessionRow): SessionRef {
  return { id: s.id, sandboxId: s.sandboxId, imageKey: s.imageKey, stateVolumeId: s.stateVolumeId, workspaceVolumeId: s.workspaceVolumeId };
}

export function sessionView(s: SessionRow, live?: { status: string; pending_event_ids: string[]; last_seq: number } | null) {
  return {
    type: 'session', id: s.id,
    agent: { id: s.agentId, version: s.agentVersion },
    version_policy: s.versionPolicy,
    title: s.title, metadata: s.metadata,
    // The sandbox's lifecycle, then what the agent is doing (when it is up).
    worker_status: s.status,
    status: live?.status ?? (s.status === 'ready' || s.status === 'stopped' ? 'idle' : s.status === 'deleted' ? 'terminated' : s.status),
    pending_event_ids: live?.pending_event_ids ?? [],
    last_event_seq: live?.last_seq ?? s.journalSeq,
    error: s.error,
    resources: { sandbox_id: s.sandboxId, state_volume_id: s.stateVolumeId, workspace_volume_id: s.workspaceVolumeId, image_key: s.imageKey },
    mounts: s.mounts ?? [],
    created_at: s.createdAt.toISOString(), updated_at: s.updatedAt.toISOString(),
  };
}

const newToken = () => `ptw_${randomBytes(32).toString('base64url')}`;
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);

/** Where a session may mount a volume: not over the system, the worker, its state or its own workspace. */
export function checkMountPaths(mounts: { path: string }[], cwd: string) {
  const seen: string[] = [];
  for (const m of mounts) {
    const p = m.path;
    const bad = sessionPathRefusal(p);
    if (bad) throw new AgentsError(400, 'invalid_request', `mount path ${m.path} must be ${bad}`);
    if (under(p, cwd) || under(cwd, p)) throw new AgentsError(400, 'invalid_request', `mount path ${m.path} overlaps the working directory ${cwd} (the session's own files)`);
    const clash = seen.find((q) => under(p, q) || under(q, p));
    if (clash) throw new AgentsError(400, 'invalid_request', `mount paths ${clash} and ${m.path} overlap`);
    seen.push(p);
  }
}

export async function createSession(auth: AuthCtx, input: { agent: string | { id: string; version?: number }; title?: string | null; metadata?: Record<string, string>; mounts?: { volume: string; path: string; read_only?: boolean }[]; version_policy?: 'pinned' | 'latest' }) {
  const ref = typeof input.agent === 'string' ? { id: input.agent } : input.agent;
  const { agent, version } = await getAgent(auth, ref.id, ref.version);
  if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot start a session');
  // The session's sandbox is bound to the model secret, which the platform allows
  // only an org owner or admin (or an approved service key) to do: say so now,
  // not as a failed provision.
  if (version.config.model_secret && !canManageSecrets(auth)) {
    throw new AgentsError(403, 'owner_admin_only', `this agent's model_secret is bound to the session's sandbox, which needs an org owner or admin (or an approved service key)`);
  }
  const [{ n }] = await dbGlobal.select({ n: sql<number>`count(*)::int` }).from(agentSessions)
    .where(and(eq(agentSessions.orgId, auth.orgId), isNull(agentSessions.deletedAt)));
  if (n >= MAX_LIVE_SESSIONS_PER_ORG) {
    throw new AgentsError(409, 'session_limit', `this organization has ${n} sessions, the most it may hold (${MAX_LIVE_SESSIONS_PER_ORG}). Delete one to start another.`);
  }
  // The volumes it mounts: each one the caller's organization's, checked now
  // rather than as a failed start.
  const wanted = input.mounts ?? [];
  checkMountPaths(wanted, sandboxSpec(version.config).cwd);
  const mounts: { volume: string; path: string; read_only: boolean }[] = [];
  for (const m of wanted) {
    const readOnly = m.read_only ?? false;
    // The session's platform calls carry a volumes grant of their own; a
    // mount must not be a way around the caller's: it needs the caller's own
    // volumes:read (volumes:write to mount writable).
    if (Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'volumes', readOnly ? 'read' : 'write')) {
      throw new AgentsError(403, 'insufficient_scope', `mounting ${m.volume}${readOnly ? ' read-only' : ''} needs volumes:${readOnly ? 'read' : 'write'} on this key`);
    }
    const isSessionVolume = async (volumeId: string) => {
      const [hit] = await dbGlobal.select({ id: agentSessions.id }).from(agentSessions)
        .where(or(eq(agentSessions.stateVolumeId, volumeId), eq(agentSessions.workspaceVolumeId, volumeId))).limit(1);
      return !!hit;
    };
    try { mounts.push({ volume: await provisioner().checkVolume(auth, m.volume, !readOnly, { isSessionVolume }), path: m.path.replace(/\/+$/, ''), read_only: readOnly }); }
    catch (e) { if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, e.message); throw e; }
  }
  const token = newToken();
  const [row] = await dbGlobal.insert(agentSessions).values({
    id: `ses_${ulid()}`, orgId: auth.orgId, agentId: agent.id, agentVersion: version.version,
    title: input.title ?? null, metadata: input.metadata ?? {}, status: 'provisioning', mounts,
    versionPolicy: input.version_policy ?? 'pinned',
    workerTokenHash: hashToken(token), workerTokenEnc: encrypt(token), createdBy: auth.userId ?? null,
  }).returning();
  return { row, token };
}

/** The session's sandbox, as its version describes it (defaults filled for a version stored before them). */
export function sandboxSpec(config: AgentDefinition): SandboxSpec {
  const sb = definitionZ.shape.sandbox.parse(config.sandbox ?? {});
  return { image: sb.image, setup: sb.setup, cwd: sb.cwd, cpu: sb.cpu, ram_mb: sb.ram_mb, disk_gb: sb.disk_gb };
}

/** What the provisioner needs to start a session's worker, from its pinned version. */
async function workerInput(s: SessionRow, token: string): Promise<CreateWorkerInput> {
  const [v] = await dbGlobal.select({ config: agentVersions.config }).from(agentVersions)
    .where(and(eq(agentVersions.agentId, s.agentId), eq(agentVersions.version, s.agentVersion))).limit(1);
  const secret = v?.config.model_secret;
  return {
    session: sessionRef(s), token, apiUrl: workerApiUrl(), secrets: secret ? [secret] : [], sandbox: sandboxSpec(v.config), mounts: s.mounts ?? [],
    testModel: v?.config.model.provider === TEST_MODEL_PROVIDER && cfgBool(K.AGENTS_TEST_MODEL),
  };
}

/** Provisions a session: its two volumes, then its sandbox. Runs after the create has answered; records the outcome on the row. */
export async function provisionSession(auth: AuthCtx, row: SessionRow, token: string) {
  const t0 = Date.now();
  await note(row.id, 'created', { agent_version: row.agentVersion, version_policy: row.versionPolicy, mounts: row.mounts });
  try {
    const p = provisioner();
    const volumes = await p.createVolumes(auth, row.id, async (v) => {
      await dbGlobal.update(agentSessions).set({ ...v, updatedAt: new Date() }).where(eq(agentSessions.id, row.id));
    });
    await note(row.id, 'volumes_created', { state_volume_id: volumes.stateVolumeId, workspace_volume_id: volumes.workspaceVolumeId, ms: since(t0) });
    const withVolumes = { ...row, ...volumes };
    const input = await workerInput(withVolumes, token);
    input.onSandbox = async (r) => {
      await dbGlobal.update(agentSessions).set({ sandboxId: r.sandboxId, imageKey: r.imageKey, updatedAt: new Date() }).where(eq(agentSessions.id, row.id));
    };
    const t1 = Date.now();
    const up = await p.ensureWorker(auth, sessionRef(withVolumes), input);
    await note(row.id, 'ready', { sandbox_id: up.sandboxId, image_key: up.imageKey, how: up.how, ms: since(t1), total_ms: since(t0) });
    const [done] = await dbGlobal.update(agentSessions).set({
      status: 'ready', sandboxId: up.sandboxId, imageKey: up.imageKey, ...volumes, ...endpointColumns(up.endpoint), updatedAt: new Date(),
    }).where(and(eq(agentSessions.id, row.id), eq(agentSessions.status, 'provisioning'))).returning();
    // Deleted while it was being made: take the new parts down again.
    if (!done) await p.destroy(auth, { ...sessionRef(withVolumes), sandboxId: up.sandboxId }).catch(() => {});
    return done ?? null;
  } catch (e: any) {
    await note(row.id, 'provision_failed', { error: errText(e), code: e?.code, ms: since(t0) });
    await dbGlobal.update(agentSessions).set({ status: 'failed', error: String(e?.message ?? e).slice(0, 2000), updatedAt: new Date() })
      .where(and(eq(agentSessions.id, row.id), eq(agentSessions.status, 'provisioning')));
    return null;
  }
}

function endpointColumns(e: WorkerEndpoint) {
  return { workerUrl: e.url, workerPreviewTokenEnc: e.previewToken ? encrypt(e.previewToken) : null };
}

export async function getSession(auth: AuthCtx, id: string): Promise<SessionRow> {
  const [s] = await dbGlobal.select().from(agentSessions)
    .where(and(eq(agentSessions.id, id), orgScope(auth, agentSessions), isNull(agentSessions.deletedAt))).limit(1);
  if (!s) throw new AgentsError(404, 'session_not_found', 'session not found');
  if (s.status === 'provisioning' && Date.now() - s.updatedAt.getTime() > PROVISION_STALE_MS) {
    const [failed] = await dbGlobal.update(agentSessions).set({ status: 'failed', error: 'provisioning was abandoned', updatedAt: new Date() })
      .where(and(eq(agentSessions.id, id), eq(agentSessions.status, 'provisioning'))).returning();
    return failed ?? s;
  }
  return s;
}

export async function listSessions(auth: AuthCtx, opts: { limit: number; after?: string; agentId?: string }) {
  const rows = await dbGlobal.select().from(agentSessions)
    .where(and(orgScope(auth, agentSessions), isNull(agentSessions.deletedAt),
      opts.agentId ? eq(agentSessions.agentId, opts.agentId) : undefined, opts.after ? lt(agentSessions.id, opts.after) : undefined))
    .orderBy(desc(agentSessions.id)).limit(opts.limit + 1);
  return { data: rows.slice(0, opts.limit).map((r) => sessionView(r)), has_more: rows.length > opts.limit };
}

/** Waits out provisioning (bounded), so a client may send its first message right after the create. */
async function readySession(auth: AuthCtx, id: string, waitMs = 120_000): Promise<SessionRow> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const s = await getSession(auth, id);
    if (s.status === 'ready' || s.status === 'stopped') return s;
    if (s.status === 'failed') throw new AgentsError(409, 'session_failed', `the session failed to start: ${s.error ?? 'unknown error'}`);
    if (s.status === 'deleting') throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
    if (Date.now() > deadline) throw new AgentsError(409, 'session_provisioning', 'the session is still starting; retry shortly', { retry_after: 5 });
    await Bun.sleep(500);
  }
}

function tokenOf(s: SessionRow) { return decrypt(s.workerTokenEnc); }

/**
 * The session's worker, up: started, or built again on the session's volumes
 * when its sandbox is gone, broken or (while stopped) out of date. Two wakes
 * that both build a sandbox (on one control plane or two) keep the one whose
 * conditional write lands first; the other is deleted.
 */
/** How long a wake may hold its lease: past an image build and a sandbox start. */
const WAKE_LEASE_MS = 20 * 60_000;

async function wake(auth: AuthCtx, s: SessionRow): Promise<WorkerEndpoint> {
  // One wake at a time: two would each build a sandbox on the same volumes.
  const waitUntil = Date.now() + 120_000;
  for (;;) {
    const [took] = await dbGlobal.update(agentSessions).set({ wakeLeaseUntil: new Date(Date.now() + WAKE_LEASE_MS) })
      .where(and(eq(agentSessions.id, s.id), isNull(agentSessions.deletedAt),
        sql`(${agentSessions.wakeLeaseUntil} IS NULL OR ${agentSessions.wakeLeaseUntil} < now())`))
      .returning();
    if (took) break;
    // Another wake has it: use what it brings up, for as long as a first message waits.
    if (Date.now() > waitUntil) throw new AgentsError(409, 'session_busy', 'the session is being started by another request; retry shortly', { retry_after: 5 });
    await Bun.sleep(1000);
    const cur = await getSession(auth, s.id);
    if (cur.status === 'ready' && cur.workerUrl && !cur.wakeLeaseUntil) {
      return { url: cur.workerUrl, previewToken: cur.workerPreviewTokenEnc ? decrypt(cur.workerPreviewTokenEnc) : undefined };
    }
    s = cur;
  }
  try {
    const [fresh] = await dbGlobal.select().from(agentSessions).where(eq(agentSessions.id, s.id)).limit(1);
    return await wakeHeld(auth, fresh ?? s);
  } finally {
    await dbGlobal.update(agentSessions).set({ wakeLeaseUntil: null }).where(eq(agentSessions.id, s.id)).catch(() => {});
  }
}

async function wakeHeld(auth: AuthCtx, s: SessionRow): Promise<WorkerEndpoint> {
  const p = provisioner();
  const input = await workerInput(s, tokenOf(s));
  const t0 = Date.now();
  let up: Awaited<ReturnType<Provisioner['ensureWorker']>>;
  try { up = await p.ensureWorker(auth, sessionRef(s), input); }
  catch (e: any) { await note(s.id, 'wake_failed', { sandbox_id: s.sandboxId, error: errText(e), code: e?.code, ms: since(t0) }); throw e; }
  if (up.how !== 'running') {
    await note(s.id, up.how === 'built' ? 'sandbox_built' : 'woke', {
      sandbox_id: up.sandboxId, image_key: up.imageKey, ...(up.reason ? { reason: up.reason } : {}), ...(up.replaced ? { replaced: up.replaced } : {}), ms: since(t0),
    });
  }
  const [won] = await dbGlobal.update(agentSessions).set({
    status: 'ready', sandboxId: up.sandboxId, imageKey: up.imageKey, ...endpointColumns(up.endpoint), updatedAt: new Date(),
  }).where(and(eq(agentSessions.id, s.id), s.sandboxId ? eq(agentSessions.sandboxId, s.sandboxId) : isNull(agentSessions.sandboxId),
    isNull(agentSessions.deletedAt), ne(agentSessions.status, 'deleting'))).returning();
  if (won) return up.endpoint;
  // The session was deleted meanwhile (or changed under the lease's guard).
  if (up.sandboxId !== s.sandboxId) await p.destroy(auth, { ...sessionRef(s), sandboxId: up.sandboxId, stateVolumeId: null, workspaceVolumeId: null }).catch(() => {});
  const cur = await getSession(auth, s.id);
  if (!cur.workerUrl) throw new AgentsError(409, 'session_busy', 'the session is being changed; retry shortly', { retry_after: 2 });
  return { url: cur.workerUrl, previewToken: cur.workerPreviewTokenEnc ? decrypt(cur.workerPreviewTokenEnc) : undefined };
}

/**
 * A request to the session's worker. A worker that is stopped, moved or gone
 * is started (the state volume brings its conversation back) and the request
 * is sent once more. Only an answer that did not come from the worker (no
 * connection, or the edge's own 404/502/503/504) is retried; a POST carries an
 * idempotency key, so even a send that reached the worker before the
 * connection broke is applied once.
 */
export async function workerFetch(auth: AuthCtx, id: string, path: string, init: RequestInit & { stream?: boolean } = {}): Promise<Response> {
  const s = await readySession(auth, id);
  const key = init.method === 'POST' ? crypto.randomUUID() : null;
  const send = (e: WorkerEndpoint) => fetch(`${e.url}${path}`, {
    ...init,
    // A stream stays open for as long as the client holds it; anything else answers within a minute.
    signal: init.stream ? init.signal : AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(60_000)]),
    headers: {
      ...(init.headers as Record<string, string> ?? {}),
      // Preview proxies can buffer compressed SSE frames past the idle timeout.
      ...(init.stream ? { 'accept-encoding': 'identity' } : {}),
      authorization: `Bearer ${tokenOf(s)}`,
      ...(e.previewToken ? { 'x-pt-token': e.previewToken } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
  });
  if (s.status === 'ready' && s.workerUrl) {
    const known = { url: s.workerUrl, previewToken: s.workerPreviewTokenEnc ? decrypt(s.workerPreviewTokenEnc) : undefined };
    try {
      const res = await send(known);
      if (!notFromWorker(res)) return res;
      await res.body?.cancel();
    } catch (e: any) {
      if (init.signal?.aborted) throw e;
      /* not reachable: wake it below */
    }
  }
  try {
    return await send(await wake(auth, s));
  } catch (e) {
    if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, e.message);
    throw e;
  }
}

/** The worker answers JSON or an event stream; the edge in front of a sandbox it cannot reach answers neither. */
function notFromWorker(res: Response): boolean {
  const type = res.headers.get('content-type') ?? '';
  const workers = type.includes('json') || type.includes('text/event-stream');
  return !workers && [404, 502, 503, 504].includes(res.status);
}

/**
 * Whether the session's sandbox is up right now. Its row says `ready` until
 * someone stops it, but the platform also stops an idle sandbox by itself
 * (auto_stop_minutes), and a request to its preview URL would resume it. So
 * a read that must not wake it asks the platform first, which never wakes it;
 * a sandbox found stopped is recorded as such.
 */
export async function sandboxUp(auth: AuthCtx, s: SessionRow): Promise<boolean> {
  if (s.status !== 'ready' || !s.workerUrl) return false;
  const state = await provisioner().isRunning(auth, sessionRef(s)).catch(() => 'unknown' as const);
  // The platform did not say: not up for a read that must not wake it, and not recorded either.
  if (state === 'unknown') { console.warn(`[agents] ${JSON.stringify({ session: s.id, sandbox_id: s.sandboxId, op: 'sandbox_state_unknown' })}`); return false; }
  const running = state === 'running';
  if (!running) {
    const [moved] = await dbGlobal.update(agentSessions).set({ status: 'stopped', updatedAt: new Date() })
      .where(and(eq(agentSessions.id, s.id), eq(agentSessions.status, 'ready'), s.sandboxId ? eq(agentSessions.sandboxId, s.sandboxId) : isNull(agentSessions.sandboxId)))
      .returning({ id: agentSessions.id });
    if (moved) await note(s.id, 'stopped', { sandbox_id: s.sandboxId, by: 'platform' });
  }
  return running;
}

/**
 * A read from the session's worker when its sandbox is up, and only then:
 * never wakes it. Null when the sandbox is stopped or does not answer; the
 * caller then reads the journaled copy (history.ts).
 */
export async function workerRead(auth: AuthCtx, s: SessionRow, path: string): Promise<Response | null> {
  if (!(await sandboxUp(auth, s))) return null;
  try {
    const res = await fetch(`${s.workerUrl}${path}`, {
      headers: { authorization: `Bearer ${tokenOf(s)}`, ...(s.workerPreviewTokenEnc ? { 'x-pt-token': decrypt(s.workerPreviewTokenEnc) } : {}) },
      signal: AbortSignal.timeout(5000),
    });
    if (notFromWorker(res)) { await res.body?.cancel(); return null; }
    return res;
  } catch { return null; }
}

/** A session's lifecycle status as the control plane last recorded it. */
export async function sessionStatus(id: string): Promise<string | null> {
  const [r] = await dbGlobal.select({ status: agentSessions.status }).from(agentSessions).where(eq(agentSessions.id, id)).limit(1);
  return r?.status ?? null;
}

export async function liveState(auth: AuthCtx, s: SessionRow) {
  if (!(await sandboxUp(auth, s))) return null;
  try {
    const res = await fetch(`${s.workerUrl}/v1/state`, {
      headers: { authorization: `Bearer ${tokenOf(s)}`, ...(s.workerPreviewTokenEnc ? { 'x-pt-token': decrypt(s.workerPreviewTokenEnc) } : {}) },
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? await res.json() as any : null;
  } catch { return null; }
}

export async function stopSession(auth: AuthCtx, id: string) {
  const s = await getSession(auth, id);
  if (s.status === 'provisioning') throw new AgentsError(409, 'session_provisioning', 'the session is still starting');
  if (s.status === 'ready') await provisioner().stopWorker(auth, sessionRef(s));
  const [row] = await dbGlobal.update(agentSessions).set({ status: s.status === 'failed' ? 'failed' : 'stopped', updatedAt: new Date() })
    .where(and(eq(agentSessions.id, id), ne(agentSessions.status, 'deleting'))).returning();
  if (!row) throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
  await note(id, 'stopped', { sandbox_id: s.sandboxId, by: 'request' });
  return row;
}

/**
 * Changes a session. A new agent version (a number, or "latest") applies from
 * the session's next turn: the session must be idle, its sandbox is stopped,
 * and the next request brings it back on the new version, built again on the
 * same volumes if the version's image or size differs. Title and metadata
 * change at once (metadata merges per key; null deletes one).
 */
export async function updateSession(auth: AuthCtx, id: string, patch: { agent_version?: number | 'latest'; version_policy?: 'pinned' | 'latest'; title?: string | null; metadata?: Record<string, string | null> }, by: 'request' | 'auto' = 'request') {
  let s = await getSession(auth, id);
  const set: Partial<typeof agentSessions.$inferInsert> = { updatedAt: new Date() };
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.version_policy) set.versionPolicy = patch.version_policy;
  if (patch.metadata) {
    const meta: Record<string, string> = { ...s.metadata };
    for (const [k, v] of Object.entries(patch.metadata)) { if (v === null) delete meta[k]; else meta[k] = v; }
    if (Object.keys(meta).length > 16) throw new AgentsError(400, 'invalid_request', 'at most 16 metadata keys');
    set.metadata = meta;
  }
  let recycle = false;
  if (patch.agent_version !== undefined) {
    const { agent, version } = await getAgent(auth, s.agentId, patch.agent_version === 'latest' ? undefined : patch.agent_version);
    if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot be moved to');
    if (version.version !== s.agentVersion) {
      if (s.status === 'provisioning' || s.status === 'failed') throw new AgentsError(409, `session_${s.status}`, `a ${s.status} session cannot change version`);
      if (version.config.model_secret && !canManageSecrets(auth)) {
        throw new AgentsError(403, 'owner_admin_only', `version ${version.version}'s model_secret is bound to the session's sandbox, which needs an org owner or admin (or an approved service key)`);
      }
      const live = await liveState(auth, s);
      if (live && live.status !== 'idle') throw new AgentsError(409, 'session_busy', `the session is ${live.status}; interrupt it or wait until it is idle`);
      set.agentVersion = version.version;
      recycle = s.status === 'ready';
    }
  }
  if (recycle) await provisioner().stopWorker(auth, sessionRef(s));
  if (recycle) set.status = 'stopped';
  const from = s.agentVersion;
  const [moved] = await dbGlobal.update(agentSessions).set(set).where(and(eq(agentSessions.id, id), ne(agentSessions.status, 'deleting'))).returning();
  if (!moved) throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
  s = moved;
  if (set.agentVersion !== undefined) await note(id, 'version_moved', { from, to: set.agentVersion, by, sandbox_stopped: recycle });
  if (patch.version_policy) await note(id, 'version_policy', { policy: patch.version_policy });
  return s;
}

/**
 * Restarts a session now: a fresh PI process on its current agent version, in
 * a sandbox built again if its image is out of date (a new worker release, a
 * changed image). A run in flight is cut, and the session says so
 * (session.status_rescheduled). A failed session that has its volumes is
 * brought back the same way.
 */
export async function restartSession(auth: AuthCtx, id: string, opts: { agent_version?: number | 'latest' } = {}) {
  const t0 = Date.now();
  let s = await getSession(auth, id);
  if (opts.agent_version !== undefined && s.status !== 'provisioning') {
    // A restart cuts a run anyway: no need to wait for idle to change version.
    const { agent, version } = await getAgent(auth, s.agentId, opts.agent_version === 'latest' ? undefined : opts.agent_version);
    if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot be moved to');
    if (version.config.model_secret && !canManageSecrets(auth)) {
      throw new AgentsError(403, 'owner_admin_only', `version ${version.version}'s model_secret is bound to the session's sandbox, which needs an org owner or admin (or an approved service key)`);
    }
    if (version.version !== s.agentVersion) {
      const from = s.agentVersion;
      [s] = await dbGlobal.update(agentSessions).set({ agentVersion: version.version, updatedAt: new Date() }).where(eq(agentSessions.id, id)).returning();
      await note(id, 'version_moved', { from, to: version.version, by: 'restart' });
    }
  }
  if (s.status === 'provisioning') throw new AgentsError(409, 'session_provisioning', 'the session is still starting');
  if (!s.stateVolumeId || !s.workspaceVolumeId) throw new AgentsError(409, 'session_failed', `the session never got its volumes: ${s.error ?? 'unknown error'}; delete it and start another`);
  if (s.status === 'ready') await provisioner().stopWorker(auth, sessionRef(s));
  const [stopped] = await dbGlobal.update(agentSessions).set({ status: 'stopped', error: null, updatedAt: new Date() })
    .where(and(eq(agentSessions.id, id), ne(agentSessions.status, 'deleting'))).returning();
  if (!stopped) throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
  try { await wake(auth, stopped); }
  catch (e) { if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, e.message); throw e; }
  await note(id, 'restarted', { agent_version: s.agentVersion, ms: since(t0) });
  return getSession(auth, id);
}

/**
 * What explains a session: the control plane's lifecycle log, and the worker's
 * own log (from the worker when it is up; else the sandbox's log of its
 * stdout). Never wakes a stopped session.
 */
export async function sessionLogs(auth: AuthCtx, id: string, tail: number) {
  const s = await getSession(auth, id);
  let worker: { source: 'worker' | 'sandbox' | 'none'; lines: unknown[] } = { source: 'none', lines: [] };
  if (await sandboxUp(auth, s)) {
    try {
      const res = await fetch(`${s.workerUrl}/v1/logs?tail=${tail}`, {
        headers: { authorization: `Bearer ${tokenOf(s)}`, ...(s.workerPreviewTokenEnc ? { 'x-pt-token': decrypt(s.workerPreviewTokenEnc) } : {}) },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) worker = { source: 'worker', lines: ((await res.json()) as any).lines ?? [] };
    } catch { /* falls back below */ }
  }
  if (worker.source === 'none') {
    const lines = await provisioner().sandboxLog(auth, sessionRef(s), tail).catch(() => null);
    if (lines) worker = { source: 'sandbox', lines };
  }
  const parse = (l: unknown) => { if (typeof l !== 'string') return l; try { return JSON.parse(l); } catch { return { raw: l }; } };
  return {
    session_id: s.id, worker_status: s.status, error: s.error,
    lifecycle: (s.lifecycle ?? []).slice(-tail),
    worker: { source: worker.source, lines: worker.lines.map(parse) },
  };
}

/**
 * A session that follows its agent's latest version: before a message is
 * delivered, a newer version moves it, when it is idle. A run in flight is
 * not held up: the move waits for a message that finds the session idle.
 * Never fails the message: a move that cannot happen is noted, and the
 * message goes to the version the session is on.
 */
export async function followLatest(auth: AuthCtx, id: string) {
  const s = await getSession(auth, id);
  if (s.versionPolicy !== 'latest' || s.status === 'provisioning' || s.status === 'failed') return;
  const [a] = await dbGlobal.select({ latest: agents.latestVersion, archivedAt: agents.archivedAt }).from(agents).where(eq(agents.id, s.agentId)).limit(1);
  if (!a || a.archivedAt || a.latest <= s.agentVersion) return;
  try {
    await updateSession(auth, id, { agent_version: 'latest' }, 'auto');
  } catch (e: any) {
    await note(id, 'auto_update_deferred', { from: s.agentVersion, to: a.latest, reason: e?.code ?? errText(e) });
  }
}

/**
 * Deletes a session: its sandbox, its volumes and its journaled history, then
 * the row. The row goes last, so a teardown that fails (a volume still busy, a
 * platform error) leaves the session listed as `deleting` with the error, and
 * a repeated DELETE retries it; nothing it held is left without a row.
 */
export async function deleteSession(auth: AuthCtx, id: string) {
  const s = await getSession(auth, id);
  await dbGlobal.update(agentSessions).set({ status: 'deleting', updatedAt: new Date() }).where(eq(agentSessions.id, id));
  try {
    await provisioner().destroy(auth, sessionRef(s));
  } catch (e: any) {
    await dbGlobal.update(agentSessions).set({ error: `delete: ${errText(e)}`.slice(0, 2000), updatedAt: new Date() }).where(eq(agentSessions.id, id));
    await note(id, 'delete_failed', { error: errText(e), code: e?.code });
    if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, `the session is not deleted yet: ${e.message}; retry the delete`);
    throw e;
  }
  await deleteHistory(id);
  // DESTROY(agents-session-delete)
  await dbGlobal.update(agentSessions).set({ status: 'deleted', deletedAt: new Date(), updatedAt: new Date() }).where(eq(agentSessions.id, id));
  await note(id, 'deleted', { sandbox_id: s.sandboxId, kept_mounts: (s.mounts ?? []).map((m) => m.volume) });
}

// ── the worker's side (/agent-worker/v1) ───────────────────────────────────

/** The session a worker token belongs to. */
export async function sessionForToken(token: string): Promise<SessionRow | null> {
  if (!/^ptw_[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const [s] = await dbGlobal.select().from(agentSessions)
    .where(and(eq(agentSessions.workerTokenHash, hashToken(token)), isNull(agentSessions.deletedAt))).limit(1);
  return s ?? null;
}

export async function workerBoot(s: SessionRow) {
  const [a] = await dbGlobal.select().from(agents).where(eq(agents.id, s.agentId)).limit(1);
  const [v] = await dbGlobal.select().from(agentVersions).where(and(eq(agentVersions.agentId, s.agentId), eq(agentVersions.version, s.agentVersion))).limit(1);
  return {
    session_id: s.id,
    agent: { ...toWorkerAgent(s.agentId, s.agentVersion, v.config), name: a?.name ?? v.config.name },
    computer: { cwd: sandboxSpec(v.config).cwd },
    mounts: (s.mounts ?? []).map((m) => ({ path: m.path, read_only: m.read_only })),
  };
}
