// Development-only, org-scoped Git workspaces over JuiceFS. The control plane
// persists IDs/commits only; the host derives the hidden bare repository and
// the independent normal clone, so no guest/API/audit row contains a host path
// or usable remote URL.

import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import {
  hosts, juicefsGitCheckpoints, juicefsGitMerges, juicefsGitProjects,
  juicefsGitWorkspaces, juicefsVolumeOperations, hostCommands, sandboxes, volumeAttachments, volumes,
} from '../db/schema';
import { orgScope } from './_helpers';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { juicefsGitHostSqlGate, hostSupportsJuicefsGit, readyJuicefsConfigFingerprint } from '../juicefsHostCapability';
import { juicefsBillingEvidenceEnabled, juicefsGitWorkspacesEnabled, juicefsVolumeLimits } from '../config';
import { getOrCreateJuicefsOperation, JuicefsFilesystemRecoveryFenceError, JuicefsOperationIdempotencyError, juicefsOperationKey } from '../juicefsVolumeOperations';
import { assertJuicefsAttachLimitsInTransaction, JuicefsVolumeLimitError, juicefsVolumeLimitResponse, lockJuicefsVolumeOrgInTransaction } from '../juicefsVolumeQuota';
import { canonicalJson, sha256hex } from '../idempotency';
import { sandboxVolumeMountPathCollision } from '../volumeMountPaths';
import { dispatchPendingJuicefsAttachments } from '../juicefsAttachmentDispatch';
import { validateGuestMountPath } from './volumes';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';

const StableID = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
// The host's stable command identity accepts at most 128 bytes. Failing this
// at the public boundary avoids an otherwise accepted async workspace/merge
// that can only fail later in the host receipt parser.
const Branch = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const Commit = z.string().regex(/^[0-9a-f]{40,64}$/i);
const OptionalCommit = Commit.optional().nullable();
const BoundedMessage = z.string().max(512).default('');

const WorkspaceCreate = z.object({
  project_id: StableID,
  sandbox_id: StableID,
  branch: Branch.optional(),
  base_commit: OptionalCommit,
  mount_path: z.string().min(2).max(512).regex(/^\/(?!.*(?:\x00|\/\/|(?:^|\/)\.\.(?:\/|$))).+$/).default('/mnt/workspace'),
});
const Checkpoint = z.object({ expected_head: OptionalCommit, message: BoundedMessage });
const Restore = z.object({ checkpoint_id: StableID, expected_head: OptionalCommit });
const Remove = z.object({ retention_days: z.number().int().min(0).max(365).optional() });
const Merge = z.object({ source_branch: Branch, target_branch: Branch, expected_target: OptionalCommit, message: BoundedMessage });

type RouteEnv = { Variables: { auth: AuthCtx } };

function actor(auth: AuthCtx): { id: string; type: 'user' | 'api_key' | 'admin_token' | 'system'; userId: string | null } {
  if (auth.userId) return { id: auth.userId, type: 'user', userId: auth.userId };
  if (auth.apiKeyId) return { id: auth.apiKeyId, type: 'api_key', userId: null };
  if (auth.role === 'admin') return { id: 'admin-token', type: 'admin_token', userId: null };
  return { id: 'system', type: 'system', userId: null };
}

function operationError(c: any, error: unknown): Response | null {
  const limited = juicefsVolumeLimitResponse(error);
  if (limited) return c.json(limited.body, limited.status as any);
  if (error instanceof JuicefsFilesystemRecoveryFenceError) return c.json({ error: error.message, code: 'juicefs_filesystem_recovery_active' }, 409);
  if (!(error instanceof JuicefsOperationIdempotencyError)) return null;
  return c.json({ error: error.message, code: error.code }, error.code === 'idempotency_key_reused' ? 409 : 400);
}

/** Database constraints remain the last line of defence for project/branch and
 * sandbox identity.  Advisory/row locks should make these unreachable during
 * ordinary contention, but map the known constraints rather than leaking a
 * driver error or turning a race into a raw 500. */
function gitConflictResponse(c: any, error: unknown): Response | null {
  if (!isUniqueViolation(error)) return null;
  switch (pgConstraintName(error)) {
    case 'juicefs_git_workspaces_project_branch_live_uq':
      return c.json({ error: 'Git project branch is already owned by an active workspace', code: 'juicefs_git_branch_in_use' }, 409);
    case 'juicefs_git_workspaces_sandbox_live_uq':
      return c.json({ error: 'sandbox already has an active Git workspace', code: 'juicefs_git_workspace_sandbox_in_use' }, 409);
    case 'juicefs_git_projects_pkey':
      return c.json({ error: 'Git project identity changed during admission; retry with the same Idempotency-Key', code: 'juicefs_git_project_conflict' }, 409);
    case 'juicefs_git_merges_active_target_uq':
      // This is the durable, cross-control-plane backstop for the explicit
      // project/target-branch lease below. A force-with-lease rejection is a
      // product-visible Git conflict only after the host proves it; a second
      // local request while that proof is pending is simply busy.
      return c.json({ error: 'a merge for this project target branch is already in progress', code: 'juicefs_git_merge_target_busy' }, 409);
    default:
      return c.json({ error: 'Git workspace identity conflicts with an existing resource', code: 'juicefs_git_identity_conflict' }, 409);
  }
}

function publicWorkspace(w: typeof juicefsGitWorkspaces.$inferSelect, projectKey?: string) {
  return {
    id: w.id, project_id: projectKey ?? w.projectId, volume_id: w.volumeId, sandbox_id: w.sandboxId, attachment_id: w.attachmentId,
    branch: w.branch, base_commit: w.baseCommit, head_commit: w.headCommit, head_tree: w.headTree,
    state: w.state, generation: w.generation, retention_until: w.retentionUntil,
    last_checkpoint_at: w.lastCheckpointAt, created_at: w.createdAt, updated_at: w.updatedAt,
  };
}

/** The project projection is intentionally smaller than the storage row.  In
 * particular, directory identities, remotes, host paths and credentials are
 * host-only implementation details and never become a dashboard contract. */
function publicProject(project: typeof juicefsGitProjects.$inferSelect) {
  return {
    // Never expose the internal bare-repository namespace ID as the public
    // project handle. It is stable only for host/FK use and may differ from
    // the caller's org-scoped project key.
    id: project.projectKey, project_key: project.projectKey, default_branch: project.defaultBranch,
    default_commit: project.defaultCommit, quota_bytes: project.quotaBytes,
    inode_quota: project.inodeQuota,
    // Null means no verified host usage receipt exists yet.  Do not turn that
    // into zero: a bare repository is outside the volume quota boundary.
    logical_bytes: project.logicalBytes ?? null,
    logical_inodes: project.logicalInodes ?? null,
    usage_reconciled_at: project.usageReconciledAt ?? null,
    state: project.state, created_at: project.createdAt, updated_at: project.updatedAt,
  };
}

function publicGitOperationResult(o: typeof juicefsVolumeOperations.$inferSelect): Record<string, unknown> | null {
  const r = o.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const value = r as Record<string, unknown>;
  const pick = (...keys: string[]) => Object.fromEntries(keys
    .filter((key) => value[key] !== undefined)
    .map((key) => [key.replace(/[A-Z]/g, (match) => `_${match.toLowerCase()}`), value[key]]));
  // ProjectId is the opaque host bare-repository namespace ID. Never reflect
  // it in a public operation: project routes expose the org-scoped key only.
  switch (o.kind) {
    case 'git_workspace_create': return pick('workspaceId', 'volumeId', 'sandboxId', 'branch', 'baseCommit', 'headCommit');
    case 'git_checkpoint': return pick('workspaceId', 'checkpointId', 'branch', 'commit', 'tree', 'conflicted');
    case 'git_restore': return pick('workspaceId', 'checkpointId', 'branch', 'commit', 'tree', 'restored', 'conflicted');
    case 'git_workspace_delete': return pick('workspaceId', 'deleted', 'retained');
    case 'git_merge': return pick('mergeId', 'sourceBranch', 'targetBranch', 'commit', 'tree', 'merged', 'conflicted');
    case 'git_project_usage': return pick('projectLogicalBytes', 'projectLogicalInodes', 'projectQuotaBytes', 'projectInodeQuota');
    case 'git_project_delete': return pick('deleted', 'quotaReleased');
    default: return null;
  }
}

export function publicJuicefsGitOperation(o: typeof juicefsVolumeOperations.$inferSelect): Record<string, unknown> {
  return {
    id: o.id, state: o.state, kind: o.kind,
    result: publicGitOperationResult(o), error: o.error,
    manual_required: Boolean(o.manualRequiredAt), manual_resolution: o.manualResolution ?? null,
    created_at: o.createdAt, updated_at: o.updatedAt,
  };
}

const publicOperation = publicJuicefsGitOperation;

/**
 * Git workspace operations need stable child IDs so a lost HTTP response does
 * not create a second exported workspace, checkpoint or merge record.  The
 * parent idempotency key is already bounded/validated and scoped by org/kind;
 * this derived value is only an opaque database/host ID, never a filesystem
 * coordinate or credential.
 */
function stableGitId(prefix: 'jfgp' | 'jfgw' | 'vatt' | 'jfgcp' | 'jfgm', orgId: string, kind: string, key: string): string {
  return `${prefix}_${sha256hex(`${orgId}\u0000${kind}\u0000${key}`).slice(0, 40)}`;
}

/** A tenant-local caller key cannot be allowed to become the global host
 * namespace name. This opaque, deterministic ID is only sent to a verified
 * host and stored in FKs; public routes keep using the org-scoped key. */
/**
 * The host reads every Git command's workspace generation as a canonical
 * decimal string, the same spelling its durable receipts are written in.
 * Sending the database integer makes the whole payload fail to parse, so the
 * command is refused before it has done anything — for every Git command, not
 * just the first. Convert once, here, rather than at each call site.
 */
export function juicefsGitWireGeneration(generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Git workspace generation is not a positive integer');
  return String(generation);
}

export function juicefsGitInternalProjectId(orgId: string, projectKey: string): string {
  return stableGitId('jfgp', orgId, 'git_project', projectKey);
}

function projectPublicScope(auth: AuthCtx, projectKey: string) {
  return and(eq(juicefsGitProjects.projectKey, projectKey), orgScope(auth, juicefsGitProjects), isNull(juicefsGitProjects.deletedAt));
}

/**
 * getOrCreateJuicefsOperation protects the eventual insert, but Git child
 * rows must exist before the operation can satisfy its foreign keys.  Check a
 * pre-existing operation under the same transaction lock first and compare
 * only the caller-visible request.  Dynamic state (current HEAD, retention
 * timestamp, generated IDs) is deliberately excluded: a retry after a
 * checkpoint completed must return its original operation, not be rejected
 * because the workspace HEAD has since advanced.
 */
