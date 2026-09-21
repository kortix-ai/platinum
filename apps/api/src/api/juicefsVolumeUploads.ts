// Resumable multipart uploads into JuiceFS volumes.
//
// A single PUT carries one file in one request, so it is bounded by the
// control plane's request-body cap and restarts from zero when anything
// breaks. A multipart session instead admits ONE writer for the whole upload
// (a volume_write_leases row that lives as long as the session), stages into
// a sparse `.pt-mpu-<upload>` file beside the target on the volume itself,
// and accepts fixed-size parts in any order, in parallel, retried as often as
// needed. Completing renames the staging file over the target in one step.
//
// Postgres holds the session: which parts arrived (with the host-computed
// SHA-256 of each), its expiry, and the host it is pinned to. The bytes live
// only on the volume. Parts go to the pinned host so one JuiceFS client
// writes the file; the session moves to another host only when the pinned
// one is not fresh or cannot be dialled before a byte of the part is sent.

import { ulid } from 'ulid';
import { z } from 'zod';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, volumes, volumeUploadParts, volumeUploadSessions, volumeWriteLeases } from '../db/schema';
import type { AuthCtx } from '../auth';
import { orgScope } from './_helpers';
import { juicefsVolumesEnabled } from '../config';
import { JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION, readyJuicefsConfigFingerprint } from '../juicefsHostCapability';
import { JUICEFS_GIB, JuicefsVolumeLimitError } from '../juicefsVolumeQuota';
import type { VolumeFileGatewayHost } from '../invmAgent';
import { SharedVolumePathError } from '../sharedVolumeStorage';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import {
  admitJuicefsWriterInTransaction, boundedBody, callGatewayOn, freshGatewayHostSql, gatewayHosts, hostError, json,
  JuicefsGatewayUnavailableError, limitResponse, METADATA_TIMEOUT_MS, pathParam, TRANSFER_TIMEOUT_MS,
  type AuditFn, type Volume,
} from './juicefsVolumeFiles';

export type JuicefsUploadRoute = 'create' | 'part' | 'status' | 'list' | 'complete' | 'abort';

type Session = typeof volumeUploadSessions.$inferSelect;

const MIB = 1024 * 1024;
export const UPLOAD_MIN_PART_BYTES = 5 * MIB;
export const UPLOAD_MAX_PART_BYTES = Math.min(256 * MIB, Math.floor(MAX_REQUEST_BODY_BYTES / MIB) * MIB);
export const UPLOAD_DEFAULT_PART_BYTES = Math.min(32 * MIB, UPLOAD_MAX_PART_BYTES);
export const UPLOAD_MAX_PARTS = 10_000;

function msEnv(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}
/** A session with no part activity for this long expires. */
export const UPLOAD_IDLE_TTL_MS = msEnv('PT_JUICEFS_UPLOAD_IDLE_TTL_MS', 60 * 60_000);
/** No session outlives this, however active. */
export const UPLOAD_MAX_LIFETIME_MS = msEnv('PT_JUICEFS_UPLOAD_MAX_LIFETIME_MS', 24 * 60 * 60_000);
/** A `completing` session older than this lost its control plane mid-commit. */
const UPLOAD_COMPLETING_STALE_MS = 40 * 60_000;

const Sha256 = /^[0-9a-f]{64}$/;
const UploadId = /^vup_[0-9A-HJKMNP-TV-Z]{26}$/;

export class JuicefsUploadError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

/** Part geometry: part n covers [n*partSize, min((n+1)*partSize, size)). */
export function uploadPartLength(size: number, partSize: number, partNumber: number): number {
  return Math.min(partSize, size - partNumber * partSize);
}

