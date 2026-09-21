// Direct file operations on JuiceFS volumes through the host file gateway.
//
// The /v1/volumes/:id/files routes serve both Shared Volume drivers. An
// object_fuse volume is an S3 prefix the control plane can address itself; a
// JuiceFS volume is a directory in a filesystem only the hosts mount. So for
// JuiceFS the control plane authorizes, admits and picks a host here, and the
// bytes stream through to that host's gateway (/v1/volume-files on :18048),
// which does every filesystem access from a pinned, openat2-confined
// descriptor of the volume's `live` directory. The JuiceFS directory quota on
// `live` is the authoritative byte/inode limit; nothing here pretends to be.

import { ulid } from 'ulid';
import { z } from 'zod';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, volumeAttachments, volumes, volumeWriteLeases } from '../db/schema';
import type { AuthCtx } from '../auth';
import { orgScope } from './_helpers';
import { juicefsVolumeLimits, juicefsVolumesEnabled } from '../config';
import { readyJuicefsConfigFingerprint, juicefsFileGatewayHostSqlGate, JUICEFS_FILE_GATEWAY_MIN_WIRE_VERSION } from '../juicefsHostCapability';
import { JUICEFS_GIB, JuicefsVolumeLimitError, lockJuicefsVolumeOrgInTransaction } from '../juicefsVolumeQuota';
import { juicefsEffectiveRwAttachmentCap, juicefsRwMountAdmissible } from '../juicefsAttachmentLimits';
import { volumeFileRequest, type VolumeFileGatewayHost } from '../invmAgent';
import { SharedVolumePathError, validateRelativePath } from '../sharedVolumeStorage';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { sharedVolumeDownloadHeaders } from './volumeApiModels';

export type JuicefsFileRoute =
  | 'put' | 'download' | 'stat' | 'list' | 'mkdir' | 'delete' | 'copy' | 'move' | 'presign'
  | 'archive-put' | 'archive-get';

export type Volume = typeof volumes.$inferSelect;
export type AuditFn = (action: string, volumeId: string, metadata: Record<string, unknown>, orgId: string) => Promise<void>;

// A direct write holds a lease that counts as one read-write writer for as
// long as the request is alive; a crashed control plane's lease expires.
const LEASE_MS = 30 * 60_000;
const LEASE_REFRESH_MS = 5 * 60_000;
// An upload is bounded by progress while its body streams (the host applies
// the same 120 s idle rule), so a large file over a slow link completes; the
// host's work after the last byte (an archive's extraction, a copy, a
// recursive delete) is then bounded by this. Downloads resolve at the host's
// headers and then stream.
export const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const UPLOAD_IDLE_MS = 130_000;
const DOWNLOAD_TIMEOUT_MS = 130_000;
export const METADATA_TIMEOUT_MS = 60_000;

export class JuicefsGatewayUnavailableError extends Error {}

/** The host's stable error codes, translated to this API's public shape.
 *  Host free text is never forwarded. */