async function gitReplayOperation(tx: any, orgId: string, kind: string, idempotencyKey: string, clientRequest: Record<string, unknown>) {
  const [existing] = await tx.select().from(juicefsVolumeOperations).where(and(
    eq(juicefsVolumeOperations.orgId, orgId),
    eq(juicefsVolumeOperations.kind, kind),
    eq(juicefsVolumeOperations.idempotencyKey, idempotencyKey),
  )).limit(1).for('update');
  if (!existing) return null;
  const stored = existing.expected && typeof existing.expected === 'object' && !Array.isArray(existing.expected)
    ? (existing.expected as Record<string, unknown>).clientRequest : undefined;
  if (!stored || canonicalJson(stored) !== canonicalJson(clientRequest)) {
    throw new JuicefsOperationIdempotencyError('idempotency_key_reused', 'this Idempotency-Key was already used with a different JuiceFS Git request');
  }
  return existing;
}

/** Replay must be resolvable even after a checkpoint changes workspace state or
 * a delete tombstones it. This deliberately performs no feature/host/state
 * check: it only returns an already-authorized org-scoped durable operation. */
async function replayGitWorkspaceRoute(
  auth: AuthCtx,
  workspaceId: string,
  kind: 'git_checkpoint' | 'git_restore' | 'git_workspace_delete',
  idempotencyKey: string,
  clientRequest: Record<string, unknown>,
) {
  const [workspace] = await db.select({ id: juicefsGitWorkspaces.id, orgId: juicefsGitWorkspaces.orgId })
    .from(juicefsGitWorkspaces)
    .where(and(eq(juicefsGitWorkspaces.id, workspaceId), orgScope(auth, juicefsGitWorkspaces)))
    .limit(1);
  if (!workspace) return null;
  return db.transaction((tx) => gitReplayOperation(tx, workspace.orgId, kind, idempotencyKey, clientRequest));
}

/** Replay Git create/merge before resolving a mutable volume/project, host, or
 * feature gate. The operation is already org-scoped, and the caller request
 * includes the public route resource, so an identical key cannot cross an
 * org, volume, or project boundary. */
async function replayGitOrgRoute(
  auth: AuthCtx,
  kind: 'git_workspace_create' | 'git_merge' | 'git_project_delete',
  idempotencyKey: string,
  clientRequest: Record<string, unknown>,
) {
  return db.transaction((tx) => gitReplayOperation(tx, auth.orgId, kind, idempotencyKey, clientRequest));
}

async function gitFeature(volume: typeof volumes.$inferSelect, auth: AuthCtx): Promise<{ fingerprint: string } | Response> {
  if (volume.driver !== 'juicefs' || volume.deletedAt || !juicefsGitWorkspacesEnabled(volume.orgId, auth.role === 'admin')) {
    return new Response(JSON.stringify({ error: 'JuiceFS Git workspaces are not enabled for this organization' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) {
    return new Response(JSON.stringify({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  return { fingerprint };
}

async function gitHostForSandbox(orgId: string, sandboxId: string, fingerprint: string): Promise<typeof hosts.$inferSelect | null> {
  const [row] = await db.select({ host: hosts }).from(sandboxes)
    .innerJoin(hosts, eq(hosts.id, sandboxes.hostId))
    .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.orgId, orgId), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt),
      eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint)))
    .limit(1);
  return row && hostSupportsJuicefsGit(row.host, fingerprint) ? row.host : null;
}

async function anyGitHost(fingerprint: string): Promise<typeof hosts.$inferSelect | null> {
  const [host] = await db.select().from(hosts).where(and(eq(hosts.state, 'ready'),
    sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint)))
    .orderBy(desc(hosts.lastHeartbeat)).limit(1);
  return host && hostSupportsJuicefsGit(host, fingerprint) ? host : null;
}

function safeGitRead(result: unknown, workspaceId: string, key: string): Record<string, unknown> | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  const value = r[key];
  if (r.workspaceId !== workspaceId || typeof value !== 'string' || value.length > 256 * 1024 || /\/var\/lib\/platinum|\x00/.test(value)) return null;
  return { [key]: value };
}

/** All routes are mounted at /v1. They self-gate at the org/volume boundary
 * so the default-off flag yields the normal feature-not-found behavior. */