function planParts(size: number, requested: number | undefined): { partSize: number; partCount: number } {
  if (!Number.isSafeInteger(size) || size < 1) throw new JuicefsUploadError(400, 'upload_invalid', 'size_bytes must be a positive integer');
  let partSize = requested ?? UPLOAD_DEFAULT_PART_BYTES;
  if (requested !== undefined) {
    if (!Number.isSafeInteger(requested) || requested < UPLOAD_MIN_PART_BYTES || requested > UPLOAD_MAX_PART_BYTES || requested % MIB !== 0) {
      throw new JuicefsUploadError(400, 'upload_invalid',
        `part_size must be a multiple of 1 MiB between ${UPLOAD_MIN_PART_BYTES} and ${UPLOAD_MAX_PART_BYTES} bytes`,
        { min_part_size: UPLOAD_MIN_PART_BYTES, max_part_size: UPLOAD_MAX_PART_BYTES });
    }
  } else {
    // The default grows (in whole MiB) until the file fits the part limit.
    while (Math.ceil(size / partSize) > UPLOAD_MAX_PARTS && partSize < UPLOAD_MAX_PART_BYTES) partSize = Math.min(partSize * 2, UPLOAD_MAX_PART_BYTES);
  }
  const partCount = Math.ceil(size / partSize);
  if (partCount > UPLOAD_MAX_PARTS) {
    throw new JuicefsUploadError(400, 'upload_too_many_parts', `the upload needs ${partCount} parts; at most ${UPLOAD_MAX_PARTS} are allowed, use a larger part_size`,
      { max_parts: UPLOAD_MAX_PARTS, max_part_size: UPLOAD_MAX_PART_BYTES });
  }
  return { partSize, partCount };
}

