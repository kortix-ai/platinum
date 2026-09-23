// Batch uploads into a volume (endpoints 13-18).
//
// A session is one writer however many files it carries: it holds ONE write
// lease (volume_write_leases) for its whole life, counted against the
// entitlement's max_writers exactly like a read-write mount.
//
//   POST   /uploads                 open (force: overwrite existing paths)
//   PUT    /uploads/:id/entries     a tar of small files (<= 64 MiB each) and
//                                  directories; each file lands atomically
//   PUT    /uploads/:id/parts       one 32 MiB part of a large file, any order,
//                                  in parallel; ?path&n&size
//   GET    /uploads/:id             what arrived, so a client can resume
//   POST   /uploads/:id/close       place every fully received large file
//   DELETE /uploads/:id             abort
//
// Nothing is replaced unless the session asked for force: small files land
// with a create-only rename, large files are renamed into place create-only
// at close. The batch is not a transaction; a refusal names the path.
//
// Postgres holds the session (which parts arrived, with the host-computed
// SHA-256 of each); the bytes live only on the volume, in a staging file per
// large file beside its target. Parts go to the host the session is pinned
// to, so one JuiceFS client writes each file.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { z } from 'zod';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { hosts, volumeBatchUploadFiles, volumeBatchUploadParts, volumeBatchUploads, volumes, volumeWriteLeases } from '../../db/schema';
import type { AuthCtx } from '../../auth';
import { audit as writeAudit } from '../../audit';
import { MAX_REQUEST_BODY_BYTES } from '../../limits';
import type { VolumeFileGatewayHost } from '../../invmAgent';
import {
  admitWriterInTransaction, callVolumeGateway, gatewayFailure, GATEWAY_VERSION, METADATA_TIMEOUT_MS, TRANSFER_TIMEOUT_MS, gatewayHostsFor, volumeNamespace,
  type Volume,
} from '../../volumeGateway';
import { boundedBody, freshGatewayHostSql } from '../juicefsVolumeFiles';
import { toVolumeError, volErr, volumeErrorResponse } from './volumeErrors';
import { parseVolumePath } from './volumeModels';
import { resolveVolumeRef } from './volumeLifecycle';

type Session = typeof volumeBatchUploads.$inferSelect;

const MIB = 1024 * 1024;
export const BATCH_PART_BYTES = 32 * MIB;
export const BATCH_ENTRY_MAX_BYTES = 64 * MIB;
export const BATCH_MAX_PARTS = 10_000;

function msEnv(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}
/** A session with no activity for this long expires. */
export const BATCH_IDLE_TTL_MS = msEnv('PT_VOLUME_UPLOAD_IDLE_TTL_MS', 60 * 60_000);
/** No session outlives this, however active. */
export const BATCH_MAX_LIFETIME_MS = msEnv('PT_VOLUME_UPLOAD_MAX_LIFETIME_MS', 24 * 60 * 60_000);
/** A `closing` session older than this lost its control plane mid-close. */
const BATCH_CLOSING_STALE_MS = 40 * 60_000;

const UploadId = /^vbu_[0-9A-HJKMNP-TV-Z]{26}$/;
const Sha256 = /^[0-9a-f]{64}$/;

type Env = { Variables: { auth: AuthCtx } };

function handle(fn: (c: any) => Promise<Response>) {
  return async (c: any) => {
    try {
      return await fn(c);
    } catch (error) {
      const response = volumeErrorResponse(c, toVolumeError(error));
      // A part refused before its body was read: read it out first (bounded
      // by one part), so the client sees the answer instead of a broken pipe.
      const body = c.req.raw.body as ReadableStream<Uint8Array> | null;
      if (body && !body.locked && Number(c.req.header('content-length') ?? Infinity) <= BATCH_ENTRY_MAX_BYTES) await drain(body);
      return response;
    }
  };
}

async function drain(body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  try { for (;;) if ((await reader.read()).done) return; } catch { /* client went away */ }
}

function resolveVolume(c: any): Promise<Volume> {
  return resolveVolumeRef(c.get('auth') as AuthCtx, c.req.param('id') ?? '');
}