export const juicefsGitWorkspacesRoute = new Hono<RouteEnv>()
  // A project is initialized by its first independent workspace, because that
  // durable operation owns both the bare-repository bootstrap and guest
  // attachment fence. Listing is still a first-class product surface, but is
  // hidden/fail-closed until the org, namespace and a Git-capable host agree.
  .get('/git-projects', async (c) => {
    const auth = c.get('auth');
    if (!juicefsGitWorkspacesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'Git projects not found' }, 404);
    const fingerprint = await readyJuicefsConfigFingerprint();
    if (!fingerprint || !await anyGitHost(fingerprint)) return c.json({ error: 'Git projects not found' }, 404);
    const rows = await db.select().from(juicefsGitProjects).where(and(
      orgScope(auth, juicefsGitProjects), isNull(juicefsGitProjects.deletedAt),
    )).orderBy(desc(juicefsGitProjects.updatedAt)).limit(200);
    return c.json(rows.map(publicProject));
  })
  .post('/volumes/:id/git/workspaces', async (c) => {
    const auth = c.get('auth');
    const body = WorkspaceCreate.parse(await c.req.json());
    // Git workspaces are ordinary JuiceFS virtio-fs attachments. Use the
    // exact canonical validator so malformed/encoded/path-traversal variants
    // fail before any project or attachment row is admitted.
    try { validateGuestMountPath(body.mount_path); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : 'invalid mount_path' }, 400); }
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const clientRequest = {
      volumeId: c.req.param('id'), projectId: body.project_id, sandboxId: body.sandbox_id,
      branch: body.branch ?? null, baseCommit: body.base_commit ?? null, mountPath: body.mount_path,
    };
    const earlyReplay = await replayGitOrgRoute(auth, 'git_workspace_create', key, clientRequest);
    if (earlyReplay) return c.json({ workspace_id: earlyReplay.gitWorkspaceId, operation: publicOperation(earlyReplay) }, earlyReplay.state === 'succeeded' ? 200 : 202);
    const [volume] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (!volume) return c.json({ error: 'volume not found' }, 404);
    const gate = await gitFeature(volume, auth); if (gate instanceof Response) return gate;
    // Resolve sandbox ownership before asking whether its host is running or
    // Git-capable. Otherwise a caller with an owned volume can distinguish a
    // guessed foreign sandbox from an absent one through a 503 capability
    // response. The later locked read repeats this tenant fence for commit.
    const [sandbox] = await db.select({ id: sandboxes.id }).from(sandboxes).where(and(
      eq(sandboxes.id, body.sandbox_id), orgScope(auth, sandboxes), isNull(sandboxes.deletedAt),
    )).limit(1);
    if (!sandbox) return c.json({ error: 'sandbox not found' }, 404);
    const host = await gitHostForSandbox(auth.orgId, sandbox.id, gate.fingerprint);
    if (!host) return c.json({ error: 'sandbox host does not advertise the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
    const workspaceId = stableGitId('jfgw', volume.orgId, 'git_workspace_create', key);
    const attachmentId = stableGitId('vatt', volume.orgId, 'git_workspace_create', key);
    const internalProjectId = juicefsGitInternalProjectId(volume.orgId, body.project_id);
    if (body.branch === 'main') return c.json({ error: 'workspace branch must not be the project default branch' }, 400);
    const branch = body.branch ?? `git_${workspaceId.slice(-20)}`;
    const who = actor(auth);
    const limits = juicefsVolumeLimits(volume.orgId);
    const requestedProjectQuotaBytes = limits.juicefsGitProjectMaxSizeGiB * 1024 ** 3;
    const requestedProjectInodes = limits.juicefsGitProjectMaxInodes;
    if (!Number.isSafeInteger(requestedProjectQuotaBytes) || requestedProjectQuotaBytes <= 0 || requestedProjectInodes <= 0) {
      return c.json({ error: 'Git project hard quota is not configured for this organization', code: 'juicefs_git_project_quota_disabled' }, 409);
    }
    let result: typeof juicefsVolumeOperations.$inferSelect | undefined;
    try {
      await db.transaction(async (tx) => {
        // Keep the lock order identical to normal JuiceFS attachment
        // admission: org limit fence, then volume/sandbox rows.  A Git
        // worktree is an RW JuiceFS attachment, never an exception to the
        // zero-disabled, per-volume writer, or per-sandbox mount ceilings.
        await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
        // The volume lock serializes workspace create retries before a second
        // exported attachment/worktree identity can be minted.  The comparison
        // fails closed on a conflicting replay rather than returning the old
        // operation solely because its idempotency key matched.
        const priorOperation = await gitReplayOperation(tx, volume.orgId, 'git_workspace_create', key, clientRequest);
        if (priorOperation) { result = priorOperation; return; }
        const [lockedVolume] = await tx.select().from(volumes).where(and(eq(volumes.id, volume.id), eq(volumes.orgId, volume.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
        if (!lockedVolume || lockedVolume.state !== 'available' || lockedVolume.writeLocked || lockedVolume.snapshottingAt || lockedVolume.deletionStartedAt || lockedVolume.juicefsResizeOperationId) throw new Error('volume_write_locked');
        const [ownedSandbox] = await tx.select({ id: sandboxes.id, hostId: sandboxes.hostId }).from(sandboxes)
          .where(and(eq(sandboxes.id, body.sandbox_id), orgScope(auth, sandboxes), eq(sandboxes.hostId, host.id), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt))).limit(1).for('update');
        if (!ownedSandbox) throw new Error('sandbox_not_available');
        await assertJuicefsAttachLimitsInTransaction(tx, {
          orgId: volume.orgId, volumeId: volume.id, sandboxId: ownedSandbox.id, mode: 'rw',
          mountPath: body.mount_path,
        });
        if (await sandboxVolumeMountPathCollision(tx, ownedSandbox.id, body.mount_path)) {
          throw new JuicefsVolumeLimitError('juicefs_mount_path_collision', 'mount path is already attached on this sandbox');
        }
        // Serialize project count/aggregate reservation.  A project bare repo
        // lives below /system, outside every volume quota, so this transaction
        // is the separate admission boundary that prevents two simultaneous
        // creates from exceeding the declared Git capacity.
        // Project keys are tenant-local. Lock the derived internal identity so
        // same-key creates in different orgs neither serialize nor collide,
        // while same-org retries remain one atomic admission.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`juicefs-git-project:${volume.orgId}:${body.project_id}`}))`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`juicefs-git-projects:${volume.orgId}`}))`);
        // `id` is an opaque host namespace identity. Look up public keys
        // through their org scope so an additive migration can rewrite legacy
        // caller-controlled IDs without changing the public API.
        const existingProject = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.projectKey, body.project_id), eq(juicefsGitProjects.orgId, volume.orgId))).limit(1).for('update');
        if (!existingProject[0]) {
          const [admission] = await tx.select({
            count: sql<number>`count(*)::int`,
            // A bigint sum arrives as a string, so it has to be made a number
            // before it is added to anything: `+` on a string is concatenation,
            // and the concatenated digits always exceed the aggregate ceiling.
            // Left as text this refuses every org that already owns one Git
            // project, whatever its real capacity.
            quotaBytes: sql<number>`coalesce(sum(${juicefsGitProjects.quotaBytes}), 0)::bigint`,
          }).from(juicefsGitProjects).where(and(eq(juicefsGitProjects.orgId, volume.orgId), isNull(juicefsGitProjects.deletedAt)));
          const maxAggregate = limits.juicefsGitProjectMaxTotalGiB * 1024 ** 3;
          const reservedQuotaBytes = Number(admission?.quotaBytes ?? Number.NaN);
          if (!admission || !Number.isSafeInteger(reservedQuotaBytes) || admission.count >= limits.juicefsGitProjectMaxCount
            || reservedQuotaBytes + requestedProjectQuotaBytes > maxAggregate) throw new Error('project_quota_exhausted');
          await tx.insert(juicefsGitProjects).values({
            id: internalProjectId, orgId: volume.orgId, projectKey: body.project_id, defaultBranch: 'main', quotaBytes: requestedProjectQuotaBytes,
            inodeQuota: requestedProjectInodes, state: 'creating',
          });
        }
        let [project] = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.projectKey, body.project_id), eq(juicefsGitProjects.orgId, volume.orgId))).limit(1).for('update');
        if (!project || project.deletedAt) throw new Error('project_not_found');
        // The first workspace's durable create operation is the project
        // bootstrap lease. Do not let a second host concurrently initialize
        // the same canonical bare directory while its org marker/default ref
        // is still being established. The caller can replay the first create
        // operation; later workspaces become admissible only after its exact
        // host receipt marks the project ready.
        const [liveWorkspace] = await tx.select({ id: juicefsGitWorkspaces.id }).from(juicefsGitWorkspaces).where(and(
          eq(juicefsGitWorkspaces.projectId, project.id), eq(juicefsGitWorkspaces.orgId, project.orgId), isNull(juicefsGitWorkspaces.deletedAt),
        )).limit(1).for('update');
        // A terminal first-workspace failure is safe to retry only after its
        // failed workspace has been explicitly detached and purged. This
        // avoids both an `initializing` quota leak and a silent second bare
        // repository initializer while a partial guest export still exists.
        let retriedFailedProject = false;
        if (existingProject[0] && project.state === 'failed' && !liveWorkspace) {
          const [retried] = await tx.update(juicefsGitProjects).set({
            state: 'creating', defaultCommit: null, updatedAt: new Date(),
          }).where(and(eq(juicefsGitProjects.id, project.id), eq(juicefsGitProjects.orgId, project.orgId), eq(juicefsGitProjects.state, 'failed'))).returning();
          if (!retried) throw new Error('project_initializing');
          project = retried;
          retriedFailedProject = true;
        }
        if (existingProject[0] && project.state !== 'ready' && !retriedFailedProject) throw new Error('project_initializing');
        const request = { workspaceId, attachmentId, projectId: project.id, projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota, volumeId: volume.id, sandboxId: body.sandbox_id, branch, baseCommit: body.base_commit ?? null, actorId: who.id, workspaceGeneration: juicefsGitWireGeneration(1), clientRequest };
        await tx.insert(volumeAttachments).values({ id: attachmentId, volumeId: volume.id, sandboxId: body.sandbox_id, hostId: host.id, mountPath: body.mount_path, subpath: `workspaces/${workspaceId}`, mode: 'rw', driver: 'juicefs', state: 'pending' });
        await tx.insert(juicefsGitWorkspaces).values({ id: workspaceId, orgId: volume.orgId, projectId: project.id, volumeId: volume.id, attachmentId, sandboxId: body.sandbox_id, branch, baseCommit: request.baseCommit, state: 'creating', hostId: host.id, generation: 1 });
        const created = await getOrCreateJuicefsOperation(tx, { orgId: volume.orgId, kind: 'git_workspace_create', idempotencyKey: key, request, volumeId: volume.id, hostId: host.id, gitWorkspaceId: workspaceId, gitProjectId: project.id });
        await tx.update(juicefsGitWorkspaces).set({ lastOperationId: created.row.id }).where(eq(juicefsGitWorkspaces.id, workspaceId));
        // The sandbox must first receive exactly this workspace subpath. The
        // normal desired-attachment reconciler performs that proof; only then
        // does dispatchPendingJuicefsGitWorkspaceCreates construct the hidden
        // Git state. This prevents a ready Git workspace with no guest export.
        result = created.row;
      });
    } catch (error) {
      if ((error as Error).message === 'sandbox_not_available' || (error as Error).message === 'project_not_found') return c.json({ error: 'Git workspace target not found' }, 404);
      if ((error as Error).message === 'project_initializing') return c.json({ error: 'Git project bootstrap is still in progress', code: 'juicefs_git_project_initializing' }, 409);
      if ((error as Error).message === 'project_quota_exhausted') return c.json({ error: 'Git project quota or aggregate capacity limit reached', code: 'juicefs_git_project_quota_exhausted' }, 409);
      if ((error as Error).message === 'volume_write_locked') return c.json({ error: 'volume is checkpointing, locked, or unavailable for Git mutation' }, 409);
      const conflict = gitConflictResponse(c, error); if (conflict) return conflict;
      const response = operationError(c, error); if (response) return response; throw error;
    }
    if (!result) throw new Error('Git workspace operation was not persisted');
    // Dispatch this workspace's own attachment now. The public attach route
    // publishes its host command inside its admission transaction; leaving a
    // Git worktree's attachment to the next reconciler pass adds a whole cycle
    // of latency to every create before anything reaches a host. This is the
    // same dispatcher the reconciler runs, narrowed to the attachment just
    // admitted, so the reconciler stays the recovery path if this never runs.
    try { await dispatchPendingJuicefsAttachments(1, attachmentId); }
    catch (error) { console.warn(`[juicefs-git] workspace ${workspaceId} attachment dispatch deferred to the reconciler: ${(error as Error).message}`); }
    await audit(c, 'juicefs_git.workspace_create', { resourceType: 'juicefs_git_workspace', resourceId: result.gitWorkspaceId, metadata: { operation_id: result.id, project_id: body.project_id, volume_id: volume.id } });
    return c.json({ workspace_id: result.gitWorkspaceId, operation: publicOperation(result) }, result.state === 'succeeded' ? 200 : 202);
  })

  .get('/git-workspaces/:id', async (c) => {
    const auth = c.get('auth');
    const [row] = await db.select({ workspace: juicefsGitWorkspaces, project: juicefsGitProjects }).from(juicefsGitWorkspaces)
      .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
      .where(and(eq(juicefsGitWorkspaces.id, c.req.param('id')), orgScope(auth, juicefsGitWorkspaces))).limit(1);
    if (!row || !juicefsGitWorkspacesEnabled(row.workspace.orgId, auth.role === 'admin')) return c.json({ error: 'Git workspace not found' }, 404);
    return c.json(publicWorkspace(row.workspace, row.project.projectKey));
  })

  .get('/git-workspaces/:id/:mode{status|diff|log|branches}', async (c) => {
    const auth = c.get('auth'); const mode = c.req.param('mode');
    const [workspace] = await db.select({ workspace: juicefsGitWorkspaces, volume: volumes, project: juicefsGitProjects }).from(juicefsGitWorkspaces)
      .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
      .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
      .where(and(eq(juicefsGitWorkspaces.id, c.req.param('id')), orgScope(auth, juicefsGitWorkspaces))).limit(1);
    if (!workspace || !juicefsGitWorkspacesEnabled(workspace.workspace.orgId, auth.role === 'admin') || workspace.workspace.state === 'deleted') return c.json({ error: 'Git workspace not found' }, 404);
    const gate = await gitFeature(workspace.volume, auth); if (gate instanceof Response) return gate;
    // status/diff execute against a live independently-exported worktree.
    // Branch and log inspection instead reads the hidden canonical bare repo,
    // so retained workspaces remain visible after their sandbox is gone.
    const host = mode === 'status' || mode === 'diff'
      ? await gitHostForSandbox(workspace.workspace.orgId, workspace.workspace.sandboxId, gate.fingerprint)
      : await anyGitHost(gate.fingerprint);
    if (!host) return c.json({ error: 'workspace host does not advertise the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
    const commandId = await db.transaction(async (tx) => enqueueHostCommand({ hostId: host.id, sandboxId: null, op: `volume.juicefs_git_${mode}`, payload: {
      workspaceId: workspace.workspace.id, projectId: workspace.workspace.projectId, organizationId: workspace.workspace.orgId,
      projectQuotaBytes: workspace.project.quotaBytes, projectInodeQuota: workspace.project.inodeQuota,
      volumeId: workspace.workspace.volumeId, sandboxId: workspace.workspace.sandboxId, branch: workspace.workspace.branch,
      expectedHead: workspace.workspace.headCommit, actorId: actor(auth).id, namespaceFingerprint: gate.fingerprint, operationId: `jfgread_${ulid()}`,
    } }, tx));
    wakeHost(host.id);
    // Read-only operations are intentionally not lifecycle operations; bounded
    // command wait avoids holding a stale host lease and never changes state.
    const deadline = Date.now() + 12_000;
    let command: any;
    while (Date.now() < deadline) { [command] = await db.select().from(hostCommands).where(eq(hostCommands.id, commandId)).limit(1); if (command?.status === 'done' || command?.status === 'failed') break; await Bun.sleep(75); }
    // A host-command id is an internal queue implementation detail, not a
    // public polling token. Read requests have no durable client operation,
    // so expose a bounded unavailable response instead of a misleading 202
    // that a caller cannot safely poll or replay.
    if (!command || command.status !== 'done') return c.json({ error: 'Git workspace read did not complete within the bounded host wait' }, 503);
    const safe = safeGitRead(command.result, workspace.workspace.id, mode);
    if (!safe) return c.json({ error: 'Git workspace read failed' }, 503);
    return c.json(safe);
  });

/** Reconcile the hidden canonical bare repository's hard-quota usage. This
 * is an explicit, idempotent read-only lifecycle operation: the host may
 * verify an existing quota but never creates a repository or changes a quota
 * here. Project facts are recorded in the separate Git evidence stream, not
 * in a volume sample. */
juicefsGitWorkspacesRoute
  .post('/git-projects/:projectId/usage/reconcile', async (c) => {
    const auth = c.get('auth');
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const publicProjectKey = c.req.param('projectId');
    // Use the org-scoped public key, never the opaque bare-repo identity, as
    // the stable caller request. A retry must recover before project state,
    // feature gates, or host capability change.
    const clientRequest = { projectKey: publicProjectKey };
    const earlyReplay = await db.transaction((tx) => gitReplayOperation(tx, auth.orgId, 'git_project_usage', key, clientRequest));
    if (earlyReplay) return c.json({ project_id: publicProjectKey, operation: publicOperation(earlyReplay) }, earlyReplay.state === 'succeeded' ? 200 : 202);
    const [project] = await db.select().from(juicefsGitProjects).where(projectPublicScope(auth, publicProjectKey)).limit(1);
    if (!project || !juicefsGitWorkspacesEnabled(project.orgId, auth.role === 'admin')) return c.json({ error: 'Git project not found' }, 404);
    const fingerprint = await readyJuicefsConfigFingerprint();
    if (!fingerprint) return c.json({ error: 'no verified Development JuiceFS namespace is ready' }, 503);
    const selectedHost = await anyGitHost(fingerprint);
    if (!selectedHost) return c.json({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
    const who = actor(auth);
    let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    try {
      await db.transaction(async (tx) => {
        // Root-loss recovery takes its global epoch, then all affected org
        // advisory locks, then project/resource rows. Keep public admission on
        // the same org-before-project edge: a replay may lock its operation,
        // but only after it owns the org fence.
        await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
        // Serialise all first/retry observations by project. This is a
        // stronger ordering fence than host completion time, which may arrive
        // late after a process restart.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-git-project-usage:' + project.id}, 0))`);
        const [locked] = await tx.select().from(juicefsGitProjects).where(and(
          eq(juicefsGitProjects.id, project.id), eq(juicefsGitProjects.orgId, auth.orgId), isNull(juicefsGitProjects.deletedAt),
        )).limit(1).for('update');
        if (!locked || locked.state !== 'ready') throw new Error('project_not_ready');
        const replay = await gitReplayOperation(tx, locked.orgId, 'git_project_usage', key, clientRequest);
        if (replay) { operation = replay; return; }
        if (locked.usageOperationId) {
          const [active] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, locked.usageOperationId)).limit(1).for('update');
          if (active && ['pending', 'dispatched', 'uncertain'].includes(active.state)) throw new Error('project_usage_in_progress');
          // A terminal operation must normally clear this field in the same
          // receipt transaction. Recover a rolling-binary residue only after
          // proving it terminal; never overwrite a live fence.
          await tx.update(juicefsGitProjects).set({ usageOperationId: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, locked.id), eq(juicefsGitProjects.usageOperationId, locked.usageOperationId)));
        }
        const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, selectedHost.id), eq(hosts.state, 'ready'),
          sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint))).limit(1).for('update');
        if (!host || !hostSupportsJuicefsGit(host, fingerprint)) throw new Error('git_host_incompatible');
        const expected = {
          clientRequest,
          projectId: locked.id,
          projectQuotaBytes: locked.quotaBytes,
          projectInodeQuota: locked.inodeQuota,
        };
        const created = await getOrCreateJuicefsOperation(tx, {
          orgId: locked.orgId, kind: 'git_project_usage', idempotencyKey: key,
          request: clientRequest, expected, hostId: host.id, gitProjectId: locked.id,
        });
        if (!created.created) { operation = created.row; return; }
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_project_usage', payload: {
          operationId: created.row.id,
          projectId: locked.id,
          organizationId: locked.orgId,
          actorId: who.id,
          projectQuotaBytes: locked.quotaBytes,
          projectInodeQuota: locked.inodeQuota,
          namespaceFingerprint: fingerprint,
        } }, tx);
        const [dispatched] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning();
        if (!dispatched) throw new Error('project_usage_dispatch_lost');
        await tx.update(juicefsGitProjects).set({ usageOperationId: created.row.id, updatedAt: new Date() })
          .where(and(eq(juicefsGitProjects.id, locked.id), eq(juicefsGitProjects.orgId, locked.orgId), isNull(juicefsGitProjects.usageOperationId)));
        operation = dispatched;
      });
    } catch (error) {
      if ((error as Error).message === 'project_not_ready') return c.json({ error: 'Git project is not ready for usage reconciliation' }, 409);
      if ((error as Error).message === 'project_usage_in_progress') return c.json({ error: 'Git project usage reconciliation is already in progress', code: 'juicefs_git_usage_in_progress' }, 409);
      if ((error as Error).message === 'git_host_incompatible') return c.json({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
      const response = operationError(c, error); if (response) return response;
      throw error;
    }
    if (!operation) throw new Error('Git project usage operation was not persisted');
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(c, 'juicefs_git.project_usage_reconcile', {
      resourceType: 'juicefs_git_project', resourceId: project.id,
      metadata: { operation_id: operation.id, mode: 'observe' },
    });
    // A lost response must replay byte-for-byte the public receipt shape.
    // The source project can transition while the host usage command runs, so
    // do not make its mutable projection part of this durable admission
    // response; clients poll the operation and then GET the project.
    return c.json({ project_id: publicProjectKey, operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  })
  // Delete is intentionally a cleanup surface, not an admission surface.
  // It remains available after the Git/volume creation flags are disabled so
  // an organization can tear down an already-created hidden bare repository.
  // The exact caller key is replayed before a tombstone/host/gate lookup.
  .delete('/git-projects/:projectId', async (c) => {
    const auth = c.get('auth');
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const projectKey = c.req.param('projectId');
    const clientRequest = { projectKey };
    const earlyReplay = await replayGitOrgRoute(auth, 'git_project_delete', key, clientRequest);
    if (earlyReplay) return c.json({ project_id: projectKey, operation: publicOperation(earlyReplay) }, earlyReplay.state === 'succeeded' ? 200 : 202);

    // This lookup deliberately includes only live project rows. A tombstoned
    // row is still replayable via the branch above, but a different key must
    // not resurrect or purge it a second time.
    const [project] = await db.select().from(juicefsGitProjects).where(and(
      eq(juicefsGitProjects.projectKey, projectKey), orgScope(auth, juicefsGitProjects), isNull(juicefsGitProjects.deletedAt),
    )).limit(1);
    if (!project) return c.json({ error: 'Git project not found' }, 404);
    const fingerprint = await readyJuicefsConfigFingerprint();
    if (!fingerprint) return c.json({ error: 'no verified Development JuiceFS namespace is ready' }, 503);
    const selectedHost = await anyGitHost(fingerprint);
    if (!selectedHost) return c.json({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);

    let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    try {
      await db.transaction(async (tx) => {
        // Project-only operations still take the organization lifecycle lock
        // before their project/op rows. This is the same global order used by
        // workspace create/retention/completion and prevents a merge/delete
        // race from observing a half-released canonical repository.
        await lockJuicefsVolumeOrgInTransaction(tx, project.orgId);
        const prior = await gitReplayOperation(tx, project.orgId, 'git_project_delete', key, clientRequest);
        if (prior) { operation = prior; return; }
        const [locked] = await tx.select().from(juicefsGitProjects).where(and(
          eq(juicefsGitProjects.id, project.id), eq(juicefsGitProjects.orgId, project.orgId), isNull(juicefsGitProjects.deletedAt),
        )).limit(1).for('update');
        if (!locked || !['ready', 'conflicted', 'failed'].includes(locked.state)) throw new Error('project_not_deletable');
        const liveWorkspace = await tx.select({ id: juicefsGitWorkspaces.id }).from(juicefsGitWorkspaces).where(and(
          eq(juicefsGitWorkspaces.projectId, locked.id), eq(juicefsGitWorkspaces.orgId, locked.orgId), isNull(juicefsGitWorkspaces.deletedAt),
        )).limit(1).for('update');
        if (liveWorkspace[0]) throw new Error('project_workspaces_remain');
        // Usage and merge receipts can still touch the bare repository. Do
        // not delete while any admitted operation lacks terminal proof.
        const active = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
          eq(juicefsVolumeOperations.gitProjectId, locked.id),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
        )).limit(1).for('update');
        if (active[0]) throw new Error('project_operation_in_progress');
        const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, selectedHost.id), eq(hosts.state, 'ready'),
          sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint))).limit(1).for('update');
        if (!host || !hostSupportsJuicefsGit(host, fingerprint)) throw new Error('git_host_incompatible');
        const expected = { clientRequest, projectId: locked.id, projectQuotaBytes: locked.quotaBytes, projectInodeQuota: locked.inodeQuota };
        const created = await getOrCreateJuicefsOperation(tx, {
          orgId: locked.orgId, kind: 'git_project_delete', idempotencyKey: key, request: clientRequest, expected,
          hostId: host.id, gitProjectId: locked.id,
        });
        if (!created.created) { operation = created.row; return; }
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_project_delete', payload: {
          operationId: created.row.id, projectId: locked.id, organizationId: locked.orgId,
          projectQuotaBytes: locked.quotaBytes, projectInodeQuota: locked.inodeQuota, namespaceFingerprint: fingerprint,
        } }, tx);
        const [dispatched] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning();
        if (!dispatched) throw new Error('project_delete_dispatch_lost');
        await tx.update(juicefsGitProjects).set({ state: 'deleting', usageOperationId: null, updatedAt: new Date() })
          .where(and(eq(juicefsGitProjects.id, locked.id), eq(juicefsGitProjects.orgId, locked.orgId), isNull(juicefsGitProjects.deletedAt)));
        operation = dispatched;
      });
    } catch (error) {
      if ((error as Error).message === 'project_not_deletable') return c.json({ error: 'Git project is not ready for deletion' }, 409);
      if ((error as Error).message === 'project_workspaces_remain') return c.json({ error: 'delete or purge all Git workspaces before deleting the project', code: 'juicefs_git_project_workspaces_remain' }, 409);
      if ((error as Error).message === 'project_operation_in_progress') return c.json({ error: 'a Git project operation is still in progress', code: 'juicefs_git_project_operation_in_progress' }, 409);
      if ((error as Error).message === 'git_host_incompatible') return c.json({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
      const response = operationError(c, error); if (response) return response;
      throw error;
    }
    if (!operation) throw new Error('Git project delete operation was not persisted');
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(c, 'juicefs_git.project_delete', {
      resourceType: 'juicefs_git_project', resourceId: project.id,
      metadata: { operation_id: operation.id, cleanup: true },
    });
    return c.json({ project_id: projectKey, operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  });

async function workspaceForLiveWorktree(auth: AuthCtx, workspaceId: string) {
  const [row] = await db.select({ workspace: juicefsGitWorkspaces, volume: volumes, project: juicefsGitProjects }).from(juicefsGitWorkspaces)
    .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
    .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
    .where(and(eq(juicefsGitWorkspaces.id, workspaceId), orgScope(auth, juicefsGitWorkspaces))).limit(1);
  if (!row || row.workspace.deletedAt || !juicefsGitWorkspacesEnabled(row.workspace.orgId, auth.role === 'admin')) return null;
  const gate = await gitFeature(row.volume, auth); if (gate instanceof Response) return { response: gate } as const;
  const host = await gitHostForSandbox(row.workspace.orgId, row.workspace.sandboxId, gate.fingerprint);
  if (!host) return { response: new Response(JSON.stringify({ error: 'workspace host does not advertise the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }), { status: 503, headers: { 'content-type': 'application/json' } }) } as const;
  return { workspace: row.workspace, volume: row.volume, project: row.project, host, fingerprint: gate.fingerprint } as const;
}

// Canonical-bare operations must not depend on the source sandbox remaining
// alive. This lets retention/deletion and project inspection survive sandbox
// deletion without remounting a guest workspace on another host.
async function workspaceForBareOperation(auth: AuthCtx, workspaceId: string) {
  const [row] = await db.select({ workspace: juicefsGitWorkspaces, volume: volumes, project: juicefsGitProjects }).from(juicefsGitWorkspaces)
    .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
    .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
    .where(and(eq(juicefsGitWorkspaces.id, workspaceId), orgScope(auth, juicefsGitWorkspaces))).limit(1);
  if (!row || row.workspace.deletedAt || !juicefsGitWorkspacesEnabled(row.workspace.orgId, auth.role === 'admin')) return null;
  const gate = await gitFeature(row.volume, auth); if (gate instanceof Response) return { response: gate } as const;
  const host = await anyGitHost(gate.fingerprint);
  if (!host) return { response: new Response(JSON.stringify({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }), { status: 503, headers: { 'content-type': 'application/json' } }) } as const;
  return { workspace: row.workspace, volume: row.volume, project: row.project, host, fingerprint: gate.fingerprint } as const;
}

juicefsGitWorkspacesRoute
  .get('/git-projects/:projectId/workspaces', async (c) => {
    const auth = c.get('auth');
    const [project] = await db.select().from(juicefsGitProjects).where(projectPublicScope(auth, c.req.param('projectId'))).limit(1);
    if (!project || !juicefsGitWorkspacesEnabled(project.orgId, auth.role === 'admin')) return c.json({ error: 'Git project not found' }, 404);
    const rows = await db.select().from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.projectId, project.id), eq(juicefsGitWorkspaces.orgId, project.orgId))).orderBy(desc(juicefsGitWorkspaces.updatedAt)).limit(200);
    return c.json(rows.map((row) => publicWorkspace(row, project.projectKey)));
  })
  .get('/git-workspaces/:id/checkpoints', async (c) => {
    const auth = c.get('auth');
    const [workspace] = await db.select().from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.id, c.req.param('id')), orgScope(auth, juicefsGitWorkspaces))).limit(1);
    if (!workspace || !juicefsGitWorkspacesEnabled(workspace.orgId, auth.role === 'admin')) return c.json({ error: 'Git workspace not found' }, 404);
    const rows = await db.select({ id: juicefsGitCheckpoints.id, branch: juicefsGitCheckpoints.branch, commit: juicefsGitCheckpoints.commit, tree: juicefsGitCheckpoints.tree, message: juicefsGitCheckpoints.message, state: juicefsGitCheckpoints.state, createdAt: juicefsGitCheckpoints.createdAt, completedAt: juicefsGitCheckpoints.completedAt, restoredAt: juicefsGitCheckpoints.restoredAt })
      .from(juicefsGitCheckpoints).where(and(eq(juicefsGitCheckpoints.workspaceId, workspace.id), eq(juicefsGitCheckpoints.orgId, workspace.orgId), isNull(juicefsGitCheckpoints.deletedAt))).orderBy(desc(juicefsGitCheckpoints.createdAt)).limit(200);
    return c.json(rows.map((row) => ({ id: row.id, branch: row.branch, commit: row.commit, tree: row.tree, message: row.message, state: row.state, created_at: row.createdAt, completed_at: row.completedAt, restored_at: row.restoredAt })));
  })
  .get('/git-projects/:projectId/merges', async (c) => {
    const auth = c.get('auth');
    const [project] = await db.select().from(juicefsGitProjects).where(projectPublicScope(auth, c.req.param('projectId'))).limit(1);
    if (!project || !juicefsGitWorkspacesEnabled(project.orgId, auth.role === 'admin')) return c.json({ error: 'Git project not found' }, 404);
    const rows = await db.select({ id: juicefsGitMerges.id, sourceBranch: juicefsGitMerges.sourceBranch, targetBranch: juicefsGitMerges.targetBranch, commit: juicefsGitMerges.commit, tree: juicefsGitMerges.tree, state: juicefsGitMerges.state, conflictCode: juicefsGitMerges.conflictCode, createdAt: juicefsGitMerges.createdAt, completedAt: juicefsGitMerges.completedAt })
      .from(juicefsGitMerges).where(and(eq(juicefsGitMerges.projectId, project.id), eq(juicefsGitMerges.orgId, project.orgId))).orderBy(desc(juicefsGitMerges.createdAt)).limit(200);
    return c.json(rows.map((row) => ({ id: row.id, source_branch: row.sourceBranch, target_branch: row.targetBranch, commit: row.commit, tree: row.tree, state: row.state, conflict_code: row.conflictCode, created_at: row.createdAt, completed_at: row.completedAt })));
  })
  .post('/git-workspaces/:id/checkpoints', async (c) => {
    const auth = c.get('auth'); const body = Checkpoint.parse(await c.req.json());
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const routeWorkspaceId = c.req.param('id');
    const replayRequest = { workspaceId: routeWorkspaceId, expectedHead: body.expected_head ?? null, message: body.message };
    const existing = await replayGitWorkspaceRoute(auth, routeWorkspaceId, 'git_checkpoint', key, replayRequest);
    if (existing) return c.json({ checkpoint_id: stableGitId('jfgcp', auth.orgId, 'git_checkpoint', key), operation: publicOperation(existing) }, existing.state === 'succeeded' ? 200 : 202);
    const target = await workspaceForLiveWorktree(auth, routeWorkspaceId);
    if (!target) return c.json({ error: 'Git workspace not found' }, 404);
    if ('response' in target) return target.response;
    const checkpointId = stableGitId('jfgcp', auth.orgId, 'git_checkpoint', key); const who = actor(auth); let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    const clientRequest = { workspaceId: target.workspace.id, expectedHead: body.expected_head ?? null, message: body.message };
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
        const [lockedVolume] = await tx.select().from(volumes).where(and(eq(volumes.id, target.volume.id), eq(volumes.orgId, target.workspace.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
        if (!lockedVolume || lockedVolume.writeLocked || lockedVolume.snapshottingAt || lockedVolume.state !== 'available') throw new Error('volume_write_locked');
        const [attachment] = target.workspace.attachmentId
          ? await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, target.workspace.attachmentId)).limit(1).for('update')
          : [null];
        const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.id, target.workspace.id), eq(juicefsGitWorkspaces.orgId, auth.orgId))).limit(1).for('update');
        if (!workspace || !attachment || attachment.volumeId !== lockedVolume.id || attachment.id !== workspace.attachmentId) throw new Error('workspace_not_ready');
        const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_checkpoint', key, clientRequest);
        if (priorOperation) { operation = priorOperation; return; }
        if (!['ready', 'conflicted'].includes(workspace.state) || workspace.generation !== target.workspace.generation) throw new Error('workspace_not_ready');
        const request = { workspaceId: workspace.id, projectId: workspace.projectId, projectQuotaBytes: target.project.quotaBytes, projectInodeQuota: target.project.inodeQuota, volumeId: workspace.volumeId, sandboxId: workspace.sandboxId, branch: workspace.branch, checkpointId, expectedHead: body.expected_head ?? workspace.headCommit ?? null, actorId: who.id, message: body.message, workspaceGeneration: juicefsGitWireGeneration(workspace.generation), clientRequest };
        const created = await getOrCreateJuicefsOperation(tx, { orgId: workspace.orgId, kind: 'git_checkpoint', idempotencyKey: key, request, volumeId: workspace.volumeId, hostId: target.host.id, gitWorkspaceId: workspace.id, gitProjectId: workspace.projectId });
        if (!created.created) { operation = created.row; return; }
        await tx.insert(juicefsGitCheckpoints).values({ id: checkpointId, orgId: workspace.orgId, projectId: workspace.projectId, workspaceId: workspace.id, operationId: created.row.id, branch: workspace.branch, message: body.message, actorUserId: who.userId, actorType: who.type, state: 'creating' });
        const commandId = await enqueueHostCommand({ hostId: target.host.id, sandboxId: null, op: 'volume.juicefs_git_checkpoint', payload: { ...request, organizationId: workspace.orgId, namespaceFingerprint: target.fingerprint, operationId: created.row.id } }, tx);
        const [op] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, created.row.id)).returning();
        await tx.update(juicefsGitWorkspaces).set({ state: 'checkpointing', lastOperationId: created.row.id, lastError: null, updatedAt: new Date() }).where(and(eq(juicefsGitWorkspaces.id, workspace.id), eq(juicefsGitWorkspaces.generation, workspace.generation)));
        operation = op!;
      });
    } catch (error) {
      if ((error as Error).message === 'workspace_not_ready' || (error as Error).message === 'volume_write_locked') return c.json({ error: 'Git workspace volume is not ready for checkpoint' }, 409);
      const response = operationError(c, error); if (response) return response; throw error;
    }
    if (!operation) throw new Error('Git checkpoint operation was not persisted');
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(c, 'juicefs_git.checkpoint_create', { resourceType: 'juicefs_git_workspace', resourceId: target.workspace.id, metadata: { operation_id: operation.id, checkpoint_id: operation.snapshotId ?? checkpointId, project_id: target.workspace.projectId } });
    return c.json({ checkpoint_id: checkpointId, operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  })

  .post('/git-workspaces/:id/restore', async (c) => {
    const auth = c.get('auth'); const body = Restore.parse(await c.req.json());
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const routeWorkspaceId = c.req.param('id');
    const replayRequest = { workspaceId: routeWorkspaceId, checkpointId: body.checkpoint_id, expectedHead: body.expected_head ?? null };
    const existing = await replayGitWorkspaceRoute(auth, routeWorkspaceId, 'git_restore', key, replayRequest);
    if (existing) return c.json({ checkpoint_id: body.checkpoint_id, operation: publicOperation(existing) }, existing.state === 'succeeded' ? 200 : 202);
    const target = await workspaceForLiveWorktree(auth, routeWorkspaceId);
    if (!target) return c.json({ error: 'Git workspace not found' }, 404);
    if ('response' in target) return target.response;
    const who = actor(auth); let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    const clientRequest = { workspaceId: target.workspace.id, checkpointId: body.checkpoint_id, expectedHead: body.expected_head ?? null };
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
        const [lockedVolume] = await tx.select().from(volumes).where(and(eq(volumes.id, target.volume.id), eq(volumes.orgId, target.workspace.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
        if (!lockedVolume || lockedVolume.writeLocked || lockedVolume.snapshottingAt || lockedVolume.state !== 'available') throw new Error('volume_write_locked');
        const [attachment] = target.workspace.attachmentId
          ? await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, target.workspace.attachmentId)).limit(1).for('update')
          : [null];
        const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.id, target.workspace.id), eq(juicefsGitWorkspaces.orgId, auth.orgId))).limit(1).for('update');
        if (!workspace || !attachment || attachment.volumeId !== lockedVolume.id || attachment.id !== workspace.attachmentId) throw new Error('checkpoint_not_found');
        const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_restore', key, clientRequest);
        if (priorOperation) { operation = priorOperation; return; }
        const [checkpoint] = await tx.select().from(juicefsGitCheckpoints).where(and(eq(juicefsGitCheckpoints.id, body.checkpoint_id), eq(juicefsGitCheckpoints.workspaceId, target.workspace.id), eq(juicefsGitCheckpoints.orgId, auth.orgId), eq(juicefsGitCheckpoints.state, 'ready'), isNull(juicefsGitCheckpoints.deletedAt))).limit(1).for('update');
        if (!checkpoint || !checkpoint.commit || !checkpoint.tree || !['ready', 'conflicted'].includes(workspace.state)) throw new Error('checkpoint_not_found');
        const request = { workspaceId: workspace.id, projectId: workspace.projectId, projectQuotaBytes: target.project.quotaBytes, projectInodeQuota: target.project.inodeQuota, volumeId: workspace.volumeId, sandboxId: workspace.sandboxId, branch: workspace.branch, checkpointId: checkpoint.id, commit: checkpoint.commit, tree: checkpoint.tree, expectedHead: body.expected_head ?? workspace.headCommit ?? null, actorId: who.id, workspaceGeneration: juicefsGitWireGeneration(workspace.generation), clientRequest };
        const created = await getOrCreateJuicefsOperation(tx, { orgId: workspace.orgId, kind: 'git_restore', idempotencyKey: key, request, volumeId: workspace.volumeId, hostId: target.host.id, gitWorkspaceId: workspace.id, gitProjectId: workspace.projectId });
        if (!created.created) { operation = created.row; return; }
        const commandId = await enqueueHostCommand({ hostId: target.host.id, sandboxId: null, op: 'volume.juicefs_git_restore', payload: { ...request, organizationId: workspace.orgId, namespaceFingerprint: target.fingerprint, operationId: created.row.id } }, tx);
        const [op] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, created.row.id)).returning();
        await tx.update(juicefsGitWorkspaces).set({ state: 'restoring', lastOperationId: created.row.id, lastError: null, updatedAt: new Date() }).where(eq(juicefsGitWorkspaces.id, workspace.id));
        operation = op!;
      });
    } catch (error) {
      if ((error as Error).message === 'checkpoint_not_found') return c.json({ error: 'Git checkpoint not found' }, 404);
      if ((error as Error).message === 'volume_write_locked') return c.json({ error: 'Git workspace volume is not ready for restore' }, 409);
      const response = operationError(c, error); if (response) return response; throw error;
    }
    if (!operation) throw new Error('Git restore operation was not persisted');
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(c, 'juicefs_git.restore', { resourceType: 'juicefs_git_workspace', resourceId: target.workspace.id, metadata: { operation_id: operation.id, checkpoint_id: body.checkpoint_id, project_id: target.workspace.projectId } });
    return c.json({ checkpoint_id: body.checkpoint_id, operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  })

  .delete('/git-workspaces/:id', async (c) => {
    const auth = c.get('auth'); const body = Remove.parse(await c.req.json().catch(() => ({})));
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const routeWorkspaceId = c.req.param('id'); const retentionDays = body.retention_days ?? 30;
    const replayRequest = { workspaceId: routeWorkspaceId, retentionDays };
    const existing = await replayGitWorkspaceRoute(auth, routeWorkspaceId, 'git_workspace_delete', key, replayRequest);
    if (existing) return c.json({ operation: publicOperation(existing) }, existing.state === 'succeeded' ? 200 : 202);
    const target = await workspaceForBareOperation(auth, routeWorkspaceId);
    if (!target) return c.json({ error: 'Git workspace not found' }, 404);
    if ('response' in target) return target.response;
    const who = actor(auth); const purge = retentionDays === 0; const retainUntil = purge ? null : new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000); let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    const clientRequest = { workspaceId: target.workspace.id, retentionDays };
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
        const [lockedVolume] = await tx.select().from(volumes).where(and(eq(volumes.id, target.volume.id), eq(volumes.orgId, target.workspace.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
        if (!lockedVolume || lockedVolume.writeLocked || lockedVolume.snapshottingAt || !['available', 'deleting'].includes(lockedVolume.state)) throw new Error('volume_write_locked');
        const [attachment] = target.workspace.attachmentId
          ? await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, target.workspace.attachmentId)).limit(1).for('update')
          : [null];
        const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.id, target.workspace.id), eq(juicefsGitWorkspaces.orgId, auth.orgId))).limit(1).for('update');
        if (!workspace || !attachment || attachment.volumeId !== lockedVolume.id || attachment.id !== workspace.attachmentId) throw new Error('workspace_not_ready');
        const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_workspace_delete', key, clientRequest);
        if (priorOperation) { operation = priorOperation; return; }
        // A terminal create/checkpoint/restore failure is not an immortal
        // branch reservation. It may only take this same detach-then-purge
        // path; the host still receives the exact workspace generation and
        // never infers that a failed worktree is absent.
        if (!['ready', 'conflicted', 'retained', 'failed'].includes(workspace.state)) throw new Error('workspace_not_ready');
        // Retention is control-plane authority.  Do not put a wall-clock
        // timestamp in the host operation identity: it would make a lost
        // response unreplayable, and the hidden host mapping needs only the
        // retained/deleted state, not the tenant's retention policy.
        const request = { workspaceId: workspace.id, projectId: workspace.projectId, projectQuotaBytes: target.project.quotaBytes, projectInodeQuota: target.project.inodeQuota, volumeId: workspace.volumeId, sandboxId: workspace.sandboxId, branch: workspace.branch, actorId: who.id, workspaceGeneration: juicefsGitWireGeneration(workspace.generation), purge, clientRequest };
        const created = await getOrCreateJuicefsOperation(tx, { orgId: workspace.orgId, kind: 'git_workspace_delete', idempotencyKey: key, request, volumeId: workspace.volumeId, hostId: target.host.id, gitWorkspaceId: workspace.id, gitProjectId: workspace.projectId });
        if (!created.created) { operation = created.row; return; }
        // First converge the exact guest attachment to detached. A Git
        // workspace is deliberately never deleted/retained while its private
        // work tree might still be exported to the sandbox. The reconciler
        // allocates a distinct durable JuiceFS detach operation, then sends
        // this stable Git operation to any compatible host.
        const [op] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, created.row.id)).limit(1);
        await tx.update(juicefsGitWorkspaces).set({ state: 'deleting', retentionUntil: retainUntil, lastOperationId: created.row.id, lastError: null, updatedAt: new Date() }).where(eq(juicefsGitWorkspaces.id, workspace.id));
        operation = op!;
      });
    } catch (error) {
      if ((error as Error).message === 'workspace_not_ready' || (error as Error).message === 'volume_write_locked') return c.json({ error: 'Git workspace is not ready for deletion' }, 409);
      const response = operationError(c, error); if (response) return response; throw error;
    }
    if (!operation) throw new Error('Git workspace delete operation was not persisted');
    // The desired delete is dispatched by the reconciler only after the exact
    // workspace attachment proves detached. Do not wake a host into a
    // host-side cleanup before that guest lifecycle fence exists.
    await audit(c, 'juicefs_git.workspace_delete', { resourceType: 'juicefs_git_workspace', resourceId: target.workspace.id, metadata: { operation_id: operation.id, project_id: target.workspace.projectId } });
    return c.json({ operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  })

  .post('/git-projects/:projectId/merge', async (c) => {
    const auth = c.get('auth'); const body = Merge.parse(await c.req.json());
    let key: string; try { key = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return operationError(c, error)!; }
    const publicProjectKey = c.req.param('projectId');
    const clientRequest = {
      projectKey: publicProjectKey, sourceBranch: body.source_branch, targetBranch: body.target_branch,
      expectedTarget: body.expected_target ?? null, message: body.message,
    };
    const earlyReplay = await replayGitOrgRoute(auth, 'git_merge', key, clientRequest);
    if (earlyReplay) {
      const expected = earlyReplay.expected && typeof earlyReplay.expected === 'object' && !Array.isArray(earlyReplay.expected)
        ? earlyReplay.expected as Record<string, unknown> : {};
      return c.json({ merge_id: typeof expected.mergeId === 'string' ? expected.mergeId : null, operation: publicOperation(earlyReplay) }, earlyReplay.state === 'succeeded' ? 200 : 202);
    }
    const [project] = await db.select().from(juicefsGitProjects).where(projectPublicScope(auth, c.req.param('projectId'))).limit(1);
    if (!project || !juicefsGitWorkspacesEnabled(project.orgId, auth.role === 'admin')) return c.json({ error: 'Git project not found' }, 404);
    const fingerprint = await readyJuicefsConfigFingerprint(); if (!fingerprint) return c.json({ error: 'no verified Development JuiceFS namespace is ready' }, 503);
    const host = await anyGitHost(fingerprint); if (!host) return c.json({ error: 'no fresh host advertises the required JuiceFS Git capability', code: 'juicefs_git_host_incompatible' }, 503);
    const who = actor(auth); const mergeId = stableGitId('jfgm', auth.orgId, 'git_merge', key); let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
    try {
      await db.transaction(async (tx) => {
        // Recovery takes epoch -> sorted org advisory locks -> project rows.
        // Take this exact org fence before the same-key replay probe, which
        // locks an operation row, and before the target project/merge lease.
        await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
        const priorOperation = await gitReplayOperation(tx, auth.orgId, 'git_merge', key, clientRequest);
        if (priorOperation) { operation = priorOperation; return; }
        const [locked] = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.id, project.id), eq(juicefsGitProjects.orgId, auth.orgId), isNull(juicefsGitProjects.deletedAt))).limit(1).for('update');
        if (!locked || !['ready', 'conflicted'].includes(locked.state)) throw new Error('project_not_ready');
        // A project row lock serializes ordinary requests in this CP process,
        // while the partial unique index is the durable cross-process lease.
        // Only one merge may advance a given target branch at once.  The
        // active operation owns the force-with-lease proof; a caller must poll
        // it rather than enqueue a competing host mutation.
        const activeTargetMerge = await tx.select({ id: juicefsGitMerges.id, operationId: juicefsGitMerges.operationId })
          .from(juicefsGitMerges)
          .where(and(eq(juicefsGitMerges.projectId, locked.id), eq(juicefsGitMerges.targetBranch, body.target_branch), eq(juicefsGitMerges.state, 'creating')))
          .limit(1)
          .for('update');
        if (activeTargetMerge[0]) throw new Error('git_merge_target_busy');
        // `defaultCommit` is a lease for the *default branch only*. Reusing it
        // for an arbitrary target produces a false force-with-lease conflict
        // (or, worse, a stale branch assertion). Non-default targets require
        // the caller to name the exact current target head explicitly.
        const expectedTarget = body.expected_target
          ?? (body.target_branch === locked.defaultBranch ? locked.defaultCommit : null);
        if (!expectedTarget) throw new Error('expected_target_required');
        const request = { projectId: locked.id, projectQuotaBytes: locked.quotaBytes, projectInodeQuota: locked.inodeQuota, sourceBranch: body.source_branch, targetBranch: body.target_branch, expectedTarget, actorId: who.id, message: body.message, mergeId, clientRequest };
        const created = await getOrCreateJuicefsOperation(tx, { orgId: locked.orgId, kind: 'git_merge', idempotencyKey: key, request, hostId: host.id, gitProjectId: locked.id });
        if (!created.created) { operation = created.row; return; }
        await tx.insert(juicefsGitMerges).values({ id: mergeId, orgId: locked.orgId, projectId: locked.id, operationId: created.row.id, sourceBranch: body.source_branch, targetBranch: body.target_branch, expectedTargetCommit: request.expectedTarget, actorUserId: who.userId, actorType: who.type, state: 'creating' });
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_merge', payload: { ...request, organizationId: locked.orgId, namespaceFingerprint: fingerprint, operationId: created.row.id } }, tx);
        const [op] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, created.row.id)).returning();
        operation = op!;
      });
    } catch (error) {
      if ((error as Error).message === 'project_not_ready') return c.json({ error: 'Git project is not ready for merge' }, 409);
      if ((error as Error).message === 'git_merge_target_busy') return c.json({ error: 'a merge for this project target branch is already in progress', code: 'juicefs_git_merge_target_busy' }, 409);
      if ((error as Error).message === 'expected_target_required') return c.json({ error: 'expected_target is required when merging into a non-default branch', code: 'git_expected_target_required' }, 409);
      const conflict = gitConflictResponse(c, error); if (conflict) return conflict;
      const response = operationError(c, error); if (response) return response; throw error;
    }
    if (!operation) throw new Error('Git merge operation was not persisted');
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(c, 'juicefs_git.project_merge', { resourceType: 'juicefs_git_project', resourceId: project.id, metadata: { operation_id: operation.id, merge_id: mergeId, source_branch: body.source_branch, target_branch: body.target_branch } });
    return c.json({ merge_id: mergeId, operation: publicOperation(operation) }, operation.state === 'succeeded' ? 200 : 202);
  });