function iso(d: Date | string | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

function sessionView(s: Session, received?: { parts: number[]; bytes: number }): Record<string, unknown> {
  return {
    upload_id: s.id,
    path: s.path,
    size_bytes: s.sizeBytes,
    part_size: s.partSize,
    part_count: s.partCount,
    state: s.state,
    ...(received ? { received_parts: received.parts, received_bytes: received.bytes } : {}),
    host_generation: s.hostGeneration,
    created_at: iso(s.createdAt),
    expires_at: iso(s.expiresAt),
    deadline_at: iso(s.deadlineAt),
    ...(s.state === 'completed' ? { result: { sha256: s.resultSha256, completed_at: iso(s.completedAt) } } : {}),
  };
}

async function receivedParts(sessionId: string): Promise<{ parts: number[]; bytes: number }> {
  const rows = await db.select({ n: volumeUploadParts.partNumber, size: volumeUploadParts.sizeBytes })
    .from(volumeUploadParts).where(eq(volumeUploadParts.sessionId, sessionId)).orderBy(asc(volumeUploadParts.partNumber));
  return { parts: rows.map((r) => r.n), bytes: rows.reduce((a, r) => a + r.size, 0) };
}

async function loadSession(volume: Volume, uploadId: string): Promise<Session> {
  if (!UploadId.test(uploadId)) throw new JuicefsUploadError(404, 'upload_not_found', 'upload not found');
  const [s] = await db.select().from(volumeUploadSessions).where(and(
    eq(volumeUploadSessions.id, uploadId), eq(volumeUploadSessions.orgId, volume.orgId), eq(volumeUploadSessions.volumeId, volume.id),
  )).limit(1);
  if (!s) throw new JuicefsUploadError(404, 'upload_not_found', 'upload not found');
  return s;
}

function notActive(s: { state: string }): JuicefsUploadError {
  return new JuicefsUploadError(409, 'upload_not_active', `the upload is ${s.state}`, { state: s.state });
}

/** Extend an active session and its lease by the idle TTL (capped at the
 *  deadline). Refuses once the session has expired, even before the reaper
 *  has marked it: its lease may already have been purged by an admission. */
async function touchSession(sessionId: string): Promise<Session> {
  return db.transaction(async (tx) => {
    const [s] = await tx.update(volumeUploadSessions).set({
      expiresAt: sql`LEAST(NOW() + ${`${UPLOAD_IDLE_TTL_MS} milliseconds`}::interval, ${volumeUploadSessions.deadlineAt})` as any,
      updatedAt: sql`NOW()` as any,
    }).where(and(
      eq(volumeUploadSessions.id, sessionId), eq(volumeUploadSessions.state, 'active'),
      sql`${volumeUploadSessions.expiresAt} > NOW()`, sql`${volumeUploadSessions.deadlineAt} > NOW()`,
    )).returning();
    if (!s) {
      const [cur] = await tx.select({ state: volumeUploadSessions.state }).from(volumeUploadSessions).where(eq(volumeUploadSessions.id, sessionId));
      throw notActive({ state: cur?.state === 'active' ? 'expired' : (cur?.state ?? 'expired') });
    }
    if (s.leaseId) await tx.update(volumeWriteLeases).set({ expiresAt: s.expiresAt }).where(eq(volumeWriteLeases.id, s.leaseId));
    return s;
  });
}

/** The pinned host first while it is fresh, then any other fresh v2 host. */
async function sessionHosts(s: Session, volume: Volume, fingerprint: string): Promise<VolumeFileGatewayHost[]> {
  const out: VolumeFileGatewayHost[] = [];
  if (s.hostId) {
    const [pinned] = await db.select({ id: hosts.id, publicIp: hosts.publicIp, internalIp: hosts.internalIp, region: hosts.region })
      .from(hosts).where(and(eq(hosts.id, s.hostId), freshGatewayHostSql(fingerprint, JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION))).limit(1);
    if (pinned) out.push(pinned);
  }
  for (const h of await gatewayHosts(volume.id, fingerprint, JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION)) {
    if (!out.some((o) => o.id === h.id)) out.push(h);
  }
  return out;
}

/** Record that `host` now serves the session. The generation counts moves. */
async function pinSession(s: Session, hostId: string): Promise<void> {
  if (s.hostId === hostId) return;
  await db.update(volumeUploadSessions).set({ hostId, hostGeneration: sql`${volumeUploadSessions.hostGeneration} + 1` as any, updatedAt: new Date() })
    .where(and(eq(volumeUploadSessions.id, s.id), sql`${volumeUploadSessions.hostId} IS DISTINCT FROM ${hostId}`));
  console.log(`[juicefs-uploads] ${s.id} moved from host ${s.hostId ?? '-'} to ${hostId}`);
}

async function releaseLease(leaseId: string | null): Promise<void> {
  if (!leaseId) return;
  await db.delete(volumeWriteLeases).where(eq(volumeWriteLeases.id, leaseId)).catch((error) => {
    console.error(`[juicefs-uploads] could not release write lease ${leaseId}: ${String(error)}`);
  });
}

/** Best effort: unlink a session's staging file. True once it is known gone. */
export async function abortUploadStaging(s: Session, volume: Volume): Promise<boolean> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) return false;
  try {
    const { res } = await callGatewayOn(await sessionHosts(s, volume, fingerprint), volume, fingerprint, {
      op: 'mpu-abort', method: 'DELETE', query: { path: s.path, upload: s.id }, timeoutMs: METADATA_TIMEOUT_MS,
    });
    await res.body?.cancel().catch(() => undefined);
    // A volume directory that is already gone has no staging file either.
    return res.status === 200 || res.status === 404;
  } catch (error) {
    console.warn(`[juicefs-uploads] abort of ${s.id} staging failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    return false;
  }
}

/** Serve an /uploads route for a JuiceFS volume; null for any other volume. */
export async function juicefsUploadsRoute(c: any, route: JuicefsUploadRoute, audit: AuditFn): Promise<Response | null> {
  const res = await uploadsRoute(c, route, audit);
  // A part refused before its body was streamed: read the body out first
  // (bounded by the largest part), so the client sees the answer rather than
  // a broken pipe it would retry.
  const body = c.req.raw.body as ReadableStream<Uint8Array> | null;
  if (res && route === 'part' && body && !body.locked && Number(c.req.header('content-length') ?? Infinity) <= UPLOAD_MAX_PART_BYTES) {
    await drainBody(body);
  }
  return res;
}

async function uploadsRoute(c: any, route: JuicefsUploadRoute, audit: AuditFn): Promise<Response | null> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
  if (!volume || volume.deletedAt || volume.driver !== 'juicefs') return null;
  if (!juicefsVolumesEnabled(volume.orgId, auth.role === 'admin')) return json(c, 404, { error: 'volume not found' });
  try {
    if (route === 'status' || route === 'list' || route === 'abort') return await serve(c, route, volume, null, audit);
    const fingerprint = await readyJuicefsConfigFingerprint();
    if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) {
      return json(c, 503, { error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' });
    }
    if (volume.state !== 'available' || volume.deletionStartedAt) {
      return json(c, 409, { error: 'wait for the active JuiceFS lifecycle operation before using this volume', code: 'juicefs_volume_lifecycle_busy' });
    }
    return await serve(c, route, volume, fingerprint, audit);
  } catch (error) {
    if (error instanceof JuicefsUploadError) return json(c, error.status, { error: error.message, code: error.code, ...error.extra });
    if (error instanceof JuicefsVolumeLimitError) {
      if (error.code === 'volume_not_found') return json(c, 404, { error: 'volume not found' });
      return limitResponse(c, error);
    }
    if (error instanceof SharedVolumePathError) return json(c, 400, { error: error.message, code: 'juicefs_path_unsafe' });
    if (error instanceof z.ZodError) return json(c, 400, { error: error.message, code: 'upload_invalid' });
    if (error instanceof JuicefsGatewayUnavailableError) {
      if (error.message === 'no_host') return json(c, 503, { error: 'no ready host serves multipart uploads for this JuiceFS filesystem', code: 'juicefs_file_gateway_host_unavailable' });
      return json(c, 503, { error: 'no JuiceFS host could serve this request', code: 'juicefs_host_unavailable' });
    }
    throw error;
  }
}

const CreateBody = z.object({
  path: z.string(),
  size_bytes: z.number().int().positive(),
  part_size: z.number().int().positive().optional(),
  sha256: z.string().optional(),
});

/**
 * Open a session: admit the writer and insert the session in one
 * transaction, so an upload that exists always holds its lease. Exported for
 * the admission tests; the route adds the host side.
 */
export async function openJuicefsUploadSession(volume: Volume, input: { path: string; sizeBytes: number; partSize?: number; sha256?: string }): Promise<Session> {
  const { partSize, partCount } = planParts(input.sizeBytes, input.partSize);
  const id = `vup_${ulid()}`;
  const leaseId = `vwlease_${ulid()}`;
  return db.transaction(async (tx) => {
    await admitJuicefsWriterInTransaction(tx, volume, leaseId, Math.min(UPLOAD_IDLE_TTL_MS, UPLOAD_MAX_LIFETIME_MS));
    const [s] = await tx.insert(volumeUploadSessions).values({
      id, orgId: volume.orgId, volumeId: volume.id, path: input.path, sizeBytes: input.sizeBytes, partSize, partCount,
      expectedSha256: input.sha256 ?? null, leaseId,
      expiresAt: sql`NOW() + ${`${Math.min(UPLOAD_IDLE_TTL_MS, UPLOAD_MAX_LIFETIME_MS)} milliseconds`}::interval` as any,
      deadlineAt: sql`NOW() + ${`${UPLOAD_MAX_LIFETIME_MS} milliseconds`}::interval` as any,
    }).returning();
    return s!;
  });
}

async function serve(c: any, route: JuicefsUploadRoute, volume: Volume, fingerprint: string | null, audit: AuditFn): Promise<Response> {
  switch (route) {
    case 'create': {
      const body = CreateBody.parse(await c.req.json());
      const path = pathParam(body.path, false);
      const sha256 = body.sha256?.toLowerCase();
      if (sha256 !== undefined && !Sha256.test(sha256)) throw new JuicefsUploadError(400, 'upload_invalid', 'sha256 must be 64 hex characters');
      // Advisory only: the directory quota refuses the staging file itself.
      if (body.size_bytes > volume.sizeGb * JUICEFS_GIB) {
        return json(c, 409, { error: `upload exceeds the volume's ${volume.sizeGb} GiB capacity`, code: 'juicefs_quota_exceeded' });
      }
      const s = await openJuicefsUploadSession(volume, { path, sizeBytes: body.size_bytes, partSize: body.part_size, sha256 });
      const undo = async () => {
        await db.delete(volumeUploadSessions).where(eq(volumeUploadSessions.id, s.id)).catch(() => undefined);
        await releaseLease(s.leaseId);
      };
      let served: { res: Response; host: VolumeFileGatewayHost };
      try {
        served = await callGatewayOn(await gatewayHosts(volume.id, fingerprint!, JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION), volume, fingerprint!, {
          op: 'mpu-create', method: 'POST', query: { path, upload: s.id, size: String(s.sizeBytes) }, timeoutMs: METADATA_TIMEOUT_MS,
        });
      } catch (error) {
        await undo();
        throw error;
      }
      if (served.res.status !== 201) {
        await undo();
        return hostError(c, served.res);
      }
      await served.res.body?.cancel().catch(() => undefined);
      const [pinned] = await db.update(volumeUploadSessions).set({ hostId: served.host.id, updatedAt: new Date() })
        .where(eq(volumeUploadSessions.id, s.id)).returning();
      await audit('juicefs_volume.upload_create', volume.id, { upload_id: s.id, path, size_bytes: s.sizeBytes, part_size: s.partSize, part_count: s.partCount }, volume.orgId);
      return json(c, 201, { ...sessionView(pinned ?? s), received_parts: [], received_bytes: 0 });
    }

    case 'part': {
      const s = await loadSession(volume, c.req.param('uploadId'));
      const n = Number(c.req.param('partNumber'));
      if (!Number.isInteger(n) || n < 0 || n >= s.partCount) {
        throw new JuicefsUploadError(400, 'upload_part_invalid', `part number must be an integer from 0 to ${s.partCount - 1}`);
      }
      const expected = uploadPartLength(s.sizeBytes, s.partSize, n);
      const raw = c.req.header('content-length');
      const length = raw === undefined ? NaN : Number(raw);
      if (!Number.isSafeInteger(length) || length < 0) return json(c, 411, { error: 'parts require a valid Content-Length', code: 'length_required' });
      if (length !== expected) {
        throw new JuicefsUploadError(400, 'upload_part_length_mismatch', `part ${n} must be exactly ${expected} bytes`, { expected_bytes: expected });
      }
      const claimed = c.req.header('x-pt-part-sha256')?.toLowerCase();
      if (claimed !== undefined && !Sha256.test(claimed)) throw new JuicefsUploadError(400, 'upload_part_invalid', 'x-pt-part-sha256 must be 64 hex characters');
      if (s.state !== 'active') throw notActive(s);
      const answer = async (row: { sizeBytes: number; sha256: string }) => {
        const fresh = await touchSession(s.id);
        const got = await receivedParts(s.id);
        return json(c, 200, {
          upload_id: s.id, part_number: n, size_bytes: row.sizeBytes, sha256: row.sha256,
          received_parts: got.parts.length, received_bytes: got.bytes, expires_at: iso(fresh.expiresAt),
        });
      };
      // A part already received is answered from the record, without a dial.
      const [have] = await db.select().from(volumeUploadParts).where(and(eq(volumeUploadParts.sessionId, s.id), eq(volumeUploadParts.partNumber, n))).limit(1);
      if (have) {
        // The body is read out and discarded by juicefsUploadsRoute.
        if (claimed && claimed !== have.sha256) {
          throw new JuicefsUploadError(409, 'upload_part_conflict', `part ${n} was already received with different bytes`, { sha256: have.sha256 });
        }
        return answer(have);
      }
      const current = await touchSession(s.id);
      const body = boundedBody(c.req.raw.body, length);
      const served = await callGatewayOn(await sessionHosts(current, volume, fingerprint!), volume, fingerprint!, {
        op: 'mpu-part', method: 'PUT', query: { path: s.path, upload: s.id, offset: String(n * s.partSize) },
        body: body.stream, contentLength: length, headers: claimed ? { 'x-pt-sha256': claimed } : undefined,
        timeoutMs: TRANSFER_TIMEOUT_MS, signal: body.idle,
      }, body.pulled).finally(body.done);
      await pinSession(current, served.host.id);
      if (served.res.status !== 200) {
        const code = await served.res.clone().json().then((b: any) => b?.code).catch(() => '');
        if (code === 'upload_staging_missing' || code === 'upload_staging_invalid') await failSession(s, volume, 'staging missing at part');
        return hostError(c, served.res, { upload_id: s.id, part_number: n });
      }
      const out = await served.res.json() as { size: number; sha256: string };
      if (out.size !== length || !Sha256.test(out.sha256)) {
        return json(c, 502, { error: 'JuiceFS file operation failed', code: 'juicefs_file_gateway_error' });
      }
      await db.insert(volumeUploadParts).values({ sessionId: s.id, partNumber: n, sizeBytes: out.size, sha256: out.sha256 }).onConflictDoNothing();
      // A concurrent retry of the same part may have landed first; the record wins.
      const [row] = await db.select().from(volumeUploadParts).where(and(eq(volumeUploadParts.sessionId, s.id), eq(volumeUploadParts.partNumber, n))).limit(1);
      return answer(row ?? { sizeBytes: out.size, sha256: out.sha256 });
    }

    case 'status': {
      const s = await loadSession(volume, c.req.param('uploadId'));
      return json(c, 200, sessionView(s, await receivedParts(s.id)));
    }

    case 'list': {
      const pathQ = c.req.query('path');
      const path = pathQ === undefined ? undefined : pathParam(pathQ, false);
      const stateQ = c.req.query('state') ?? 'active';
      const states = ['active', 'completing', 'completed', 'aborted', 'expired', 'failed'];
      if (stateQ !== 'all' && !states.includes(stateQ)) throw new JuicefsUploadError(400, 'upload_invalid', `state must be one of ${[...states, 'all'].join(', ')}`);
      const rows = await db.select({
        s: volumeUploadSessions,
        parts: sql<number>`(SELECT count(*)::int FROM ${volumeUploadParts} WHERE ${volumeUploadParts.sessionId} = ${volumeUploadSessions.id})`,
        bytes: sql<number>`(SELECT COALESCE(sum(${volumeUploadParts.sizeBytes}), 0)::bigint FROM ${volumeUploadParts} WHERE ${volumeUploadParts.sessionId} = ${volumeUploadSessions.id})`,
      }).from(volumeUploadSessions).where(and(
        eq(volumeUploadSessions.orgId, volume.orgId), eq(volumeUploadSessions.volumeId, volume.id),
        path === undefined ? undefined : eq(volumeUploadSessions.path, path),
        stateQ === 'all' ? undefined : eq(volumeUploadSessions.state, stateQ),
      )).orderBy(desc(volumeUploadSessions.createdAt)).limit(100);
      return json(c, 200, {
        uploads: rows.map((r) => ({ ...sessionView(r.s), received_part_count: Number(r.parts), received_bytes: Number(r.bytes) })),
      });
    }

    case 'complete': {
      const s = await loadSession(volume, c.req.param('uploadId'));
      const body = z.object({ sha256: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
      const sha256 = (body.sha256 ?? s.expectedSha256 ?? undefined)?.toLowerCase();
      if (sha256 !== undefined && !Sha256.test(sha256)) throw new JuicefsUploadError(400, 'upload_invalid', 'sha256 must be 64 hex characters');
      const done = (row: Session) => json(c, 201, {
        upload_id: row.id, path: row.path, size_bytes: row.sizeBytes, ...(row.resultSha256 ? { sha256: row.resultSha256 } : {}),
        part_count: row.partCount, quota_enforcement: 'filesystem',
      });
      if (s.state === 'completed') return done(s);
      // Claim the commit: only a complete, unexpired, active session moves on.
      const claim = await db.transaction(async (tx) => {
        const [row] = await tx.select({
          locked: volumeUploadSessions,
          live: sql<boolean>`(${volumeUploadSessions.expiresAt} > NOW() AND ${volumeUploadSessions.deadlineAt} > NOW())`,
        }).from(volumeUploadSessions).where(eq(volumeUploadSessions.id, s.id)).for('update');
        const locked = row?.locked;
        if (!locked) throw new JuicefsUploadError(404, 'upload_not_found', 'upload not found');
        if (locked.state === 'completed') return { replay: locked };
        if (locked.state !== 'active') throw notActive(locked);
        if (!row.live) throw notActive({ state: 'expired' });
        const got = await tx.select({ n: volumeUploadParts.partNumber }).from(volumeUploadParts).where(eq(volumeUploadParts.sessionId, s.id));
        if (got.length < locked.partCount) {
          const have = new Set(got.map((r) => r.n));
          const missing: number[] = [];
          for (let i = 0; i < locked.partCount && missing.length < 100; i++) if (!have.has(i)) missing.push(i);
          throw new JuicefsUploadError(409, 'upload_incomplete', `${locked.partCount - got.length} of ${locked.partCount} parts have not been received`,
            { missing_parts: missing, missing_count: locked.partCount - got.length });
        }
        await tx.update(volumeUploadSessions).set({ state: 'completing', updatedAt: new Date() }).where(eq(volumeUploadSessions.id, s.id));
        return { replay: null };
      });
      if (claim.replay) return done(claim.replay);
      const reopen = () => db.update(volumeUploadSessions).set({ state: 'active', updatedAt: new Date() })
        .where(and(eq(volumeUploadSessions.id, s.id), eq(volumeUploadSessions.state, 'completing')));
      let served: { res: Response; host: VolumeFileGatewayHost };
      try {
        served = await callGatewayOn(await sessionHosts(s, volume, fingerprint!), volume, fingerprint!, {
          op: 'mpu-complete', method: 'POST', query: { path: s.path, upload: s.id, size: String(s.sizeBytes), sha256 }, timeoutMs: TRANSFER_TIMEOUT_MS,
        });
      } catch (error) {
        await reopen();
        throw error;
      }
      if (served.res.status !== 201) {
        const code = await served.res.clone().json().then((b: any) => b?.code).catch(() => '');
        if (code === 'upload_size_mismatch' || code === 'upload_staging_missing' || code === 'upload_staging_invalid') {
          await failSession(s, volume, code);
        } else {
          await reopen();
        }
        return hostError(c, served.res, { upload_id: s.id });
      }
      const out = await served.res.json().catch(() => ({})) as { sha256?: string };
      const [row] = await db.update(volumeUploadSessions).set({
        state: 'completed', resultSha256: out.sha256 ?? sha256 ?? null, completedAt: new Date(), cleanedAt: new Date(), updatedAt: new Date(),
      }).where(eq(volumeUploadSessions.id, s.id)).returning();
      await releaseLease(s.leaseId);
      await audit('juicefs_volume.file_upload', volume.id, {
        path: s.path, size_bytes: s.sizeBytes, multipart: true, upload_id: s.id, part_count: s.partCount, ...(out.sha256 ? { sha256: out.sha256 } : {}),
      }, volume.orgId);
      return done(row ?? s);
    }

    case 'abort': {
      const s = await loadSession(volume, c.req.param('uploadId'));
      if (s.state === 'completed') throw new JuicefsUploadError(409, 'upload_completed', 'the upload already completed; delete the file instead');
      if (s.state === 'completing') throw notActive(s);
      const [aborted] = await db.update(volumeUploadSessions).set({ state: 'aborted', updatedAt: new Date() })
        .where(and(eq(volumeUploadSessions.id, s.id), eq(volumeUploadSessions.state, 'active'))).returning();
      const row = aborted ?? (await loadSession(volume, s.id));
      if (!aborted && (row.state === 'completed' || row.state === 'completing')) throw notActive(row);
      await releaseLease(s.leaseId);
      if (!row.cleanedAt && await abortUploadStaging(row, volume)) {
        await db.update(volumeUploadSessions).set({ cleanedAt: new Date() }).where(eq(volumeUploadSessions.id, s.id));
      }
      if (aborted) await audit('juicefs_volume.upload_abort', volume.id, { upload_id: s.id, path: s.path }, volume.orgId);
      return json(c, 200, { upload_id: s.id, state: row.state });
    }
  }
  return json(c, 404, { error: 'not found' });
}

