// Platinum Agents: agents, their versions, and sessions. The HTTP layer is
// api/agents.ts; this file owns the rows and talks to the provisioner and to
// each session's worker.

import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { cfgBool, cfgString, K } from '../config';
import { dbGlobal } from '../db/global';
import { publicApiUrl } from '../publicUrl';
import { decrypt, encrypt } from '../secrets';
import { orgScope } from '../api/_helpers';
import { canManageSecrets } from '../api/secrets';
import { scopeAllows } from '../scopes';
import { copyHistory, deleteHistory } from './history';
import { applyOverrides, applyUpdate, boundSecrets, canonicalJson, configHash, definitionZ, effectiveConfig, envRefusal, sessionPathRefusal, toWorkerAgent, type AgentDefinition, type SessionOverrides, type updateZ } from './config';
import { LocalProvisioner, PlatinumProvisioner, ProvisionError, type CreateWorkerInput, type Provisioner, type SandboxSpec, type SessionRef, type WorkerEndpoint, type WorkerUp } from './provisioner';
import { agents, agentSessions, agentVersions } from './schema';
import type { z } from 'zod';

export class AgentsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

/** Sessions of one org that may be up at once. A stopped session is two volumes at rest and does not count. */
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

function refuseTestModel(def: Pick<AgentDefinition, 'model'>) {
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
    overrides: s.overrides ?? {},
    // Names only: values are never read back.
    env_names: Object.keys(sessionEnv(s)).sort(),
    forked_from: s.forkedFrom ?? null,
    created_at: s.createdAt.toISOString(), updated_at: s.updatedAt.toISOString(),
  };
}

/** The session's own variables, decrypted. */
function sessionEnv(s: SessionRow): Record<string, string> { return s.envEnc ? JSON.parse(decrypt(s.envEnc)) : {}; }

function mergedEnv(cur: Record<string, string>, patch: Record<string, string | null>) {
  const env = { ...cur };
  for (const [k, v] of Object.entries(patch)) { if (v === null) delete env[k]; else env[k] = v; }
  const bad = envRefusal(env);
  if (bad) throw new AgentsError(400, 'invalid_request', `env: ${bad}`);
  return Object.keys(env).length ? encrypt(JSON.stringify(env)) : null;
}

/** What a create, an update or a fork may change for the one session (config.ts sessionOverrideFields). */
export interface OverridesInput {
  env?: Record<string, string | null>; secrets?: string[];
  model?: SessionOverrides['model'] | null; model_secret?: string | null; instructions?: string | null;
}

/**
 * The session's sandbox is bound to these secrets, which the platform allows
 * only an org owner or admin (or an approved service key) to do: said now, not
 * as a failed start.
 */