// Git workspace creation has a hard ordering dependency on its dedicated
// JuiceFS attachment. This runs after desired attachment dispatch/reconciliation
// and is deliberately separate from the HTTP handler so a lost request or
// control-plane restart cannot expose a whole-volume fallback.
export async function dispatchPendingJuicefsGitWorkspaceCreates(limit = 25): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const rows = await db.select({ operation: juicefsVolumeOperations, workspace: juicefsGitWorkspaces, attachment: volumeAttachments, volume: volumes, host: hosts })
    .from(juicefsVolumeOperations)
    .innerJoin(juicefsGitWorkspaces, eq(juicefsGitWorkspaces.id, juicefsVolumeOperations.gitWorkspaceId))
    .innerJoin(volumeAttachments, eq(volumeAttachments.id, juicefsGitWorkspaces.attachmentId))
    .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
    .innerJoin(hosts, eq(hosts.id, juicefsVolumeOperations.hostId))
    .where(and(eq(juicefsVolumeOperations.kind, 'git_workspace_create'), eq(juicefsVolumeOperations.state, 'pending'),
      // Deliberately include attachment dependency failures/manual fences.
      // The transaction below promotes those to the public workspace parent;
      // filtering to `attached` here previously stranded a parent forever.
      eq(juicefsGitWorkspaces.state, 'creating'),
      eq(volumes.driver, 'juicefs'), eq(volumes.state, 'available'), isNull(volumes.deletedAt)))
    .limit(limit);
  let dispatched = 0;
  for (const row of rows) {
    const sent = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, row.workspace.orgId);
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, row.volume.id)).limit(1).for('update');
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment.id)).limit(1).for('update');
      const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(eq(juicefsGitWorkspaces.id, row.workspace.id)).limit(1).for('update');
      const [project] = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.id, row.workspace.projectId), eq(juicefsGitProjects.orgId, row.workspace.orgId))).limit(1).for('update');
      const [op] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, row.operation.id)).limit(1).for('update');
      if (!op || !workspace || !attachment || !volume || !project || volume.driver !== 'juicefs' || volume.deletedAt || op.state !== 'pending' || workspace.state !== 'creating') return false;
      if (attachment.state === 'failed') {
        await tx.update(juicefsGitWorkspaces).set({ state: 'failed', lastOperationId: op.id, lastError: 'workspace_attachment_failed', updatedAt: new Date() })
          .where(and(eq(juicefsGitWorkspaces.id, workspace.id), eq(juicefsGitWorkspaces.state, 'creating')));
        await tx.update(juicefsGitProjects).set({ state: 'failed', updatedAt: new Date() })
          .where(and(eq(juicefsGitProjects.id, project.id), eq(juicefsGitProjects.orgId, project.orgId), eq(juicefsGitProjects.state, 'creating')));
        await tx.update(juicefsVolumeOperations).set({ state: 'failed', error: 'workspace_attachment_failed', completedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
        return false;
      }
      const [manualAttach] = await tx.select({ manualRequiredAt: juicefsVolumeOperations.manualRequiredAt, manualResolution: juicefsVolumeOperations.manualResolution })
        .from(juicefsVolumeOperations)
        .where(and(eq(juicefsVolumeOperations.kind, 'attach'), eq(juicefsVolumeOperations.attachmentId, attachment.id), eq(juicefsVolumeOperations.state, 'uncertain'),
          sql`${juicefsVolumeOperations.manualRequiredAt} IS NOT NULL`, sql`${juicefsVolumeOperations.expected}->>'attachEpoch' = ${String(attachment.attachEpoch)}`))
        .orderBy(desc(juicefsVolumeOperations.updatedAt)).limit(1).for('update');
      if (manualAttach?.manualRequiredAt) {
        await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain', error: 'workspace attachment requires manual recovery',
          manualRequiredAt: manualAttach.manualRequiredAt, manualResolution: manualAttach.manualResolution,
          updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
        return false;
      }
      if (attachment.state !== 'attached' || attachment.detachedAt || !row.host || !hostSupportsJuicefsGit(row.host, fingerprint)
        || row.host.state !== 'ready' || !row.host.lastHeartbeat || row.host.lastHeartbeat < new Date(Date.now() - 60_000)
        || attachment.hostId !== row.host.id || workspace.hostId !== row.host.id || volume.storageConfigFingerprint !== fingerprint) return false;
      const request = op.expected as Record<string, unknown>;
      const commandId = await enqueueHostCommand({ hostId: op.hostId!, sandboxId: null, op: 'volume.juicefs_git_workspace_create', payload: {
        ...request, organizationId: op.orgId, namespaceFingerprint: fingerprint, operationId: op.id,
      } }, tx);
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
      return true;
    });
    if (sent) { dispatched++; wakeHost(row.host.id); }
  }
  return dispatched;
}