async function drainBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  try {
    for (;;) if ((await reader.read()).done) return;
  } catch { /* the client went away; nothing to answer */ }
}

/** An unrecoverable session: mark it failed, free its writer slot, and try to
 *  remove what is staged (the reaper retries that). */
async function failSession(s: Session, volume: Volume, reason: string): Promise<void> {
  console.warn(`[juicefs-uploads] ${s.id} failed: ${reason}`);
  await db.update(volumeUploadSessions).set({ state: 'failed', updatedAt: new Date() })
    .where(and(eq(volumeUploadSessions.id, s.id), inArray(volumeUploadSessions.state, ['active', 'completing'])));
  await releaseLease(s.leaseId);
  if (await abortUploadStaging(s, volume)) {
    await db.update(volumeUploadSessions).set({ cleanedAt: new Date() }).where(eq(volumeUploadSessions.id, s.id));
  }
}

export type UploadReaperDeps = {
  abortStaging: (s: Session, volume: Volume) => Promise<boolean>;
};

/**
 * Expire idle or overdue sessions, reopen commits their control plane
 * abandoned, and clean up after terminal sessions: release their leases
 * (admission would purge an expired one anyway, but an aborted or failed
 * session's lease must not wait for its TTL) and unlink their staging files.
 * Every step is a conditional update, so concurrent control planes are safe.
 */