function iso(d: Date | string | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

async function loadSession(volume: Volume, id: string): Promise<Session> {
  if (!UploadId.test(id)) throw volErr.notFound('upload');
  const [s] = await db.select().from(volumeBatchUploads).where(and(
    eq(volumeBatchUploads.id, id), eq(volumeBatchUploads.orgId, volume.orgId), eq(volumeBatchUploads.volumeId, volume.id),
  )).limit(1);
  if (!s) throw volErr.notFound('upload');
  return s;
}

function notOpen(s: { state: string }) {
  return s.state === 'closing' ? volErr.busy('the upload is closing') : volErr.busy(`the upload is ${s.state}`, { state: s.state });
}

/** Extend an open session and its lease by the idle TTL (capped at the deadline). */
async function touch(id: string): Promise<Session> {
  return db.transaction(async (tx) => {
    const [s] = await tx.update(volumeBatchUploads).set({
      expiresAt: sql`LEAST(NOW() + ${`${BATCH_IDLE_TTL_MS} milliseconds`}::interval, ${volumeBatchUploads.deadlineAt})` as any,
      updatedAt: sql`NOW()` as any,
    }).where(and(
      eq(volumeBatchUploads.id, id), eq(volumeBatchUploads.state, 'open'),
      sql`${volumeBatchUploads.expiresAt} > NOW()`, sql`${volumeBatchUploads.deadlineAt} > NOW()`,
    )).returning();
    if (!s) {
      const [cur] = await tx.select({ state: volumeBatchUploads.state }).from(volumeBatchUploads).where(eq(volumeBatchUploads.id, id));
      throw notOpen({ state: cur?.state === 'open' ? 'expired' : (cur?.state ?? 'expired') });
    }
    if (s.leaseId) await tx.update(volumeWriteLeases).set({ expiresAt: s.expiresAt }).where(eq(volumeWriteLeases.id, s.leaseId));
    return s;
  });
}

/** The pinned host first while it is fresh, then any other host. */
async function sessionHosts(s: Session, volume: Volume, fingerprint: string): Promise<VolumeFileGatewayHost[]> {
  const out: VolumeFileGatewayHost[] = [];
  if (s.hostId) {
    const [pinned] = await db.select({ id: hosts.id, publicIp: hosts.publicIp, internalIp: hosts.internalIp, region: hosts.region })
      .from(hosts).where(and(eq(hosts.id, s.hostId), freshGatewayHostSql(fingerprint, GATEWAY_VERSION))).limit(1);
    if (pinned) out.push(pinned);
  }
  for (const h of await gatewayHostsFor(volume.id, fingerprint)) if (!out.some((o) => o.id === h.id)) out.push(h);
  return out;
}

async function pin(s: Session, hostId: string): Promise<void> {
  if (s.hostId === hostId) return;
  await db.update(volumeBatchUploads).set({ hostId, hostGeneration: sql`${volumeBatchUploads.hostGeneration} + 1` as any, updatedAt: new Date() })
    .where(and(eq(volumeBatchUploads.id, s.id), sql`${volumeBatchUploads.hostId} IS DISTINCT FROM ${hostId}`));
}

async function releaseLease(leaseId: string | null): Promise<void> {
  if (!leaseId) return;
  await db.delete(volumeWriteLeases).where(eq(volumeWriteLeases.id, leaseId)).catch((error) => {
    console.error(`[volume-uploads] could not release write lease ${leaseId}: ${String(error)}`);
  });
}

async function sessionFiles(id: string) {
  const files = await db.select().from(volumeBatchUploadFiles).where(eq(volumeBatchUploadFiles.uploadId, id)).orderBy(asc(volumeBatchUploadFiles.path));
  const parts = await db.select({ path: volumeBatchUploadParts.path, n: volumeBatchUploadParts.partNumber })
    .from(volumeBatchUploadParts).where(eq(volumeBatchUploadParts.uploadId, id)).orderBy(asc(volumeBatchUploadParts.partNumber));
  const byPath = new Map<string, number[]>();
  for (const p of parts) byPath.set(p.path, [...(byPath.get(p.path) ?? []), p.n]);
  return files.map((f) => ({ file: f, received: byPath.get(f.path) ?? [] }));
}

/** Best effort: remove the staging files of a session's unfinished files. True once they are known gone. */
export async function abortBatchStaging(s: Session, volume: Volume): Promise<boolean> {
  const pending = (await db.select({ path: volumeBatchUploadFiles.path }).from(volumeBatchUploadFiles)
    .where(and(eq(volumeBatchUploadFiles.uploadId, s.id), isNull(volumeBatchUploadFiles.completedAt)))).map((f) => f.path);
  if (!pending.length) return true;
  try {
    const fingerprint = await volumeNamespace(volume);
    const payload = new TextEncoder().encode(JSON.stringify({ paths: pending }));
    const { res } = await callVolumeGateway(volume, fingerprint, {
      op: 'abort', method: 'POST', query: { upload: s.id }, body: new Blob([payload]).stream(), contentLength: payload.byteLength,
      contentType: 'application/json', timeoutMs: METADATA_TIMEOUT_MS,
    }, { candidates: await sessionHosts(s, volume, fingerprint) });
    await res.body?.cancel().catch(() => undefined);
    // A volume directory that is already gone has no staging files either.
    return res.status === 200 || res.status === 404;
  } catch (error) {
    console.warn(`[volume-uploads] abort of ${s.id} staging failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    return false;
  }
}

async function audit(c: any, action: string, volumeId: string, metadata: Record<string, unknown>): Promise<void> {
  await writeAudit(c, action, { resourceType: 'volume', resourceId: volumeId, metadata: { ...metadata }, sync: true });
}

function sessionView(s: Session) {
  return { id: s.id, state: s.state, force: s.force, expires_at: iso(s.expiresAt) };
}

const OpenBody = z.object({ force: z.boolean().default(false) }).strict();

export const volumeUploadsRoute = new Hono<Env>()

  // 13. Open a session.
  .post('/', handle(async (c) => {
    const volume = await resolveVolume(c);
    const text = await c.req.text();
    const body = OpenBody.parse(text.trim() ? JSON.parse(text) : {});
    const fingerprint = await volumeNamespace(volume);
    const candidates = await gatewayHostsFor(volume.id, fingerprint);
    if (!candidates.length) throw volErr.unavailable();
    const id = `vbu_${ulid()}`;
    const leaseId = `vwlease_${ulid()}`;
    const ttl = Math.min(BATCH_IDLE_TTL_MS, BATCH_MAX_LIFETIME_MS);
    const s = await db.transaction(async (tx) => {
      await admitWriterInTransaction(tx, volume, leaseId, ttl, true);
      const [row] = await tx.insert(volumeBatchUploads).values({
        id, orgId: volume.orgId, volumeId: volume.id, force: body.force, leaseId, hostId: candidates[0]!.id,
        expiresAt: sql`NOW() + ${`${ttl} milliseconds`}::interval` as any,
        deadlineAt: sql`NOW() + ${`${BATCH_MAX_LIFETIME_MS} milliseconds`}::interval` as any,
      }).returning();
      return row!;
    });
    await audit(c, 'volume.upload_open', volume.id, { upload_id: s.id, force: s.force });
    return c.json(sessionView(s), 201);
  }))

  // 16. Status: what arrived, for a resume.
  .get('/:uploadId', handle(async (c) => {
    const volume = await resolveVolume(c);
    const s = await loadSession(volume, c.req.param('uploadId'));
    const files = await sessionFiles(s.id);
    return c.json({
      ...sessionView(s),
      files: files.map(({ file, received }) => ({
        path: file.path, size: file.sizeBytes, part_count: file.partCount, received_parts: received, completed: !!file.completedAt,
      })),
    });
  }))

  // 14. A tar of small files and directories. Data-plane I/O inside a
  // session whose open and close are audited: no row per batch.
  .put('/:uploadId/entries', handle(async (c) => {
    c.set('audited', true);
    const volume = await resolveVolume(c);
    const s = await loadSession(volume, c.req.param('uploadId'));
    if (s.state !== 'open') throw notOpen(s);
    const raw = c.req.header('content-length');
    const length = raw === undefined ? NaN : Number(raw);
    if (!Number.isSafeInteger(length) || length < 0) throw volErr.invalid('entries require a valid Content-Length');
    if (length > MAX_REQUEST_BODY_BYTES) throw volErr.invalid(`an entries batch is limited to ${MAX_REQUEST_BODY_BYTES} bytes; split it`);
    const current = await touch(s.id);
    const fingerprint = await volumeNamespace(volume);
    const body = boundedBody(c.req.raw.body, length);
    const { res, host } = await callVolumeGateway(volume, fingerprint, {
      op: 'entries', method: 'PUT', query: { upload: s.id, force: s.force ? '1' : undefined }, body: body.stream, contentLength: length,
      contentType: 'application/x-tar', timeoutMs: TRANSFER_TIMEOUT_MS, signal: body.idle,
    }, { candidates: await sessionHosts(current, volume, fingerprint), bodyPulled: body.pulled }).finally(body.done);
    await pin(current, host.id);
    if (res.status !== 200) throw await gatewayFailure(res);
    const out = await res.json() as { written: number; directories: number; bytes: number };
    return c.json({ written: out.written, directories: out.directories, bytes: out.bytes });
  }))

  // 15. One part of a large file. Parts are 32 MiB, the last one shorter.
  // Data-plane I/O like an entries batch: no audit row per part.
  .put('/:uploadId/parts', handle(async (c) => {
    c.set('audited', true);
    const volume = await resolveVolume(c);
    const s = await loadSession(volume, c.req.param('uploadId'));
    const path = parseVolumePath(c.req.query('path'), false);
    const n = Number(c.req.query('n'));
    const size = Number(c.req.query('size'));
    if (!Number.isSafeInteger(size) || size < 1) throw volErr.invalid('size must be the whole file size in bytes');
    const partCount = Math.ceil(size / BATCH_PART_BYTES);
    if (partCount > BATCH_MAX_PARTS) throw volErr.invalid(`a file may have at most ${BATCH_MAX_PARTS} parts of ${BATCH_PART_BYTES} bytes`);
    if (!Number.isInteger(n) || n < 0 || n >= partCount) throw volErr.invalid(`n must be a part number from 0 to ${partCount - 1}`);
    const expected = Math.min(BATCH_PART_BYTES, size - n * BATCH_PART_BYTES);
    const length = Number(c.req.header('content-length'));
    if (length !== expected) throw volErr.invalid(`part ${n} must be exactly ${expected} bytes`, { expected_bytes: expected });
    const claimed = c.req.header('x-pt-sha256')?.toLowerCase();
    if (claimed !== undefined && !Sha256.test(claimed)) throw volErr.invalid('x-pt-sha256 must be 64 hex characters');
    if (s.state !== 'open') throw notOpen(s);
    if (size > volume.sizeGb * 1024 ** 3) throw volErr.quota(`the file is larger than the volume (${volume.sizeGb} GiB)`, volume.sizeGb * 1024 ** 3, size);
    // The first part of a path declares the file; later parts must agree.
    await db.insert(volumeBatchUploadFiles).values({ uploadId: s.id, path, sizeBytes: size, partSize: BATCH_PART_BYTES, partCount })
      .onConflictDoNothing();
    const [file] = await db.select().from(volumeBatchUploadFiles).where(and(eq(volumeBatchUploadFiles.uploadId, s.id), eq(volumeBatchUploadFiles.path, path))).limit(1);
    if (!file || file.sizeBytes !== size) throw volErr.invalid('this path was started with a different size', { size: file?.sizeBytes });
    const [have] = await db.select().from(volumeBatchUploadParts).where(and(
      eq(volumeBatchUploadParts.uploadId, s.id), eq(volumeBatchUploadParts.path, path), eq(volumeBatchUploadParts.partNumber, n),
    )).limit(1);
    if (have) {
      // Already received: answered from the record; the body is read out and discarded.
      if (claimed && claimed !== have.sha256) throw volErr.exists(`part ${n} was already received with different bytes`, { sha256: have.sha256 });
      await touch(s.id);
      await drain(c.req.raw.body!);
      return c.json({ sha256: have.sha256 });
    }
    const current = await touch(s.id);
    const fingerprint = await volumeNamespace(volume);
    const body = boundedBody(c.req.raw.body, length);
    const { res, host } = await callVolumeGateway(volume, fingerprint, {
      op: 'part', method: 'PUT', query: { upload: s.id, path, offset: String(n * BATCH_PART_BYTES), size: String(size) },
      body: body.stream, contentLength: length, headers: claimed ? { 'x-pt-sha256': claimed } : undefined,
      timeoutMs: TRANSFER_TIMEOUT_MS, signal: body.idle,
    }, { candidates: await sessionHosts(current, volume, fingerprint), bodyPulled: body.pulled }).finally(body.done);
    await pin(current, host.id);
    if (res.status !== 200) throw await gatewayFailure(res);
    const out = await res.json() as { size: number; sha256: string };
    if (out.size !== length || !Sha256.test(out.sha256)) throw volErr.internal();
    await db.insert(volumeBatchUploadParts).values({ uploadId: s.id, path, partNumber: n, sizeBytes: out.size, sha256: out.sha256 }).onConflictDoNothing();
    return c.json({ sha256: out.sha256 });
  }))

  // 17. Close: place every large file, then release the writer.
  .post('/:uploadId/close', handle(async (c) => {
    const volume = await resolveVolume(c);
    const s = await loadSession(volume, c.req.param('uploadId'));
    if (s.state === 'closed') return c.json({ ...sessionView(s), completed: [] });
    if (s.state !== 'open') throw notOpen(s);
    const files = await sessionFiles(s.id);
    const incomplete = files.filter(({ file, received }) => !file.completedAt && received.length < file.partCount).map(({ file }) => file.path);
    if (incomplete.length) throw volErr.invalid(`${incomplete.length} file(s) have not received every part`, { incomplete: incomplete.slice(0, 100) });
    const [claimed] = await db.update(volumeBatchUploads).set({ state: 'closing', updatedAt: new Date() })
      .where(and(eq(volumeBatchUploads.id, s.id), eq(volumeBatchUploads.state, 'open'), sql`${volumeBatchUploads.expiresAt} > NOW()`)).returning();
    if (!claimed) throw notOpen({ state: 'expired' });
    const reopen = () => db.update(volumeBatchUploads).set({ state: 'open', updatedAt: new Date() })
      .where(and(eq(volumeBatchUploads.id, s.id), eq(volumeBatchUploads.state, 'closing')));
    const pending = files.filter(({ file }) => !file.completedAt).map(({ file }) => ({ path: file.path, size: file.sizeBytes }));
    const completed: string[] = [];
    try {
      if (pending.length) {
        const fingerprint = await volumeNamespace(volume);
        const payload = new TextEncoder().encode(JSON.stringify({ files: pending }));
        const { res } = await callVolumeGateway(volume, fingerprint, {
          op: 'close', method: 'POST', query: { upload: s.id, force: s.force ? '1' : undefined }, body: new Blob([payload]).stream(),
          contentLength: payload.byteLength, contentType: 'application/json', timeoutMs: TRANSFER_TIMEOUT_MS,
        }, { candidates: await sessionHosts(claimed, volume, fingerprint) });
        const answer = await res.clone().json().catch(() => ({})) as { completed?: string[] };
        completed.push(...(Array.isArray(answer.completed) ? answer.completed.filter((p) => typeof p === 'string') : []));
        if (completed.length) {
          await db.update(volumeBatchUploadFiles).set({ completedAt: new Date() })
            .where(and(eq(volumeBatchUploadFiles.uploadId, s.id), inArray(volumeBatchUploadFiles.path, completed)));
        }
        if (res.status !== 200) throw await gatewayFailure(res);
      }
    } catch (error) {
      // The files placed so far stay placed; the session stays open so the
      // caller can abort it (which removes what is still staged).
      await reopen();
      throw error;
    }
    const [closed] = await db.update(volumeBatchUploads).set({ state: 'closed', closedAt: new Date(), cleanedAt: new Date(), updatedAt: new Date() })
      .where(eq(volumeBatchUploads.id, s.id)).returning();
    await releaseLease(s.leaseId);
    await audit(c, 'volume.upload_close', volume.id, { upload_id: s.id, files: pending.length });
    return c.json({ ...sessionView(closed ?? s), completed });
  }))

  // 18. Abort.
  .delete('/:uploadId', handle(async (c) => {
    const volume = await resolveVolume(c);
    const s = await loadSession(volume, c.req.param('uploadId'));
    if (s.state === 'closed') throw volErr.busy('the upload is already closed');
    if (s.state === 'closing') throw notOpen(s);
    const [aborted] = await db.update(volumeBatchUploads).set({ state: 'aborted', updatedAt: new Date() })
      .where(and(eq(volumeBatchUploads.id, s.id), inArray(volumeBatchUploads.state, ['open', 'expired']))).returning();
    await releaseLease(s.leaseId);
    const row = aborted ?? s;
    if (!row.cleanedAt && await abortBatchStaging(row, volume)) {
      await db.update(volumeBatchUploads).set({ cleanedAt: new Date() }).where(eq(volumeBatchUploads.id, s.id));
    }
    if (aborted) await audit(c, 'volume.upload_abort', volume.id, { upload_id: s.id });
    return c.body(null, 204);
  }));

export type BatchReaperDeps = { abortStaging: (s: Session, volume: Volume) => Promise<boolean> };

/**
 * Expire idle or overdue sessions, reopen closes their control plane
 * abandoned, and clean up after terminal sessions: release their leases and
 * remove their staging files. Every step is a conditional update, so
 * concurrent control planes are safe.
 */
export async function reapVolumeBatchUploads(deps: BatchReaperDeps = { abortStaging: abortBatchStaging }): Promise<{ expired: number; cleaned: number }> {
  const expired = await db.update(volumeBatchUploads).set({ state: 'expired', updatedAt: new Date() }).where(and(
    eq(volumeBatchUploads.state, 'open'),
    sql`(${volumeBatchUploads.expiresAt} <= NOW() OR ${volumeBatchUploads.deadlineAt} <= NOW())`,
  )).returning({ id: volumeBatchUploads.id });
  if (expired.length) console.log(`[volume-uploads] expired ${expired.length} idle upload session(s)`);
  await db.update(volumeBatchUploads).set({ state: 'open', updatedAt: new Date() }).where(and(
    eq(volumeBatchUploads.state, 'closing'),
    sql`${volumeBatchUploads.updatedAt} < NOW() - ${`${BATCH_CLOSING_STALE_MS} milliseconds`}::interval`,
  ));
  const terminal = await db.select({ s: volumeBatchUploads, v: volumes }).from(volumeBatchUploads)
    .leftJoin(volumes, eq(volumes.id, volumeBatchUploads.volumeId))
    .where(and(inArray(volumeBatchUploads.state, ['expired', 'aborted']), isNull(volumeBatchUploads.cleanedAt)))
    .orderBy(asc(volumeBatchUploads.updatedAt)).limit(20);
  let cleaned = 0;
  for (const { s, v } of terminal) {
    await releaseLease(s.leaseId);
    // The host sweeps staging files older than 25 h itself.
    const gone = !v || !!v.deletedAt || Date.now() - new Date(s.createdAt).getTime() > 26 * 60 * 60_000
      || await deps.abortStaging(s, v).catch(() => false);
    if (gone) {
      await db.update(volumeBatchUploads).set({ cleanedAt: new Date() }).where(eq(volumeBatchUploads.id, s.id));
      cleaned++;
    }
  }
  return { expired: expired.length, cleaned };
}