function requireSecretUse(auth: AuthCtx, config: AgentDefinition, o: SessionOverrides, what: string) {
  if (boundSecrets(config, o).length && !canManageSecrets(auth)) {
    throw new AgentsError(403, 'owner_admin_only', `${what} is bound to the session's sandbox, which needs an org owner or admin (or an approved service key)`);
  }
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

/**
 * Refuses a session past the organization's limit. A row says `ready` until
 * someone looks, while the platform stops an idle sandbox by itself: at the
 * limit, those rows are checked before anyone is turned away.
 */
async function requireRoom(auth: AuthCtx) {
  const up = () => dbGlobal.select().from(agentSessions)
    .where(and(eq(agentSessions.orgId, auth.orgId), isNull(agentSessions.deletedAt), inArray(agentSessions.status, ['provisioning', 'ready'])));
  let rows = await up();
  if (rows.length < MAX_LIVE_SESSIONS_PER_ORG) return;
  const ready = rows.filter((r) => r.status === 'ready');
  for (let i = 0; i < ready.length; i += 20) await Promise.all(ready.slice(i, i + 20).map((r) => sandboxUp(auth, r)));
  rows = await up();
  if (rows.length >= MAX_LIVE_SESSIONS_PER_ORG) {
    throw new AgentsError(409, 'session_limit', `this organization has ${rows.length} sessions running, the most it may (${MAX_LIVE_SESSIONS_PER_ORG}). Stop one to start another.`);
  }
}

export async function createSession(auth: AuthCtx, input: OverridesInput & { agent: string | { id: string; version?: number }; title?: string | null; metadata?: Record<string, string>; mounts?: { volume: string; path: string; read_only?: boolean }[]; version_policy?: 'pinned' | 'latest' }) {
  const ref = typeof input.agent === 'string' ? { id: input.agent } : input.agent;
  const { agent, version } = await getAgent(auth, ref.id, ref.version);
  if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot start a session');
  const overrides = applyOverrides({}, input);
  refuseTestModel(effectiveConfig(version.config, overrides));
  requireSecretUse(auth, version.config, overrides, input.secrets?.length ? 'a secret' : `this agent's model_secret or connector secret`);
  const envEnc = mergedEnv({}, input.env ?? {});
  await requireRoom(auth);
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
    title: input.title ?? null, metadata: input.metadata ?? {}, status: 'provisioning', mounts, overrides, envEnc,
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
  const config = effectiveConfig(v!.config, s.overrides ?? {});
  return {
    session: sessionRef(s), token, apiUrl: workerApiUrl(), secrets: boundSecrets(v!.config, s.overrides ?? {}), sandbox: sandboxSpec(config), mounts: s.mounts ?? [],
    testModel: config.model.provider === TEST_MODEL_PROVIDER && cfgBool(K.AGENTS_TEST_MODEL),
  };
}

/** Provisions a session: its two volumes (a fork has them already), then its sandbox. Runs after the create has answered; records the outcome on the row. */
export async function provisionSession(auth: AuthCtx, row: SessionRow, token: string) {
  const t0 = Date.now();
  await note(row.id, 'created', { agent_version: row.agentVersion, version_policy: row.versionPolicy, mounts: row.mounts });
  try {
    const p = provisioner();
    const volumes = row.stateVolumeId && row.workspaceVolumeId
      ? { stateVolumeId: row.stateVolumeId, workspaceVolumeId: row.workspaceVolumeId }
      : await p.createVolumes(auth, row.id, recordVolumes(row.id));
    if (!row.stateVolumeId) await note(row.id, 'volumes_created', { state_volume_id: volumes.stateVolumeId, workspace_volume_id: volumes.workspaceVolumeId, ms: since(t0) });
    const withVolumes = { ...row, ...volumes };
    const input = await workerInput(withVolumes, token);
    input.onSandbox = async (r) => {
      await dbGlobal.update(agentSessions).set({ sandboxId: r.sandboxId, imageKey: r.imageKey, updatedAt: new Date() }).where(eq(agentSessions.id, row.id));
    };
    const t1 = Date.now();
    const up = await p.ensureWorker(auth, sessionRef(withVolumes), input);
    await note(row.id, 'ready', { sandbox_id: up.sandboxId, image_key: up.imageKey, how: up.how, ms: since(t1), total_ms: since(t0) });
    const done = await markReady(withVolumes, up, true, eq(agentSessions.status, 'provisioning'));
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

const recordVolumes = (id: string) => async (v: { stateVolumeId?: string; workspaceVolumeId?: string }) => {
  await dbGlobal.update(agentSessions).set({ ...v, updatedAt: new Date() }).where(eq(agentSessions.id, id));
};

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
    await Bun.sleep(100);
  }
}

function tokenOf(s: SessionRow) { return decrypt(s.workerTokenEnc); }

/**
 * The session's worker, up: started, or built again on the session's volumes
 * when its sandbox is gone, broken or (while stopped) out of date. Two wakes
 * that both build a sandbox (on one control plane or two) keep the one whose
 * conditional write lands first; the other is deleted.
 */
/**
 * The session's lease: one wake, change of configuration or fork at a time. It
 * is short and renewed while held, so a control plane that dies with it blocks
 * the session for LEASE_MS, not for as long as an image may build.
 */
const LEASE_MS = 60_000;
interface Lease { id: string; until: Date; renewing: Promise<unknown>; asked?: Date; timer: ReturnType<typeof setInterval> }

/** Takes the session's lease, unless another request has it. */
async function takeLease(id: string): Promise<Lease | null> {
  const until = new Date(Date.now() + LEASE_MS);
  const [took] = await dbGlobal.update(agentSessions).set({ wakeLeaseUntil: until })
    .where(and(eq(agentSessions.id, id), isNull(agentSessions.deletedAt),
      sql`(${agentSessions.wakeLeaseUntil} IS NULL OR ${agentSessions.wakeLeaseUntil} < now())`))
    .returning({ id: agentSessions.id });
  if (!took) return null;
  const lease: Lease = { id, until, renewing: Promise.resolve(), timer: setInterval(() => {
    lease.renewing = lease.renewing.then(async () => {
      const next = lease.asked = new Date(Date.now() + LEASE_MS);
      const [kept] = await dbGlobal.update(agentSessions).set({ wakeLeaseUntil: next })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.wakeLeaseUntil, lease.until))).returning({ id: agentSessions.id });
      if (kept) lease.until = next;
    }).catch(() => {});
  }, LEASE_MS / 3) };
  return lease;
}
const holds = (lease: Lease, row: SessionRow) => [lease.until, lease.asked].some((t) => t && t.getTime() === row.wakeLeaseUntil?.getTime());
/** Lets go of the lease this request took. One that ran out and went to another request is that request's. */
async function dropLease(lease: Lease) {
  clearInterval(lease.timer);
  await lease.renewing;
  await dbGlobal.update(agentSessions).set({ wakeLeaseUntil: null })
    .where(and(eq(agentSessions.id, lease.id), eq(agentSessions.wakeLeaseUntil, lease.until))).catch(() => {});
}

