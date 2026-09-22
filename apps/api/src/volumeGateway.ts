// The /v2 volumes API's path to the storage: the host file gateway.
//
// Every /v2 file operation, and a volume's create, resize and delete, is one
// HTTP request to a host's JuiceFS file gateway (/v1/volume-files/<volume>/
// <op> on :18048, wire version 3). This module picks the hosts, moves on to
// another host when one cannot serve, and turns every answer into a V2Error.
//
// Create, resize and delete are also recorded on the volume row BEFORE the
// host is asked (volumes.gateway_op). The route drives the operation inline
// for a bounded time and answers 202 with the transitional resource if it has
// not finished; the reconciler keeps retrying it. The host side of all three
// is idempotent for the same arguments, so a retry after a lost answer is
// always safe. Mounts and snapshots are not here: they stay durable host
// commands (juicefs_volume_operations), because they touch a running guest.

import { ulid } from 'ulid';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from './db/client';
import {
  hosts, juicefsFilesystemRecoveryEpochs, juicefsVolumeOperations, volumeAttachments, volumeSnapshots, volumes, volumeWriteLeases,
} from './db/schema';
import { volumeFileRequest, type VolumeFileGatewayHost } from './invmAgent';
import {
  JUICEFS_FILE_GATEWAY_VOLUMES_V2_WIRE_VERSION, hostSupportsJuicefsSnapshots, juicefsSnapshotHostSqlGate, readyJuicefsConfigFingerprint,
} from './juicefsHostCapability';
import { JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { gatewayHosts, freshGatewayHostSql } from './api/juicefsVolumeFiles';
import { V2Error, v2, v2ErrorFromHost, HOST_RETRYABLE_CODES, toV2Error } from './api/v2/volumeErrors';
import { volumesEntitlement } from './volumesEntitlement';
import { juicefsNamespace } from './juicefsEnvironment';
import { getOrCreateJuicefsOperation } from './juicefsVolumeOperations';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { markJuicefsEvidenceCleanupConfirmed } from './juicefsUsageEvidence';

export type Volume = typeof volumes.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const GATEWAY_V2 = JUICEFS_FILE_GATEWAY_VOLUMES_V2_WIRE_VERSION;
/** How long a mutating route waits for its work before answering 202. */
export const V2_INLINE_WAIT_MS = 25_000;
export const METADATA_TIMEOUT_MS = 60_000;
export const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const LIFECYCLE_TIMEOUT_MS = 90_000;

/** The filesystem namespace a v2 volume must belong to, or unavailable. */
export async function v2Namespace(volume?: Pick<Volume, 'storageConfigFingerprint'>): Promise<string> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) throw v2.unavailable();
  if (volume && volume.storageConfigFingerprint !== fingerprint) throw v2.unavailable();
  return fingerprint;
}

/** Any unresolved root-client incident fences new namespace mutations. */
export async function assertNoFilesystemRecovery(handle: Pick<Tx, 'select'> = db): Promise<void> {
  const [epoch] = await handle.select({ state: juicefsFilesystemRecoveryEpochs.state }).from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
  if (epoch && epoch.state !== 'completed') throw v2.unavailable();
}

/** Hosts that can serve the v2 gateway for this volume: `prefer` first while
 *  it is fresh, then those already running it, then any. */
export async function v2GatewayHosts(volumeId: string, fingerprint: string, prefer?: string | null): Promise<VolumeFileGatewayHost[]> {
  const out: VolumeFileGatewayHost[] = [];
  if (prefer) {
    const [pinned] = await db.select({ id: hosts.id, publicIp: hosts.publicIp, internalIp: hosts.internalIp, region: hosts.region })
      .from(hosts).where(and(eq(hosts.id, prefer), freshGatewayHostSql(fingerprint, GATEWAY_V2))).limit(1);
    if (pinned) out.push(pinned);
  }
  for (const host of await gatewayHosts(volumeId, fingerprint, GATEWAY_V2)) if (!out.some((h) => h.id === host.id)) out.push(host);
  return out;
}

export type GatewayCall = Omit<Parameters<typeof volumeFileRequest>[1], 'volumeId' | 'orgId' | 'namespace'>;

/**
 * One operation, on the first host that serves it. A dial failure or a
 * host-side "unavailable" moves on to the next host, but only while no byte
 * of the request body has been handed over: a half-sent upload is never
 * replayed from a body that is gone.
 */