/** The delete parent advances only through these two receipt-proven phases.
 * `detachedAt` is required for cleanup, not rejected globally: the old guard
 * made a successfully detached worktree permanently impossible to retain or
 * purge. `detaching`/other states stay fenced until their exact detach receipt
 * converges. Kept pure so the lifecycle transition is testable independently
 * of a host command queue. */
export function juicefsGitWorkspaceDeletePhase(attachment: Pick<typeof volumeAttachments.$inferSelect, 'state' | 'detachedAt'>): 'detach' | 'cleanup' | null {
  if (attachment.state === 'attached' && !attachment.detachedAt) return 'detach';
  // A terminal failed *attach* stores detached_at to prevent an uncertain
  // guest export being retried. That is positive no-export evidence under the
  // host protocol, so its failed workspace may safely enter host-only purge.
  // A failed detach never sets detached_at and therefore remains fenced.
  if ((attachment.state === 'detached' || attachment.state === 'failed') && attachment.detachedAt) return 'cleanup';
  return null;
}

/**
 * A workspace delete has two durable phases: detach its *exact* guest export,
 * then retain or purge the host-only workspace state.  Keeping the phases as
 * separate operation IDs prevents a lost response after a successful guest
 * detach from being mistaken for a safe Git cleanup, and prevents a cleanup
 * command from running while the guest can still mutate its work tree.
 */