async function wake(auth: AuthCtx, s: SessionRow): Promise<WorkerEndpoint> {
  // One wake at a time: two would each build a sandbox on the same volumes.
  const waitUntil = Date.now() + 120_000;
  let lease: Lease | null;
  for (;;) {
    if ((lease = await takeLease(s.id))) break;
    // Another wake has it: use what it brings up, for as long as a first message waits.
    if (Date.now() > waitUntil) throw new AgentsError(409, 'session_busy', 'the session is being started by another request; retry shortly', { retry_after: 5 });
    await Bun.sleep(200);
    const cur = await getSession(auth, s.id);
    if (cur.status === 'ready' && cur.workerUrl && !cur.wakeLeaseUntil) {
      return { url: cur.workerUrl, previewToken: cur.workerPreviewTokenEnc ? decrypt(cur.workerPreviewTokenEnc) : undefined };
    }
    s = cur;
  }
  try {
    const [fresh] = await dbGlobal.select().from(agentSessions).where(eq(agentSessions.id, s.id)).limit(1);
    return await wakeHeld(auth, fresh ?? s);
  } finally { await dropLease(lease); }
}

async function wakeHeld(auth: AuthCtx, s: SessionRow): Promise<WorkerEndpoint> {
  const p = provisioner();
  const [input] = await Promise.all([workerInput(s, tokenOf(s)), s.status === 'stopped' ? requireRoom(auth) : null]);
  const t0 = Date.now();
  let up: Awaited<ReturnType<Provisioner['ensureWorker']>>;
  try { up = await p.ensureWorker(auth, sessionRef(s), input); }
  catch (e: any) { await note(s.id, 'wake_failed', { sandbox_id: s.sandboxId, error: errText(e), code: e?.code, ms: since(t0) }); throw e; }
  if (up.how !== 'running') {
    await note(s.id, up.how === 'built' ? 'sandbox_built' : 'woke', {
      sandbox_id: up.sandboxId, image_key: up.imageKey, ...(up.reason ? { reason: up.reason } : {}), ...(up.replaced ? { replaced: up.replaced } : {}), ms: since(t0),
    });
  }
  let won: SessionRow | null;
  try { won = await markReady(s, up, up.how === 'built', and(s.sandboxId ? eq(agentSessions.sandboxId, s.sandboxId) : isNull(agentSessions.sandboxId),
    isNull(agentSessions.deletedAt), ne(agentSessions.status, 'deleting'))!); }
  catch (e) {
    // No row names the new sandbox, and it holds the volumes: the next wake builds one of its own.
    if (up.sandboxId !== s.sandboxId) await p.destroy(auth, { ...sessionRef(s), sandboxId: up.sandboxId, stateVolumeId: null, workspaceVolumeId: null }).catch(() => {});
    throw e;
  }
  if (won) return up.endpoint;
  // The session was deleted meanwhile (or changed under the lease's guard).
  if (up.sandboxId !== s.sandboxId) await p.destroy(auth, { ...sessionRef(s), sandboxId: up.sandboxId, stateVolumeId: null, workspaceVolumeId: null }).catch(() => {});
  const cur = await getSession(auth, s.id);
  if (!cur.workerUrl) throw new AgentsError(409, 'session_busy', 'the session is being changed; retry shortly', { retry_after: 2 });
  return { url: cur.workerUrl, previewToken: cur.workerPreviewTokenEnc ? decrypt(cur.workerPreviewTokenEnc) : undefined };
}