export async function reapJuicefsUploadSessions(deps: UploadReaperDeps = { abortStaging: abortUploadStaging }): Promise<{ expired: number; cleaned: number }> {
  const expired = await db.update(volumeUploadSessions).set({ state: 'expired', updatedAt: new Date() }).where(and(
    eq(volumeUploadSessions.state, 'active'),
    sql`(${volumeUploadSessions.expiresAt} <= NOW() OR ${volumeUploadSessions.deadlineAt} <= NOW())`,
  )).returning({ id: volumeUploadSessions.id });
  if (expired.length) console.log(`[juicefs-uploads] expired ${expired.length} idle upload session(s)`);
  await db.update(volumeUploadSessions).set({ state: 'active', updatedAt: new Date() }).where(and(
    eq(volumeUploadSessions.state, 'completing'),
    sql`${volumeUploadSessions.updatedAt} < NOW() - ${`${UPLOAD_COMPLETING_STALE_MS} milliseconds`}::interval`,
  ));
  const terminal = await db.select({ s: volumeUploadSessions, v: volumes }).from(volumeUploadSessions)
    .leftJoin(volumes, eq(volumes.id, volumeUploadSessions.volumeId))
    .where(and(inArray(volumeUploadSessions.state, ['expired', 'aborted', 'failed']), isNull(volumeUploadSessions.cleanedAt)))
    .orderBy(asc(volumeUploadSessions.updatedAt)).limit(20);
  let cleaned = 0;
  for (const { s, v } of terminal) {
    await releaseLease(s.leaseId);
    // The host sweeps staging files older than 25 h itself; past that there
    // is nothing left to chase.
    const gone = !v || !!v.deletedAt || Date.now() - new Date(s.createdAt).getTime() > 26 * 60 * 60_000
      || await deps.abortStaging(s, v).catch(() => false);
    if (gone) {
      await db.update(volumeUploadSessions).set({ cleanedAt: new Date() }).where(eq(volumeUploadSessions.id, s.id));
      cleaned++;
    }
  }
  return { expired: expired.length, cleaned };
}