export const HOST_ERRORS: Record<string, { status: number; code: string; error: string }> = {
  not_found: { status: 404, code: 'file_not_found', error: 'file not found' },
  volume_not_found: { status: 404, code: 'volume_not_found', error: 'volume directory does not exist' },
  path_unsafe: { status: 400, code: 'juicefs_path_unsafe', error: 'path resolves through a symbolic link or leaves the volume' },
  path_invalid: { status: 400, code: 'juicefs_path_unsafe', error: 'path is not a normalized relative path' },
  path_reserved: { status: 400, code: 'juicefs_path_unsafe', error: 'path uses a reserved upload name' },
  is_directory: { status: 409, code: 'is_directory', error: 'path is a directory' },
  not_a_directory: { status: 409, code: 'not_a_directory', error: 'a path component is not a directory' },
  exists_not_directory: { status: 409, code: 'exists_not_directory', error: 'a path component exists and is not a directory' },
  not_empty: { status: 409, code: 'not_empty', error: 'directory is not empty' },
  not_regular_file: { status: 409, code: 'not_regular_file', error: 'path is not a regular file' },
  not_permitted: { status: 409, code: 'not_permitted', error: 'path cannot be modified' },
  source_changed: { status: 409, code: 'source_changed', error: 'source changed while it was copied' },
  invalid_move: { status: 400, code: 'invalid_move', error: 'destination is the source or inside it' },
  root_refused: { status: 400, code: 'juicefs_path_unsafe', error: 'the volume root cannot be deleted' },
  quota_exceeded: { status: 409, code: 'juicefs_quota_exceeded', error: 'the volume byte or inode quota is exhausted' },
  payload_mismatch: { status: 400, code: 'upload_length_mismatch', error: 'request body length did not match Content-Length' },
  length_required: { status: 411, code: 'length_required', error: 'uploads require a valid Content-Length' },
  archive_invalid: { status: 400, code: 'archive_invalid', error: 'request body is not a valid tar archive' },
  archive_entry_invalid: { status: 400, code: 'archive_entry_invalid', error: 'archive entry has an empty name' },
  archive_entry_unsafe: { status: 400, code: 'archive_entry_unsafe', error: 'archive entry name is not a normalized relative path' },
  archive_entry_unsupported: { status: 400, code: 'archive_entry_unsupported', error: 'archive entries must be regular files or directories; links and devices are refused' },
  archive_too_large: { status: 413, code: 'archive_too_large', error: 'directory has more entries than one archive may carry' },
  // Multipart uploads (gateway v2).
  part_checksum_mismatch: { status: 400, code: 'upload_part_checksum_mismatch', error: 'part checksum does not match the bytes received' },
  part_out_of_range: { status: 400, code: 'upload_part_invalid', error: 'part extends past the declared upload size' },
  upload_checksum_mismatch: { status: 400, code: 'upload_checksum_mismatch', error: 'assembled file checksum does not match' },
  upload_size_mismatch: { status: 409, code: 'upload_size_mismatch', error: 'staged data does not have the declared size' },
  upload_staging_missing: { status: 409, code: 'upload_staging_missing', error: "the upload's staged data is gone; start a new upload" },
  upload_staging_invalid: { status: 409, code: 'upload_staging_missing', error: "the upload's staged data is gone; start a new upload" },
};
// The host could not serve this request right now; another host may.
const HOST_RETRYABLE = new Set(['host_unavailable', 'gateway_busy', 'gateway_disabled']);

export function json(c: any, status: number, body: Record<string, unknown>): Response {
  return c.json(body, status as any);
}

export function limitResponse(c: any, error: JuicefsVolumeLimitError): Response {
  return json(c, error.status, { error: error.message, code: error.code });
}

/** A host fresh enough to serve the gateway at `minVersion` or later. */
export function freshGatewayHostSql(fingerprint: string, minVersion = JUICEFS_FILE_GATEWAY_MIN_WIRE_VERSION) {
  return and(
    eq(hosts.state, 'ready'),
    sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
    sql`${hosts.proxyReachable} IS DISTINCT FROM false`,
    juicefsFileGatewayHostSqlGate(fingerprint, minVersion),
  )!;
}

/** Up to two hosts able to serve this volume: those already running an
 *  attachment first (their client has its metadata warm), then any fresh one. */
export async function gatewayHosts(volumeId: string, fingerprint: string, minVersion = JUICEFS_FILE_GATEWAY_MIN_WIRE_VERSION): Promise<VolumeFileGatewayHost[]> {
  const fresh = freshGatewayHostSql(fingerprint, minVersion);
  const cols = { id: hosts.id, publicIp: hosts.publicIp, internalIp: hosts.internalIp, region: hosts.region };
  const warm = await db.selectDistinct(cols).from(volumeAttachments)
    .innerJoin(hosts, eq(hosts.id, volumeAttachments.hostId))
    .where(and(eq(volumeAttachments.volumeId, volumeId), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt), fresh))
    .limit(2);
  if (warm.length >= 2) return warm;
  const any = await db.select(cols).from(hosts).where(fresh).orderBy(desc(hosts.lastHeartbeat)).limit(3);
  const out = [...warm];
  for (const h of any) if (out.length < 2 && !out.some((w) => w.id === h.id)) out.push(h);
  return out;
}