/** What the session's worker runs on, as its row has it. */
const sameConfig = (a: SessionRow, b: SessionRow) =>
  a.envEnc?.c === b.envEnc?.c && a.agentVersion === b.agentVersion && canonicalJson(a.overrides ?? {}) === canonicalJson(b.overrides ?? {});

/**
 * Records a worker as up, on the configuration its row has at that moment. A
 * sandbox keeps its memory over a stop, so a started one goes on in the process
 * it had, on what that process last read: it is synced before anyone may send
 * to it. A change that lands meanwhile fails the write, and is synced in turn.
 * `booted`: the process just read its row. Null: `guard` no longer holds.
 */
async function markReady(s: SessionRow, up: WorkerUp, booted: boolean, guard: SQL): Promise<SessionRow | null> {
  let cur = s;
  for (let synced = booted; ; synced = false) {
    if (!synced) {
      const r = await syncWorker({ ...cur, ...endpointColumns(up.endpoint) });
      // A configuration that cannot run is the worker's to refuse, message by message.
      if (r.how !== 'ok') await note(s.id, 'sync_failed', { sandbox_id: up.sandboxId, result: r.how, why: r.why });
      if (r.how === 'failed') throw new AgentsError(503, 'worker_not_ready', 'the session\'s worker did not take its configuration; retry shortly', { retry_after: 2 });
    }
    const [won] = await dbGlobal.update(agentSessions).set({
      status: 'ready', sandboxId: up.sandboxId, imageKey: up.imageKey, ...endpointColumns(up.endpoint), updatedAt: new Date(),
      ...(s.stateVolumeId ? { stateVolumeId: s.stateVolumeId, workspaceVolumeId: s.workspaceVolumeId } : {}),
    }).where(and(eq(agentSessions.id, s.id), guard, eq(agentSessions.agentVersion, cur.agentVersion),
      sql`${agentSessions.envEnc}->>'c' IS NOT DISTINCT FROM ${cur.envEnc?.c ?? null}::text`,
      sql`coalesce(${agentSessions.overrides}, '{}'::jsonb) = ${JSON.stringify(cur.overrides ?? {})}::text::jsonb`)).returning();
    if (won) return won;
    const [now] = await dbGlobal.select().from(agentSessions).where(eq(agentSessions.id, s.id)).limit(1);
    if (!now || sameConfig(now, cur)) return null;
    cur = now;
  }
}

/** A sync waits for PI to open on the new configuration, and that may install its extensions. */
const SYNC_MS = 90_000;

/**
 * Has the running worker run on the row's configuration. `old`: a worker from
 * before it could, which reads it when it is next replaced.
 */