export async function dispatchPendingJuicefsGitWorkspaceDeletes(limit = 25): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const rows = await db.select({ operation: juicefsVolumeOperations, workspace: juicefsGitWorkspaces, attachment: volumeAttachments, volume: volumes, project: juicefsGitProjects })
    .from(juicefsVolumeOperations)
    .innerJoin(juicefsGitWorkspaces, eq(juicefsGitWorkspaces.id, juicefsVolumeOperations.gitWorkspaceId))
    .innerJoin(volumeAttachments, eq(volumeAttachments.id, juicefsGitWorkspaces.attachmentId))
    .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
    .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
    .where(and(eq(juicefsVolumeOperations.kind, 'git_workspace_delete'), eq(juicefsVolumeOperations.state, 'pending'),
      eq(juicefsGitWorkspaces.state, 'deleting'), eq(volumeAttachments.driver, 'juicefs'),
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt), isNull(juicefsGitProjects.deletedAt)))
    .limit(limit);
  let dispatched = 0;
  for (const row of rows) {
    const hostId = await db.transaction(async (tx) => {
      // Every mutator that can meet checkpointing acquires this exact order:
      // org advisory -> volume -> attachment -> workspace/project -> op.
      // Do not let a parent delete op hold an attachment while checkpoint owns
      // the volume and waits for that same attachment.
      await lockJuicefsVolumeOrgInTransaction(tx, row.workspace.orgId);
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, row.volume.id)).limit(1).for('update');
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment.id)).limit(1).for('update');
      const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(eq(juicefsGitWorkspaces.id, row.workspace.id)).limit(1).for('update');
      const [project] = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.id, row.project.id), eq(juicefsGitProjects.orgId, row.project.orgId))).limit(1).for('update');
      const [op] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, row.operation.id)).limit(1).for('update');
      if (!op || !workspace || !attachment || !volume || !project || op.state !== 'pending' || workspace.state !== 'deleting'
        || attachment.volumeId !== volume.id || workspace.attachmentId !== attachment.id
        || volume.driver !== 'juicefs' || volume.deletedAt || volume.storageConfigFingerprint !== fingerprint
        || volume.writeLocked || volume.snapshottingAt || project.deletedAt) return null;

      const expected = (op.expected && typeof op.expected === 'object' && !Array.isArray(op.expected) ? op.expected : {}) as Record<string, unknown>;
      const purge = expected.purge === true;
      // Inspect the exact child before deriving the attachment phase. A host
      // manual-required detach leaves the attachment in `detaching`, for
      // which there deliberately is no new detach/cleanup phase. Without this
      // early fence the public parent stayed pending forever and concealed the
      // only actionable manual-recovery state behind an internal child ID.
      const childKey = `git-workspace-delete:${op.id}:detach:${workspace.generation}`;
      const [existingDetach] = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, workspace.orgId), eq(juicefsVolumeOperations.kind, 'detach'),
        eq(juicefsVolumeOperations.idempotencyKey, childKey), eq(juicefsVolumeOperations.attachmentId, attachment.id),
      )).limit(1).for('update');
      if (existingDetach?.state === 'uncertain' && existingDetach.manualRequiredAt) {
        await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain', error: 'workspace detach requires manual recovery',
          manualRequiredAt: existingDetach.manualRequiredAt, manualResolution: existingDetach.manualResolution,
          updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
        return null;
      }
      if (existingDetach?.state === 'failed') {
        await tx.update(juicefsVolumeOperations).set({ state: 'failed', error: 'workspace_detach_failed', completedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
        await tx.update(juicefsGitWorkspaces).set({ state: 'retained', lastOperationId: op.id, lastError: 'workspace_detach_failed', updatedAt: new Date() })
          .where(and(eq(juicefsGitWorkspaces.id, workspace.id), eq(juicefsGitWorkspaces.state, 'deleting')));
        return null;
      }
      const phase = juicefsGitWorkspaceDeletePhase(attachment);
      if (phase === 'detach') {
        // A detached guest cannot be inferred from a stale sandbox row. Only
        // the host that owns this exact virtio-fs device may perform the
        // no-lazy-unmount teardown; a fresh matching capability is required.
        if (!attachment.hostId) return null;
        const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, attachment.hostId), eq(hosts.state, 'ready'),
          sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint))).limit(1);
        if (!host || !hostSupportsJuicefsGit(host, fingerprint)) return null;
        const detachRequest = {
          attachmentId: attachment.id, volumeId: volume.id, sandboxId: attachment.sandboxId,
          mountPath: attachment.mountPath, quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
          volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch,
        };
        const detach = await getOrCreateJuicefsOperation(tx, {
          orgId: workspace.orgId, kind: 'detach', idempotencyKey: childKey,
          request: detachRequest, volumeId: volume.id, attachmentId: attachment.id, hostId: host.id,
        });
        if (!detach.created) {
          if (detach.row.state === 'failed') {
            await tx.update(juicefsVolumeOperations).set({ state: 'failed', error: 'workspace_detach_failed', updatedAt: new Date() }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
            await tx.update(juicefsGitWorkspaces).set({ state: 'retained', lastOperationId: op.id, lastError: 'workspace_detach_failed', updatedAt: new Date() }).where(and(eq(juicefsGitWorkspaces.id, workspace.id), eq(juicefsGitWorkspaces.state, 'deleting')));
          }
          return null;
        }
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: attachment.sandboxId, op: 'volume.juicefs_detach', payload: {
          ...detachRequest, organizationId: workspace.orgId, namespaceFingerprint: fingerprint, operationId: detach.row.id,
        } }, tx);
        await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, detach.row.id));
        await tx.update(volumeAttachments).set({ state: 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() })
          .where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt)));
        return host.id;
      }
      if (phase !== 'cleanup') return null;

      // Retained branches can be inspected/deleted after sandbox deletion,
      // so cleanup selects any fresh exact-fingerprint Git host; it never
      // requires the old sandbox to be running or uses its host path.
      const [host] = await tx.select().from(hosts).where(and(eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint)))
        .orderBy(desc(hosts.lastHeartbeat)).limit(1);
      if (!host || !hostSupportsJuicefsGit(host, fingerprint)) return null;
      const request = { ...expected, purge };
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_workspace_delete', payload: {
        ...request, organizationId: workspace.orgId, namespaceFingerprint: fingerprint, operationId: op.id,
      } }, tx);
      await tx.update(juicefsVolumeOperations).set({ hostId: host.id, commandId, state: 'dispatched', attempt: op.attempt + 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'pending')));
      return host.id;
    });
    if (hostId) { dispatched++; wakeHost(hostId); }
  }
  return dispatched;
}