/** Streams `body`, erroring if it exceeds `limit`, and records whether the
 *  host ever pulled a byte (a request that was never read can be retried). */
export function boundedBody(body: ReadableStream<Uint8Array> | null, limit: number): { stream: ReadableStream<Uint8Array>; pulled: () => boolean; idle: AbortSignal; done: () => void } {
  let pulled = false;
  let seen = 0;
  const reader = body?.getReader();
  // Renewed on every pull; fires only when the upload stops moving.
  const idleCtl = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const renew = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => idleCtl.abort(), UPLOAD_IDLE_MS); };
  renew();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulled = true;
      renew();
      if (!reader) { controller.close(); return; }
      const next = await reader.read();
      if (next.done) { clearTimeout(idleTimer); controller.close(); return; }
      seen += next.value.byteLength;
      if (seen > limit) {
        await reader.cancel('declared Content-Length exceeded').catch(() => undefined);
        controller.error(new Error('request body exceeded declared Content-Length'));
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) { await reader?.cancel(reason).catch(() => undefined); },
  }, { highWaterMark: 0 }); // pull only when the host reads, never ahead of it
  return { stream, pulled: () => pulled, idle: idleCtl.signal, done: () => clearTimeout(idleTimer) };
}

export type GatewayCall = Omit<Parameters<typeof volumeFileRequest>[1], 'volumeId' | 'orgId' | 'namespace'>;

/**
 * Send one operation to the first host that can serve it. A dial failure or a
 * host-side "unavailable" answer moves on to the next host, but only while the
 * request body has not started streaming: a partly sent upload is never
 * replayed from a body that is gone.
 */
async function callGateway(volume: Volume, fingerprint: string, call: GatewayCall, bodyPulled?: () => boolean): Promise<Response> {
  return (await callGatewayOn(await gatewayHosts(volume.id, fingerprint), volume, fingerprint, call, bodyPulled)).res;
}