async function syncWorker(s: SessionRow): Promise<{ how: 'ok' | 'refused' | 'old' | 'failed'; why?: string }> {
  const body = JSON.stringify({ rev: (await workerBoot(s)).rev });
  const res = await fetch(`${s.workerUrl}/v1/sync`, {
    method: 'POST', body, signal: AbortSignal.timeout(SYNC_MS),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenOf(s)}`, ...(s.workerPreviewTokenEnc ? { 'x-pt-token': decrypt(s.workerPreviewTokenEnc) } : {}) },
  }).catch(() => null);
  if (!res) return { how: 'failed' };
  const answer: any = await res.json().catch(() => null);
  if (res.ok) return { how: 'ok' };
  if (answer?.code === 'config_refused') return { how: 'refused', why: answer.error };
  return { how: res.status === 404 && answer?.code === 'not_found' ? 'old' : 'failed', why: `HTTP ${res.status}` };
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
  return await sandboxState(auth, s) === 'running';
}

/** `unknown`: the platform did not say. Not up for a read that must not wake it, and not recorded either. */
async function sandboxState(auth: AuthCtx, s: SessionRow): Promise<'running' | 'stopped' | 'unknown'> {
  if (s.status !== 'ready' || !s.workerUrl) return 'stopped';
  const state = await provisioner().isRunning(auth, sessionRef(s)).catch(() => 'unknown' as const);
  if (state === 'unknown') console.warn(`[agents] ${JSON.stringify({ session: s.id, sandbox_id: s.sandboxId, op: 'sandbox_state_unknown' })}`);
  if (state === 'stopped') {
    const [moved] = await dbGlobal.update(agentSessions).set({ status: 'stopped', updatedAt: new Date() })
      .where(and(eq(agentSessions.id, s.id), eq(agentSessions.status, 'ready'), s.sandboxId ? eq(agentSessions.sandboxId, s.sandboxId) : isNull(agentSessions.sandboxId)))
      .returning({ id: agentSessions.id });
    if (moved) await note(s.id, 'stopped', { sandbox_id: s.sandboxId, by: 'platform' });
  }
  return state;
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

/** How long a change of configuration waits for the session's lease. */
const CHANGE_WAIT_MS = 10_000;

/**
 * Changes a session. A new agent version (a number, or "latest") and the
 * session's own model, secrets and instructions need it idle and apply from
 * its next turn: in the running worker, or, where the image, the size or the
 * bound secrets differ, in a sandbox built again on the same volumes by the
 * next request. Title, metadata and env change at once, also in a run (metadata
 * and env merge per key; null deletes one): env reaches the commands started
 * from then on. All of a request is saved, or none of it.
 */
export async function updateSession(auth: AuthCtx, id: string, patch: SessionPatch, by: 'request' | 'auto' = 'request') {
  const configures = [patch.agent_version, patch.model, patch.model_secret, patch.secrets, patch.instructions].some((v) => v !== undefined);
  if (!configures) return changeSession(auth, id, patch, by);
  // Not while a wake or a fork reads what this changes.
  const until = Date.now() + CHANGE_WAIT_MS;
  let lease: Lease | null;
  while (!(lease = await takeLease(id))) {
    await getSession(auth, id);
    if (Date.now() > until) throw new AgentsError(409, 'session_busy', 'the session is being started or forked by another request; retry shortly', { retry_after: 2 });
    await Bun.sleep(100);
  }
  try { return await changeSession(auth, id, patch, by); }
  finally { await dropLease(lease); }
}

type SessionPatch = OverridesInput & { agent_version?: number | 'latest'; version_policy?: 'pinned' | 'latest'; title?: string | null; metadata?: Record<string, string | null> };

async function changeSession(auth: AuthCtx, id: string, patch: SessionPatch, by: 'request' | 'auto') {
  const s = await getSession(auth, id);
  const set: Partial<typeof agentSessions.$inferInsert> = { updatedAt: new Date() };
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.version_policy) set.versionPolicy = patch.version_policy;
  const overrides = applyOverrides(s.overrides ?? {}, patch);
  if (canonicalJson(overrides) !== canonicalJson(s.overrides ?? {})) set.overrides = overrides;
  let config: AgentDefinition | null = null;
  if (patch.agent_version !== undefined) {
    const { agent, version } = await getAgent(auth, s.agentId, patch.agent_version === 'latest' ? undefined : patch.agent_version);
    if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot be moved to');
    if (version.version !== s.agentVersion) { set.agentVersion = version.version; config = version.config; }
  }
  const reconfigured = set.overrides !== undefined || set.agentVersion !== undefined;
  if (reconfigured) {
    if (s.status === 'provisioning' || s.status === 'failed') throw new AgentsError(409, `session_${s.status}`, `a ${s.status} session cannot change its version, model, secrets or instructions`);
    config ??= (await getAgent(auth, s.agentId, s.agentVersion)).version.config;
    refuseTestModel(effectiveConfig(config, overrides));
    requireSecretUse(auth, config, overrides, 'a secret');
    await requireIdle(auth, s);
  }
  // Merged under the row's lock: two updates of different names both land.
  const row = await dbGlobal.transaction(async (tx) => {
    const [cur] = await tx.select().from(agentSessions).where(eq(agentSessions.id, id)).for('update').limit(1);
    if (!cur || cur.deletedAt || cur.status === 'deleting') throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
    if (patch.metadata) set.metadata = mergedMetadata(cur.metadata, patch.metadata);
    if (patch.env) set.envEnc = mergedEnv(sessionEnv(cur), patch.env);
    const [saved] = await tx.update(agentSessions).set(set).where(eq(agentSessions.id, id)).returning();
    return saved!;
  });
  if (set.agentVersion !== undefined) await note(id, 'version_moved', { from: s.agentVersion, to: set.agentVersion, by });
  if (patch.version_policy) await note(id, 'version_policy', { policy: patch.version_policy });
  if (set.overrides) await note(id, 'overrides_changed', { fields: Object.keys(overrides) });
  // A session that is not up reads all of it when it next starts (markReady).
  if (row.status === 'ready' && (reconfigured || patch.env)) await applyNow(auth, row, reconfigured);
  return getSession(auth, id);
}

function mergedMetadata(cur: Record<string, string>, patch: Record<string, string | null>) {
  const meta: Record<string, string> = { ...cur };
  for (const [k, v] of Object.entries(patch)) { if (v === null) delete meta[k]; else meta[k] = v; }
  if (Object.keys(meta).length > 16) throw new AgentsError(400, 'invalid_request', 'at most 16 metadata keys');
  return meta;
}

/** Brings a saved change to the session's running sandbox. */
async function applyNow(auth: AuthCtx, s: SessionRow, reconfigured: boolean) {
  const p = provisioner();
  // The next request then goes by way of a wake, which syncs the worker or replaces its sandbox.
  const viaWake = () => dbGlobal.update(agentSessions).set({ status: 'stopped', updatedAt: new Date() })
    .where(and(eq(agentSessions.id, s.id), eq(agentSessions.status, 'ready')));
  const state = await sandboxState(auth, s);
  if (state === 'stopped') return;
  if (reconfigured && p.imageKey(auth, await workerInput(s, tokenOf(s))) !== s.imageKey) {
    // New messages go to the wake from here on, which waits for this change's
    // lease; one that got in before is not cut, and its sandbox stays for now.
    await viaWake();
    try { await requireIdle(auth, s); }
    catch {
      await dbGlobal.update(agentSessions).set({ status: 'ready' }).where(and(eq(agentSessions.id, s.id), eq(agentSessions.status, 'stopped')));
      await syncWorker(s);
      throw new AgentsError(409, 'change_not_applied', 'the change is saved, but a message came in first; the new sandbox is built when this one next stops, or by POST /restart');
    }
    try { await p.stopWorker(auth, sessionRef(s), { fresh: true }); }
    catch (e) { throw new AgentsError(503, 'change_not_applied', `the change is saved, but the session's sandbox could not be stopped to apply it (${errText(e)}); POST /restart applies it`, { retry_after: 2 }); }
    await note(s.id, 'stopped', { sandbox_id: s.sandboxId, by: 'change' });
    return;
  }
  const r = await syncWorker(s);
  if (r.how === 'ok') return;
  await note(s.id, 'sync_failed', { sandbox_id: s.sandboxId, result: r.how, why: r.why });
  if (r.how === 'refused') throw new AgentsError(409, 'config_refused', `the change is saved, but the session cannot run on it: ${r.why}. It takes no message until it is changed again`);
  if (r.how === 'old') throw new AgentsError(409, 'change_not_applied', 'the change is saved, but this session\'s worker is from before it could take one; POST /restart applies it');
  await viaWake();
  throw new AgentsError(503, 'change_not_applied', 'the change is saved, but the worker did not answer; it applies before the next message', { retry_after: 2 });
}