export async function callVolumeGateway(
  volume: Pick<Volume, 'id' | 'orgId'>, fingerprint: string, call: GatewayCall,
  opts: { prefer?: string | null; candidates?: VolumeFileGatewayHost[]; bodyPulled?: () => boolean } = {},
): Promise<{ res: Response; host: VolumeFileGatewayHost }> {
  const candidates = opts.candidates ?? await v2GatewayHosts(volume.id, fingerprint, opts.prefer);
  if (!candidates.length) throw v2.unavailable();
  for (const host of candidates) {
    let res: Response;
    try {
      res = await volumeFileRequest(host, { ...call, volumeId: volume.id, orgId: volume.orgId, namespace: fingerprint });
    } catch (error) {
      console.warn(`[volumes-v2] ${call.op} ${volume.id} via ${host.id} failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      if (opts.bodyPulled?.()) throw v2.unavailable();
      continue;
    }
    if (res.status === 503 && !opts.bodyPulled?.()) {
      const body = await res.clone().json().catch(() => ({})) as { code?: string };
      if (HOST_RETRYABLE_CODES.has(body.code ?? '')) {
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
    }
    return { res, host };
  }
  throw v2.unavailable();
}

/** A non-success gateway answer, as the public error. */
export async function gatewayFailure(res: Response): Promise<V2Error> {
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  const error = v2ErrorFromHost(typeof body.code === 'string' ? body.code : undefined, res.status);
  if (error.code === 'internal') console.error(`[volumes-v2] unexpected gateway answer ${res.status} code=${String(body.code ?? '-')}`);
  for (const key of ['path', 'completed', 'written', 'bytes']) if (body[key] !== undefined) error.details[key] = body[key];
  return error;
}

// ─────────────────────────────────────────────────────── write leases

/**
 * Admit a direct writer of `volume` and record it as write lease `leaseId`,
 * in the caller's transaction, under the organization lock every JuiceFS
 * admission takes. An upload session counts against the entitlement's
 * max_writers (it is a long-lived writer, like a read-write mount); a single
 * short mutation (a copy, a remove) does not, but still holds a lease so a
 * delete or snapshot cannot start under it.
 */
export async function admitV2WriterInTransaction(tx: Tx, volume: Volume, leaseId: string, ttlMs: number, countsAsWriter: boolean): Promise<void> {
  await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
  const [locked] = await tx.select().from(volumes).where(eq(volumes.id, volume.id)).limit(1).for('update');
  if (!locked || locked.deletedAt || locked.driver !== 'juicefs') throw v2.notFound();
  if (locked.state !== 'available' || locked.deletionStartedAt) throw v2.busy('the volume is being created, restored or deleted');
  if (locked.juicefsQuotaRecoveryState) throw v2.unavailable();
  if (locked.writeLocked || locked.snapshottingAt) throw v2.busy('a snapshot of this volume is in progress; retry after it completes');
  const ent = volumesEntitlement(volume.orgId);
  if (ent.emergency_write_lock) throw v2.unavailable('writes are temporarily disabled');
  await tx.delete(volumeWriteLeases).where(and(eq(volumeWriteLeases.volumeId, volume.id), sql`${volumeWriteLeases.expiresAt} <= NOW()`));
  if (countsAsWriter) {
    const live = await liveWriters(tx, volume.id);
    if (live + 1 > ent.max_writers) throw v2.quota(`the volume already has ${live} of its ${ent.max_writers} writers`, ent.max_writers, live + 1);
  }
  await tx.insert(volumeWriteLeases).values({ id: leaseId, volumeId: volume.id, expiresAt: sql`NOW() + ${`${ttlMs} milliseconds`}::interval` as any });
}

/** Read-write mounts plus unexpired write leases. */
export async function liveWriters(tx: Pick<Tx, 'execute'>, volumeId: string): Promise<number> {
  const [row] = await tx.execute(sql`
    SELECT
      (SELECT count(*)::int FROM volume_attachments
        WHERE volume_id = ${volumeId} AND mode = 'rw' AND detached_at IS NULL
          AND state IN ('pending', 'attached', 'detaching')) AS attachments,
      (SELECT count(*)::int FROM volume_write_leases
        WHERE volume_id = ${volumeId} AND expires_at > NOW()) AS leases
  `) as Array<{ attachments: number; leases: number }>;
  return Number(row?.attachments ?? 0) + Number(row?.leases ?? 0);
}

/** Hold a short (non-counting) write lease for the life of `fn`. */
export async function withV2WriteLease<T>(volume: Volume, fn: () => Promise<T>): Promise<T> {
  const leaseId = `vwlease_${ulid()}`;
  await db.transaction((tx) => admitV2WriterInTransaction(tx, volume, leaseId, TRANSFER_TIMEOUT_MS, false));
  const refresh = setInterval(() => {
    void db.update(volumeWriteLeases).set({ expiresAt: new Date(Date.now() + TRANSFER_TIMEOUT_MS) }).where(eq(volumeWriteLeases.id, leaseId)).catch(() => undefined);
  }, 5 * 60_000);
  refresh.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    await db.delete(volumeWriteLeases).where(eq(volumeWriteLeases.id, leaseId)).catch((error) => {
      console.error(`[volumes-v2] could not release write lease ${leaseId}: ${String(error)}`);
    });
  }
}

// ─────────────────────────────────────────── create / resize / delete

export type GatewayOp = {
  op: 'create' | 'resize' | 'delete';
  op_id: string;
  quota_bytes: number;
  inodes: number;
  generation: number;
  current_quota_bytes?: number;
  current_inodes?: number;
  /** The host that last ran it; a delete keeps its progress there. */
  host_id?: string | null;
  attempts?: number;
  next_at?: string;
  claim_until?: string;
  error?: string | null;
};

export function newGatewayOp(op: GatewayOp['op'], fields: Omit<GatewayOp, 'op' | 'op_id'>): GatewayOp {
  return { op, op_id: `gw${op}_${ulid()}`, attempts: 0, next_at: new Date().toISOString(), ...fields };
}

export type GatewayOutcome =
  | { state: 'done'; volume: Volume | null }
  | { state: 'pending'; volume: Volume | null; error?: V2Error }
  | { state: 'failed'; volume: Volume | null; error: V2Error };

const CLAIM_MS = LIFECYCLE_TIMEOUT_MS + 30_000;

function backoffMs(attempts: number): number {
  return Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
}

async function claim(volumeId: string): Promise<Volume | null> {
  const [row] = await db.update(volumes).set({
    gatewayOp: sql`${volumes.gatewayOp} || jsonb_build_object('claim_until', (NOW() + ${`${CLAIM_MS} milliseconds`}::interval)::text)` as any,
  }).where(and(
    eq(volumes.id, volumeId), sql`${volumes.gatewayOp} IS NOT NULL`,
    sql`COALESCE((${volumes.gatewayOp}->>'claim_until')::timestamptz, 'epoch'::timestamptz) < NOW()`,
  )).returning();
  return row ?? null;
}

/** Record a retryable failure: release the claim and schedule the next try. */
async function reschedule(volume: Volume, op: GatewayOp, error: V2Error | null, hostId?: string | null): Promise<void> {
  const attempts = (op.attempts ?? 0) + 1;
  const next: GatewayOp = { ...op, attempts, next_at: new Date(Date.now() + backoffMs(attempts)).toISOString(), host_id: hostId ?? op.host_id ?? null, error: error?.message ?? null };
  delete next.claim_until;
  await db.update(volumes).set({ gatewayOp: next as any, ...(op.op === 'delete' && error ? { deletionError: `delete pending: ${error.code}` } : {}) })
    .where(and(eq(volumes.id, volume.id), sql`${volumes.gatewayOp}->>'op_id' = ${op.op_id}`));
}

async function reload(volumeId: string): Promise<Volume | null> {
  const [row] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  return row ?? null;
}

/** Snapshots that must be gone before a volume's own delete may run. */
async function liveSnapshots(volumeId: string) {
  return db.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.volumeId, volumeId), isNull(volumeSnapshots.deletedAt)));
}

/**
 * Ask a host to delete every snapshot of a volume being deleted that is not
 * already being deleted. Uses the same durable snapshot-delete operation and
 * host command as a direct snapshot delete.
 */
export async function admitCascadeSnapshotDeletes(volume: Volume): Promise<void> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) return;
  const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV })
    .from(hosts).where(and(eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(fingerprint)))
    .orderBy(sql`${hosts.lastHeartbeat} DESC`).limit(1);
  if (!host || !hostSupportsJuicefsSnapshots(host, fingerprint)) return;
  const woke = new Set<string>();
  for (const snapshot of await liveSnapshots(volume.id)) {
    if (snapshot.state !== 'ready' && snapshot.state !== 'failed') continue;
    await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
      const [locked] = await tx.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshot.id), isNull(volumeSnapshots.deletedAt))).limit(1).for('update');
      if (!locked || (locked.state !== 'ready' && locked.state !== 'failed')) return;
      const active = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.snapshotId, snapshot.id), inArray(juicefsVolumeOperations.kind, ['snapshot_delete', 'restore']),
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
      )).limit(1);
      if (active.length) return;
      const request = { volumeId: volume.id, snapshotId: snapshot.id, volumeGeneration: volume.generation };
      const { row } = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'snapshot_delete', idempotencyKey: `v2:snapshot-delete:${snapshot.id}:${ulid()}`, request,
        volumeId: volume.id, snapshotId: snapshot.id, hostId: host.id,
      });
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_snapshot_delete', payload: {
        volumeId: volume.id, organizationId: volume.orgId, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
        volumeGeneration: volume.generation, namespaceFingerprint: fingerprint, snapshotId: snapshot.id, checkpointLeaseId: row.id, operationId: row.id,
      } }, tx);
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, row.id));
      await tx.update(volumeSnapshots).set({ state: 'deleting' }).where(eq(volumeSnapshots.id, snapshot.id));
      woke.add(host.id);
    });
  }
  for (const id of woke) wakeHost(id);
}

/**
 * Run a volume's pending gateway operation once. Returns done when the row
 * has no pending operation left, pending when it is still running elsewhere
 * or will be retried, failed when the host refused it for good.
 */
export async function runGatewayOp(volumeId: string): Promise<GatewayOutcome> {
  const volume = await claim(volumeId);
  if (!volume) {
    const current = await reload(volumeId);
    return current?.gatewayOp ? { state: 'pending', volume: current } : { state: 'done', volume: current };
  }
  const op = volume.gatewayOp as GatewayOp;
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) {
    await reschedule(volume, op, v2.unavailable());
    return { state: 'pending', volume: await reload(volumeId), error: v2.unavailable() };
  }
  if (op.op === 'delete') {
    const remaining = await liveSnapshots(volume.id);
    if (remaining.length) {
      await admitCascadeSnapshotDeletes(volume).catch((error) => console.warn(`[volumes-v2] cascade snapshot delete for ${volume.id}: ${String(error)}`));
      const unrelease = { ...op, next_at: new Date(Date.now() + 2000).toISOString() };
      delete unrelease.claim_until;
      await db.update(volumes).set({ gatewayOp: unrelease as any }).where(and(eq(volumes.id, volume.id), sql`${volumes.gatewayOp}->>'op_id' = ${op.op_id}`));
      return { state: 'pending', volume: await reload(volumeId) };
    }
  }
  const query: Record<string, string> = {
    op_id: op.op_id, quota_bytes: String(op.quota_bytes), inodes: String(op.inodes), generation: String(op.generation),
  };
  if (op.op === 'resize') {
    query.current_quota_bytes = String(op.current_quota_bytes);
    query.current_inodes = String(op.current_inodes);
  }
  let served: { res: Response; host: VolumeFileGatewayHost };
  try {
    served = await callVolumeGateway(volume, fingerprint, {
      op: `volume-${op.op}` as const, method: op.op === 'delete' ? 'DELETE' : 'POST', query, timeoutMs: LIFECYCLE_TIMEOUT_MS,
    }, { prefer: op.host_id ?? null });
  } catch (error) {
    const failure = toV2Error(error);
    await reschedule(volume, op, failure);
    return { state: 'pending', volume: await reload(volumeId), error: failure };
  }
  const { res, host } = served;
  if (res.ok) {
    await res.body?.cancel().catch(() => undefined);
    await applySuccess(volume, op);
    return { state: 'done', volume: await reload(volumeId) };
  }
  const failure = await gatewayFailure(res);
  // Refusals that changed nothing and cannot succeed by retrying the same
  // request end the operation; everything else is retried.
  const definitive = failure.code === 'invalid_argument' || failure.code === 'already_exists' || failure.code === 'forbidden';
  if (definitive && op.op !== 'delete') {
    await applyFailure(volume, op, failure);
    return { state: 'failed', volume: await reload(volumeId), error: failure };
  }
  await reschedule(volume, op, failure, host.id);
  return { state: 'pending', volume: await reload(volumeId), error: failure };
}

async function applySuccess(volume: Volume, op: GatewayOp): Promise<void> {
  const mine = and(eq(volumes.id, volume.id), sql`${volumes.gatewayOp}->>'op_id' = ${op.op_id}`);
  if (op.op === 'create') {
    await db.update(volumes).set({ state: 'available', gatewayOp: null, deletionError: null }).where(and(mine, eq(volumes.state, 'pending')));
    return;
  }
  if (op.op === 'resize') {
    await db.update(volumes).set({
      sizeGb: op.quota_bytes / JUICEFS_GIB, inodeQuota: op.inodes, juicefsResizeOperationId: null, gatewayOp: null,
    }).where(and(mine, eq(volumes.juicefsResizeOperationId, op.op_id)));
    return;
  }
  await db.transaction(async (tx) => {
    // DESTROY(volumes-v2-delete): the host proved the directory and its quota gone.
    const [deleted] = await tx.update(volumes).set({
      state: 'deleted', deletedAt: new Date(), deletionCompletedAt: new Date(), deletionError: null, gatewayOp: null,
    }).where(and(mine, eq(volumes.state, 'deleting'), isNull(volumes.deletedAt))).returning({ id: volumes.id });
    if (deleted) await markJuicefsEvidenceCleanupConfirmed(tx, { orgId: volume.orgId, volumeId: volume.id });
  });
}

async function applyFailure(volume: Volume, op: GatewayOp, error: V2Error): Promise<void> {
  const mine = and(eq(volumes.id, volume.id), sql`${volumes.gatewayOp}->>'op_id' = ${op.op_id}`);
  if (op.op === 'create') {
    await db.update(volumes).set({ state: 'failed', gatewayOp: null, deletionError: `create failed: ${error.code}` }).where(mine);
  } else if (op.op === 'resize') {
    await db.update(volumes).set({ juicefsResizeOperationId: null, gatewayOp: null }).where(mine);
  }
}

/**
 * Drive a volume's gateway operation until it finishes or `budgetMs` runs
 * out. The reconciler takes over whatever is left.
 */
export async function driveGatewayOp(volumeId: string, budgetMs = V2_INLINE_WAIT_MS): Promise<GatewayOutcome> {
  const deadline = Date.now() + budgetMs;
  let outcome = await runGatewayOp(volumeId);
  while (outcome.state === 'pending' && Date.now() < deadline) {
    const op = outcome.volume?.gatewayOp as GatewayOp | null | undefined;
    const due = op?.next_at ? new Date(op.next_at).getTime() : Date.now() + 1000;
    const wait = Math.max(250, Math.min(due - Date.now(), deadline - Date.now()));
    if (Date.now() + wait > deadline && due > deadline) break;
    await Bun.sleep(wait);
    outcome = await runGatewayOp(volumeId);
  }
  return outcome;
}

/** Reconciler pass: retry due gateway operations. Safe on any number of CPs. */
export async function reconcileVolumeGatewayOps(limit = 20): Promise<number> {
  const due = await db.select({ id: volumes.id }).from(volumes).where(and(
    sql`${volumes.gatewayOp} IS NOT NULL`,
    sql`COALESCE((${volumes.gatewayOp}->>'next_at')::timestamptz, 'epoch'::timestamptz) <= NOW()`,
    sql`COALESCE((${volumes.gatewayOp}->>'claim_until')::timestamptz, 'epoch'::timestamptz) < NOW()`,
  )).limit(limit);
  let settled = 0;
  for (const { id } of due) {
    const outcome = await runGatewayOp(id).catch((error) => {
      console.warn(`[volumes-v2] gateway op for ${id}: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
      return null;
    });
    if (outcome && outcome.state !== 'pending') settled++;
  }
  return settled;
}

// ─────────────────────────────────────────────────── inline waiting

/** Poll `read` every `stepMs` until `settled` holds or `budgetMs` passes. */
export async function waitFor<T>(read: () => Promise<T>, settled: (value: T) => boolean, budgetMs = V2_INLINE_WAIT_MS, stepMs = 500): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let value = await read();
  while (!settled(value) && Date.now() < deadline) {
    await Bun.sleep(Math.min(stepMs, Math.max(0, deadline - Date.now())));
    value = await read();
  }
  return value;
}

/** Live JuiceFS attachments of a volume (anything not detached). */
export function liveAttachmentsOf(volumeId: string) {
  return db.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, volumeId), isNull(volumeAttachments.detachedAt)));
}

/** Active durable lifecycle operations on a volume (create/restore/delete). */
export async function activeLifecycleOperation(tx: Pick<Tx, 'select'>, volumeId: string): Promise<boolean> {
  const rows = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
    or(eq(juicefsVolumeOperations.volumeId, volumeId), eq(juicefsVolumeOperations.targetVolumeId, volumeId)),
    inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
    inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
  )).limit(1);
  return rows.length > 0;
}