/** callGateway over an explicit candidate list; also reports which host answered. */
export async function callGatewayOn(
  candidates: VolumeFileGatewayHost[], volume: Volume, fingerprint: string, call: GatewayCall, bodyPulled?: () => boolean,
): Promise<{ res: Response; host: VolumeFileGatewayHost }> {
  if (!candidates.length) throw new JuicefsGatewayUnavailableError('no_host');
  for (const host of candidates) {
    let res: Response;
    try {
      res = await volumeFileRequest(host, { ...call, volumeId: volume.id, orgId: volume.orgId, namespace: fingerprint });
    } catch (error) {
      console.warn(`[juicefs-files] ${call.op} ${volume.id} via ${host.id} failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      if (bodyPulled?.()) throw new JuicefsGatewayUnavailableError('interrupted');
      continue;
    }
    if (res.status === 503) {
      const body = await res.clone().json().catch(() => ({})) as { code?: string };
      if (HOST_RETRYABLE.has(body.code ?? '') && !bodyPulled?.()) {
        console.warn(`[juicefs-files] ${call.op} ${volume.id} via ${host.id} refused: ${body.code}`);
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
    }
    return { res, host };
  }
  throw new JuicefsGatewayUnavailableError('exhausted');
}

/** Translate a non-2xx host response to the public error. */
export async function hostError(c: any, res: Response, extra: Record<string, unknown> = {}): Promise<Response> {
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  const code = typeof body.code === 'string' ? body.code : '';
  const mapped = HOST_ERRORS[code];
  const written: Record<string, unknown> = {};
  for (const k of ['files_written', 'directories_written', 'bytes_written']) if (typeof body[k] === 'number') written[k] = body[k];
  if (mapped) return json(c, mapped.status, { error: mapped.error, code: mapped.code, ...written, ...extra });
  if (HOST_RETRYABLE.has(code)) return json(c, 503, { error: 'no JuiceFS host could serve this request', code: 'juicefs_host_unavailable' });
  console.error(`[juicefs-files] unexpected gateway answer ${res.status} code=${code || '-'}`);
  return json(c, 502, { error: 'JuiceFS file operation failed', code: 'juicefs_file_gateway_error' });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Admit one more read-write writer of the volume and record it as the write
 * lease `leaseId`, expiring after `ttlMs`, under the same organization lock and
 * writer rules as a read-write attachment. Callers run it inside their own
 * transaction so whatever the lease guards is created atomically with it.
 */
export async function admitJuicefsWriterInTransaction(tx: Tx, volume: Volume, leaseId: string, ttlMs: number): Promise<void> {
  await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
  const [locked] = await tx.select().from(volumes).where(eq(volumes.id, volume.id)).limit(1).for('update');
  if (!locked || locked.deletedAt || locked.driver !== 'juicefs') throw new JuicefsVolumeLimitError('volume_not_found', 'volume not found');
  if (locked.state !== 'available' || locked.deletionStartedAt) {
    throw new JuicefsVolumeLimitError('juicefs_volume_lifecycle_busy', 'wait for the active JuiceFS lifecycle operation before writing to this volume');
  }
  if (locked.writeLocked || locked.snapshottingAt || locked.juicefsQuotaRecoveryState) {
    throw new JuicefsVolumeLimitError('juicefs_write_locked', 'the volume is locked for a checkpoint, restore or quota repair; retry after it completes');
  }
  const limits = juicefsVolumeLimits(volume.orgId);
  if (limits.emergencyWriteLock) throw new JuicefsVolumeLimitError('juicefs_emergency_write_lock', 'direct writes are disabled by the JuiceFS emergency write lock', 503);
  if (!juicefsRwMountAdmissible(limits)) {
    throw new JuicefsVolumeLimitError('juicefs_rw_mount_disabled', 'read-write JuiceFS access is disabled for this organization', 503);
  }
  await tx.delete(volumeWriteLeases).where(and(eq(volumeWriteLeases.volumeId, volume.id), sql`${volumeWriteLeases.expiresAt} <= NOW()`));
  const [writers] = await tx.execute(sql`
    SELECT
      (SELECT count(*)::int FROM volume_attachments
        WHERE volume_id = ${volume.id} AND mode = 'rw' AND detached_at IS NULL
          AND state IN ('pending', 'attached', 'detaching')) AS attachments,
      (SELECT count(*)::int FROM volume_write_leases
        WHERE volume_id = ${volume.id} AND expires_at > NOW()) AS leases
  `) as Array<{ attachments: number; leases: number }>;
  const live = Number(writers?.attachments ?? 0) + Number(writers?.leases ?? 0);
  // Same rule as a second read-write attachment: without the concurrent
  // writers grant a volume has exactly one writer, and a direct write is one.
  if (!limits.allowConcurrentWriters && live >= 1) {
    throw new JuicefsVolumeLimitError('juicefs_concurrent_writers_unsupported',
      'this volume already has a writer (a read-write attachment or another direct write). A second concurrent writer '
      + 'is not admitted by default; detach the read-write sandbox, mount it read-only, or retry after the other write completes');
  }
  if (live + 1 > juicefsEffectiveRwAttachmentCap(limits)) {
    throw new JuicefsVolumeLimitError('juicefs_rw_attachment_limit', `volume has reached its ${limits.juicefsVolumeMaxRwAttachments} read-write writer limit`);
  }
  await tx.insert(volumeWriteLeases).values({ id: leaseId, volumeId: volume.id, expiresAt: sql`NOW() + ${`${ttlMs} milliseconds`}::interval` as any });
}

/**
 * Admit a direct write as one more read-write writer of the volume and hold
 * the lease for the life of `fn`.
 */
export async function withJuicefsWriteLease<T>(volume: Volume, fn: () => Promise<T>): Promise<T> {
  const leaseId = `vwlease_${ulid()}`;
  await db.transaction((tx) => admitJuicefsWriterInTransaction(tx, volume, leaseId, LEASE_MS));
  const refresh = setInterval(() => {
    void db.update(volumeWriteLeases).set({ expiresAt: new Date(Date.now() + LEASE_MS) }).where(eq(volumeWriteLeases.id, leaseId))
      .catch((error) => console.error(`[juicefs-files] could not refresh write lease ${leaseId}: ${String(error)}`));
  }, LEASE_REFRESH_MS);
  refresh.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    await db.delete(volumeWriteLeases).where(eq(volumeWriteLeases.id, leaseId)).catch((error) => {
      console.error(`[juicefs-files] could not release write lease ${leaseId}: ${String(error)}`);
    });
  }
}

export function declaredLength(c: any): number | Response {
  const raw = c.req.header('content-length');
  const n = raw === undefined ? NaN : Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return json(c, 411, { error: 'uploads require a valid Content-Length', code: 'length_required' });
  if (n > MAX_REQUEST_BODY_BYTES) {
    return json(c, 413, { error: 'upload exceeds the control-plane request limit', code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES });
  }
  return n;
}

export function pathParam(input: string | undefined, allowEmpty: boolean): string {
  return validateRelativePath(input ?? '', { allowEmpty });
}

/**
 * Serve a /v1/volumes/:id/files route for a JuiceFS volume. Returns null for
 * any other volume (or none), so the caller's existing handler answers it.
 */
export async function juicefsFilesRoute(c: any, route: JuicefsFileRoute, audit: AuditFn): Promise<Response | null> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
  if (!volume || volume.deletedAt || volume.driver !== 'juicefs') return null;
  if (!juicefsVolumesEnabled(volume.orgId, auth.role === 'admin')) return json(c, 404, { error: 'volume not found' });
  if (route === 'presign') {
    return json(c, 409, { error: 'JuiceFS volumes have no object URLs to presign; use the streaming file API', code: 'juicefs_presign_unavailable' });
  }
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint || volume.storageConfigFingerprint !== fingerprint) {
    return json(c, 503, { error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' });
  }
  if (volume.state !== 'available' || volume.deletionStartedAt) {
    return json(c, 409, { error: 'wait for the active JuiceFS lifecycle operation before using this volume', code: 'juicefs_volume_lifecycle_busy' });
  }
  try {
    return await serve(c, route, volume, fingerprint, audit);
  } catch (error) {
    if (error instanceof JuicefsVolumeLimitError) {
      if (error.code === 'volume_not_found') return json(c, 404, { error: 'volume not found' });
      return limitResponse(c, error);
    }
    if (error instanceof SharedVolumePathError) return json(c, 400, { error: error.message, code: 'juicefs_path_unsafe' });
    if (error instanceof z.ZodError) return json(c, 400, { error: error.message });
    if (error instanceof JuicefsGatewayUnavailableError) {
      if (error.message === 'no_host') return json(c, 503, { error: 'no ready host serves direct files for this JuiceFS filesystem', code: 'juicefs_file_gateway_host_unavailable' });
      return json(c, 503, { error: 'no JuiceFS host could serve this request', code: 'juicefs_host_unavailable' });
    }
    throw error;
  }
}

async function serve(c: any, route: JuicefsFileRoute, volume: Volume, fingerprint: string, audit: AuditFn): Promise<Response> {
  switch (route) {
    case 'put': {
      const path = pathParam(c.req.query('path'), false);
      const length = declaredLength(c);
      if (length instanceof Response) return length;
      // Advisory only: the JuiceFS directory quota on `live` is authoritative.
      if (length > volume.sizeGb * JUICEFS_GIB) {
        return json(c, 409, { error: `upload exceeds the volume's ${volume.sizeGb} GiB capacity`, code: 'juicefs_quota_exceeded' });
      }
      return withJuicefsWriteLease(volume, async () => {
        const body = boundedBody(c.req.raw.body, length);
        const res = await callGateway(volume, fingerprint, {
          op: 'put', method: 'PUT', query: { path }, body: body.stream, contentLength: length, timeoutMs: TRANSFER_TIMEOUT_MS, signal: body.idle,
        }, body.pulled).finally(body.done);
        if (res.status !== 201) return hostError(c, res);
        await res.body?.cancel().catch(() => undefined);
        await audit('juicefs_volume.file_upload', volume.id, { path, size_bytes: length }, volume.orgId);
        return json(c, 201, { path, size_bytes: length, quota_enforcement: 'filesystem' });
      });
    }
    case 'download': {
      const path = pathParam(c.req.query('path'), false);
      const res = await callGateway(volume, fingerprint, { op: 'get', method: 'GET', query: { path }, timeoutMs: DOWNLOAD_TIMEOUT_MS });
      if (res.status !== 200) return hostError(c, res);
      const size = Number(res.headers.get('content-length') ?? NaN);
      if (!Number.isSafeInteger(size)) {
        await res.body?.cancel().catch(() => undefined);
        return json(c, 502, { error: 'JuiceFS file operation failed', code: 'juicefs_file_gateway_error' });
      }
      // The host's body streams straight to the caller; nothing is buffered.
      return new Response(res.body, { headers: sharedVolumeDownloadHeaders(path, { size }) });
    }
    case 'stat': {
      const path = pathParam(c.req.query('path'), false);
      const res = await callGateway(volume, fingerprint, { op: 'stat', method: 'GET', query: { path }, timeoutMs: METADATA_TIMEOUT_MS });
      if (res.status !== 200) return hostError(c, res);
      const st = await res.json() as { type: string; size: number; mtime_ms: number };
      return json(c, 200, {
        path, type: st.type, size_bytes: st.type === 'file' ? st.size : 0, etag: null, content_type: null,
        last_modified: new Date(st.mtime_ms).toISOString(),
      });
    }
    case 'list': {
      const path = pathParam(c.req.query('path'), true);
      const requestedLimit = Number(c.req.query('limit') ?? 100);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 1000) return json(c, 400, { error: 'limit must be an integer between 1 and 1000' });
      const cursor = c.req.query('cursor') || undefined;
      const res = await callGateway(volume, fingerprint, {
        op: 'list', method: 'GET', query: { path, cursor, limit: String(requestedLimit) }, timeoutMs: METADATA_TIMEOUT_MS,
      });
      if (res.status !== 200) return hostError(c, res);
      const page = await res.json() as { entries: Array<{ name: string; type: string; size: number; mtime_ms: number }>; next_cursor: string };
      return json(c, 200, {
        path,
        entries: page.entries.map((e) => ({
          path: path ? `${path}/${e.name}` : e.name,
          name: e.name,
          type: e.type,
          size_bytes: e.type === 'file' ? e.size : 0,
          etag: null,
          last_modified: new Date(e.mtime_ms).toISOString(),
        })),
        next_cursor: page.next_cursor || null,
      });
    }
    case 'mkdir': {
      const { path: raw } = z.object({ path: z.string() }).parse(await c.req.json());
      const path = pathParam(raw, false);
      return withJuicefsWriteLease(volume, async () => {
        const res = await callGateway(volume, fingerprint, { op: 'mkdir', method: 'POST', query: { path }, timeoutMs: METADATA_TIMEOUT_MS });
        if (res.status !== 201) return hostError(c, res);
        await audit('juicefs_volume.mkdir', volume.id, { path }, volume.orgId);
        return json(c, 201, { path, type: 'directory' });
      });
    }
    case 'delete': {
      const body = await c.req.json().catch(() => ({}));
      const path = pathParam(z.string().parse(body.path ?? c.req.query('path')), false);
      const recursive = body.recursive === true || c.req.query('recursive') === 'true';
      return withJuicefsWriteLease(volume, async () => {
        const res = await callGateway(volume, fingerprint, {
          op: 'delete', method: 'DELETE', query: { path, recursive: recursive ? '1' : undefined }, timeoutMs: TRANSFER_TIMEOUT_MS,
        });
        if (res.status !== 200) return hostError(c, res);
        const { deleted } = await res.json() as { deleted: number };
        await audit(recursive ? 'juicefs_volume.directory_delete' : 'juicefs_volume.file_delete', volume.id, { path, recursive, deleted }, volume.orgId);
        return json(c, 200, { path, deleted, recursive });
      });
    }
    case 'copy':
    case 'move': {
      const parsed = z.object({ source_path: z.string(), destination_path: z.string() }).parse(await c.req.json());
      const source = pathParam(parsed.source_path, false);
      const destination = pathParam(parsed.destination_path, false);
      return withJuicefsWriteLease(volume, async () => {
        const res = await callGateway(volume, fingerprint, {
          op: route, method: 'POST', query: { source, destination }, timeoutMs: TRANSFER_TIMEOUT_MS,
        });
        if (res.status !== (route === 'copy' ? 201 : 200)) return hostError(c, res);
        await res.body?.cancel().catch(() => undefined);
        await audit(`juicefs_volume.file_${route}`, volume.id, { source_path: source, destination_path: destination }, volume.orgId);
        // copy: the destination appears atomically; move: one rename(2).
        return route === 'copy'
          ? json(c, 201, { source_path: source, destination_path: destination, atomic: 'destination-create-only' })
          : json(c, 200, { source_path: source, destination_path: destination, atomic: true });
      });
    }
    case 'archive-put': {
      const path = pathParam(c.req.query('path'), true);
      const length = declaredLength(c);
      if (length instanceof Response) return length;
      if (length > volume.sizeGb * JUICEFS_GIB) {
        return json(c, 409, { error: `archive exceeds the volume's ${volume.sizeGb} GiB capacity`, code: 'juicefs_quota_exceeded' });
      }
      return withJuicefsWriteLease(volume, async () => {
        const body = boundedBody(c.req.raw.body, length);
        const res = await callGateway(volume, fingerprint, {
          op: 'archive-put', method: 'PUT', query: { path }, body: body.stream, contentLength: length, timeoutMs: TRANSFER_TIMEOUT_MS, signal: body.idle,
        }, body.pulled).finally(body.done);
        if (res.status !== 201) return hostError(c, res, { path });
        const out = await res.json() as { files: number; directories: number; bytes: number };
        await audit('juicefs_volume.archive_upload', volume.id, { path, files: out.files, directories: out.directories, bytes: out.bytes }, volume.orgId);
        return json(c, 201, { path, files: out.files, directories: out.directories, bytes: out.bytes });
      });
    }
    case 'archive-get': {
      const path = pathParam(c.req.query('path'), true);
      const res = await callGateway(volume, fingerprint, { op: 'archive-get', method: 'GET', query: { path }, timeoutMs: DOWNLOAD_TIMEOUT_MS });
      if (res.status !== 200) return hostError(c, res);
      const name = (path.split('/').pop() || volume.name || volume.id) + '.tar';
      return new Response(res.body, {
        headers: {
          'content-type': 'application/x-tar',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          'content-security-policy': "sandbox; default-src 'none'",
          'x-content-type-options': 'nosniff',
          'x-pt-archive-entries': res.headers.get('x-pt-entries') ?? '0',
          'x-pt-skipped-entries': res.headers.get('x-pt-skipped-entries') ?? '0',
        },
      });
    }
  }
  return json(c, 404, { error: 'not found' });
}