/** Refuses while a run is in flight. A stopped session is idle. */
async function requireIdle(auth: AuthCtx, s: SessionRow) {
  if (await sandboxState(auth, s) === 'stopped') return;
  const live = await liveState(auth, s);
  if (!live) throw new AgentsError(503, 'worker_not_ready', 'the session did not say whether it is idle; retry shortly, or POST /restart if it stays so', { retry_after: 2 });
  if (live.status !== 'idle') throw new AgentsError(409, 'session_busy', `the session is ${live.status}; interrupt it or wait until it is idle`);
}

/** Brings a session's sandbox up without cutting a run: a running one is left as it is. */
export async function startSession(auth: AuthCtx, id: string): Promise<SessionRow> {
  const s = await readySession(auth, id);
  if (!(await liveState(auth, s))) {
    try { await wake(auth, s); }
    catch (e) { if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, e.message); throw e; }
  }
  return getSession(auth, id);
}

/**
 * A new session that starts as a copy of this one: its transcript, its files
 * and its history, as of now. Both volumes are forked copy-on-write, so the
 * cost does not grow with what they hold, and from then on neither session
 * sees the other. What runs in the source's sandbox is not copied: the fork
 * gets a sandbox of its own.
 *
 * The three parts are one moment: the source is idle, its volumes are saved,
 * and it has recorded nothing since. The answer comes once the copy exists;
 * its worker starts after it (provisionSession).
 */