/** Turn elapsed retained workspaces into the same fenced purge lifecycle used
 * by an explicit retention_days=0 request.  Retention is CP time authority;
 * the host receives only `purge:true` plus stable IDs and never decides a
 * tenant's retention deadline from its own clock. */
export async function reconcileJuicefsGitWorkspaceRetention(limit = 25): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const candidates = await db.select({ workspace: juicefsGitWorkspaces, volume: volumes, project: juicefsGitProjects })
    .from(juicefsGitWorkspaces)
    .innerJoin(volumes, eq(volumes.id, juicefsGitWorkspaces.volumeId))
    .innerJoin(juicefsGitProjects, and(eq(juicefsGitProjects.id, juicefsGitWorkspaces.projectId), eq(juicefsGitProjects.orgId, juicefsGitWorkspaces.orgId)))
    .where(and(eq(juicefsGitWorkspaces.state, 'retained'), isNull(juicefsGitWorkspaces.deletedAt),
      sql`${juicefsGitWorkspaces.retentionUntil} IS NOT NULL AND ${juicefsGitWorkspaces.retentionUntil} <= NOW()`,
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt), eq(volumes.state, 'available'),
      isNull(juicefsGitProjects.deletedAt)))
    .orderBy(juicefsGitWorkspaces.retentionUntil).limit(limit);
  let scheduled = 0;
  for (const candidate of candidates) {
    const made = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.workspace.orgId);
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.volume.id)).limit(1).for('update');
      const [attachment] = candidate.workspace.attachmentId
        ? await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, candidate.workspace.attachmentId)).limit(1).for('update')
        : [null];
      const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(eq(juicefsGitWorkspaces.id, candidate.workspace.id)).limit(1).for('update');
      const [project] = await tx.select().from(juicefsGitProjects).where(and(eq(juicefsGitProjects.id, candidate.project.id), eq(juicefsGitProjects.orgId, candidate.project.orgId))).limit(1).for('update');
      if (!workspace || !volume || !attachment || !project || attachment.volumeId !== volume.id || attachment.id !== workspace.attachmentId || workspace.state !== 'retained' || workspace.deletedAt
        || !workspace.retentionUntil || workspace.retentionUntil > new Date() || volume.driver !== 'juicefs'
        || volume.deletedAt || volume.state !== 'available' || volume.writeLocked || volume.snapshottingAt
        || volume.storageConfigFingerprint !== fingerprint || project.deletedAt) return false;
      const request = {
        workspaceId: workspace.id, projectId: workspace.projectId, projectQuotaBytes: project.quotaBytes,
        projectInodeQuota: project.inodeQuota, volumeId: workspace.volumeId, sandboxId: workspace.sandboxId,
        branch: workspace.branch, actorId: 'system', workspaceGeneration: juicefsGitWireGeneration(workspace.generation),
        purge: true, clientRequest: { workspaceId: workspace.id, retentionExpiry: true },
      };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: workspace.orgId, kind: 'git_workspace_delete',
        idempotencyKey: `retention:${workspace.id}:${workspace.generation}`,
        request, volumeId: workspace.volumeId, gitWorkspaceId: workspace.id, gitProjectId: workspace.projectId,
      });
      if (!created.created) return false;
      await tx.update(juicefsGitWorkspaces).set({ state: 'deleting', lastOperationId: created.row.id, lastError: null, updatedAt: new Date() })
        .where(and(eq(juicefsGitWorkspaces.id, workspace.id), eq(juicefsGitWorkspaces.state, 'retained')));
      return true;
    });
    if (made) scheduled++;
  }
  return scheduled;
}