export async function forkSession(auth: AuthCtx, id: string, input: OverridesInput & { title?: string | null; metadata?: Record<string, string | null> }) {
  const t0 = Date.now();
  const p = provisioner();
  const src = await readySession(auth, id);
  if (!src.stateVolumeId || !src.workspaceVolumeId) throw new AgentsError(409, 'session_failed', 'the session has no volumes to fork');
  const { agent, version } = await getAgent(auth, src.agentId, src.agentVersion);
  if (agent.archivedAt) throw new AgentsError(409, 'agent_archived', 'an archived agent cannot start a session, a fork included');
  const overrides = applyOverrides(src.overrides ?? {}, input);
  refuseTestModel(effectiveConfig(version.config, overrides));
  requireSecretUse(auth, version.config, overrides, 'a secret of this session');
  for (const m of src.mounts ?? []) {
    if (Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'volumes', m.read_only ? 'read' : 'write')) {
      throw new AgentsError(403, 'insufficient_scope', `the fork mounts ${m.volume} too, which needs volumes:${m.read_only ? 'read' : 'write'} on this key`);
    }
  }
  // Judged before anything is made; the copy merges with what the source has then.
  mergedMetadata(src.metadata, input.metadata ?? {});
  mergedEnv(sessionEnv(src), input.env ?? {});
  await requireRoom(auth);

  // Nothing starts, stops or rebuilds the source while it is copied.
  const lease = await takeLease(id);
  if (!lease) throw new AgentsError(409, 'session_busy', 'the session is being started by another request; retry shortly', { retry_after: 2 });
  const token = newToken();
  let row: SessionRow | undefined;
  try {
    const cur = await getSession(auth, id);
    if (!sameConfig({ ...cur, envEnc: src.envEnc }, src)) throw new AgentsError(409, 'session_busy', 'the session was changed while it was being forked; retry', { retry_after: 1 });
    let at = {};
    // The last event the fork has. A message may reach the source from here on; it is not the fork's.
    let upTo: number | null = null;
    const state = await sandboxState(auth, cur);
    if (state === 'unknown') throw new AgentsError(503, 'sandbox_state_unknown', 'the platform did not say whether the session is running; retry shortly', { retry_after: 2 });
    if (state === 'stopped') await p.untilSaved(auth, sessionRef(cur));
    else {
      const idleAt = async () => {
        const live = await liveState(auth, cur);
        if (!live) throw new AgentsError(409, 'session_busy', 'the session did not answer; retry shortly', { retry_after: 2 });
        if (live.status !== 'idle') throw new AgentsError(409, 'session_busy', `the session is ${live.status}; interrupt it or wait until it is idle`);
        return live.last_seq as number;
      };
      const before = await idleAt();
      at = await p.commitVolumes(auth, sessionRef(cur), sandboxSpec(version.config).cwd);
      if (await idleAt() !== before) throw new AgentsError(409, 'session_busy', 'the session moved on while it was being forked; retry', { retry_after: 1 });
      await journaledTo(id, before);
      upTo = before;
    }
    row = await dbGlobal.transaction(async (tx) => {
      // The source's row, held: a delete of it waits, then sees what the fork shares.
      const [held] = await tx.select().from(agentSessions).where(eq(agentSessions.id, id)).for('update').limit(1);
      if (!held || held.deletedAt || held.status === 'deleting') throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
      if (!holds(lease, held)) throw new AgentsError(409, 'session_busy', 'the fork took too long and the session moved on; retry', { retry_after: 1 });
      const atSeq = upTo ?? held.journalSeq;
      const [made] = await tx.insert(agentSessions).values({
        id: `ses_${ulid()}`, orgId: held.orgId, agentId: held.agentId, agentVersion: held.agentVersion, versionPolicy: held.versionPolicy,
        title: input.title === undefined ? held.title : input.title, metadata: mergedMetadata(held.metadata, input.metadata ?? {}), status: 'provisioning',
        mounts: held.mounts, overrides, envEnc: mergedEnv(sessionEnv(held), input.env ?? {}),
        journalSeq: atSeq, forkedFrom: { session_id: id, at_seq: atSeq },
        workerTokenHash: hashToken(token), workerTokenEnc: encrypt(token), createdBy: auth.userId ?? null,
      }).returning();
      await copyHistory(tx, id, made!.id, atSeq);
      return made!;
    });
    const volumes = await p.forkVolumes(auth, sessionRef(cur), at, row.id, recordVolumes(row.id));
    row = { ...row, ...volumes };
    await note(row.id, 'forked', { from: id, at_seq: row.journalSeq, ...at, state_volume_id: volumes.stateVolumeId, workspace_volume_id: volumes.workspaceVolumeId, ms: since(t0) });
    return { row, token };
  } catch (e) {
    // A fork that failed goes the way of any session: what is still there of its
    // volumes and history is deleted, and its row stays `deleting` until it is.
    if (row) {
      await note(row.id, 'fork_failed', { from: id, error: errText(e), code: (e as any)?.code });
      await deleteSession(auth, row.id).catch((d) => console.error(`[agents] ${row!.id}: a failed fork is not cleaned up yet:`, d?.message ?? d));
    }
    if (e instanceof ProvisionError) throw new AgentsError(e.status, e.code, e.message);
    throw e;
  } finally { await dropLease(lease); }
}

/** Waits until the control plane's copy of the session's events reaches `seq`: the worker sends them within a moment. */
async function journaledTo(id: string, seq: number) {
  const until = Date.now() + 10_000;
  for (;;) {
    const [r] = await dbGlobal.select({ at: agentSessions.journalSeq }).from(agentSessions).where(eq(agentSessions.id, id)).limit(1);
    if ((r?.at ?? 0) >= seq) return;
    if (Date.now() > until) throw new AgentsError(503, 'history_behind', 'the session\'s last events are still being recorded; retry shortly', { retry_after: 5 });
    await Bun.sleep(100);
  }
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
    requireSecretUse(auth, version.config, s.overrides ?? {}, `version ${version.version}'s model_secret or connector secret`);
    if (version.version !== s.agentVersion) {
      const from = s.agentVersion;
      [s] = await dbGlobal.update(agentSessions).set({ agentVersion: version.version, updatedAt: new Date() }).where(eq(agentSessions.id, id)).returning();
      await note(id, 'version_moved', { from, to: version.version, by: 'restart' });
    }
  }
  if (s.status === 'provisioning') throw new AgentsError(409, 'session_provisioning', 'the session is still starting');
  if (!s.stateVolumeId || !s.workspaceVolumeId) throw new AgentsError(409, 'session_failed', `the session never got its volumes: ${s.error ?? 'unknown error'}; delete it and start another`);
  // A new process: the sandbox boots again instead of resuming the memory it
  // kept. One that is stopped with its memory is started for that first.
  const had = s;
  const fresh = !s.sandboxId || await provisioner().stopWorker(auth, sessionRef(s), { fresh: true });
  const [stopped] = await dbGlobal.update(agentSessions).set({ status: 'stopped', error: null, updatedAt: new Date() })
    .where(and(eq(agentSessions.id, id), ne(agentSessions.status, 'deleting'))).returning();
  if (!stopped) throw new AgentsError(409, 'session_deleting', 'the session is being deleted');
  try {
    if (!fresh) {
      // Not needed to work: a process that no longer answers is why one restarts.
      await wake(auth, stopped).catch((e) => console.warn(`[agents] ${id}: before its restart:`, errText(e)));
      const now = await getSession(auth, id);
      // Built again on the way up, it is new already.
      if (now.sandboxId === had.sandboxId) {
        await provisioner().stopWorker(auth, sessionRef(now), { fresh: true });
        await dbGlobal.update(agentSessions).set({ status: 'stopped', updatedAt: new Date() }).where(and(eq(agentSessions.id, id), eq(agentSessions.status, 'ready')));
        await wake(auth, await getSession(auth, id));
      }
    } else await wake(auth, stopped);
  }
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
  const what = {
    agent: { ...toWorkerAgent(s.agentId, s.agentVersion, effectiveConfig(v.config, s.overrides ?? {})), name: a?.name ?? v.config.name },
    computer: { cwd: sandboxSpec(v.config).cwd },
    env: sessionEnv(s),
  };
  return {
    session_id: s.id, ...what,
    rev: createHash('sha256').update(canonicalJson(what)).digest('hex').slice(0, 16),
    mounts: (s.mounts ?? []).map((m) => ({ path: m.path, read_only: m.read_only })),
    forked_from: s.forkedFrom ? { session_id: s.forkedFrom.session_id } : null,
  };
}