/** Bounded background canonical-bare-repository usage reconciliation. A
 * project has one durable `usageOperationId`, so receipt order is fenced by
 * admission rather than completion timestamps. The 15-minute internal key is
 * deliberately stable for restart/replay but cannot generate a command storm.
 * It runs only in the separate observe-only evidence mode; public reads may
 * still trigger an explicit reconciliation through the route above. */
export async function reconcileJuicefsGitProjectUsage(limit = 20): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const selectedHost = await anyGitHost(fingerprint);
  if (!selectedHost) return 0;
  const candidates = await db.select().from(juicefsGitProjects).where(and(
    eq(juicefsGitProjects.state, 'ready'), isNull(juicefsGitProjects.deletedAt),
    isNull(juicefsGitProjects.usageOperationId),
    sql`(${juicefsGitProjects.usageReconciledAt} IS NULL OR ${juicefsGitProjects.usageReconciledAt} < NOW() - INTERVAL '15 minutes')`,
    // NULLS FIRST for the same reason as the volume sampler
    // (reconciler.reconcileScheduledJuicefsUsage): a NULL usage_reconciled_at is
    // "never observed", i.e. the oldest a project can be, and Postgres' default
    // ASC NULLS LAST sorted exactly those to the back of the queue. Milder here
    // than for volumes — this drains up to 50 per cycle rather than 1 — but the
    // priority was still inverted.
  )).orderBy(sql`${juicefsGitProjects.usageReconciledAt} ASC NULLS FIRST`)
    .limit(Math.min(Math.max(limit, 0), 50));
  const bucket = Math.floor(Date.now() / (15 * 60_000));
  let scheduled = 0;
  for (const candidate of candidates) {
    if (!juicefsBillingEvidenceEnabled(candidate.orgId)) continue;
    const hostId = await db.transaction(async (tx) => {
      // Keep background admission on recovery's org-before-project order. The
      // project-specific advisory lock below is a finer serialization fence,
      // not a substitute for the filesystem-wide recovery ordering.
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-git-project-usage:' + candidate.id}, 0))`);
      const [project] = await tx.select().from(juicefsGitProjects).where(and(
        eq(juicefsGitProjects.id, candidate.id), eq(juicefsGitProjects.orgId, candidate.orgId),
      )).limit(1).for('update');
      if (!project || project.state !== 'ready' || project.deletedAt || project.usageOperationId
        || (project.usageReconciledAt && project.usageReconciledAt > new Date(Date.now() - 15 * 60_000))) return null;
      const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, selectedHost.id), eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsGitHostSqlGate(fingerprint))).limit(1).for('update');
      if (!host || !hostSupportsJuicefsGit(host, fingerprint)) return null;
      const clientRequest = { projectId: project.id, background: true };
      const expected = { clientRequest, projectId: project.id, projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: project.orgId, kind: 'git_project_usage', idempotencyKey: `system-git-usage:${project.id}:${bucket}`,
        request: clientRequest, expected, hostId: host.id, gitProjectId: project.id,
      });
      if (!created.created) return null;
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_project_usage', payload: {
        operationId: created.row.id, projectId: project.id, organizationId: project.orgId, actorId: 'system',
        projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota, namespaceFingerprint: fingerprint,
      } }, tx);
      const claimed = await tx.update(juicefsGitProjects).set({ usageOperationId: created.row.id, updatedAt: new Date() })
        .where(and(eq(juicefsGitProjects.id, project.id), isNull(juicefsGitProjects.usageOperationId))).returning({ id: juicefsGitProjects.id });
      if (!claimed.length) return null;
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending')));
      return host.id;
    });
    if (hostId) { scheduled++; wakeHost(hostId); }
  }
  return scheduled;
}
