// /v1/volumes and /v1/sandboxes/{id}/volumes — Volumes v1 (contract section 4).
//
// A volume is a chain of commits in object storage. Nothing here touches file
// bytes except by streaming them to or from the volume's gateway host; sandbox
// mounts are host commands. Every route is behind volV1Enabled(org): off, the
// whole surface answers 404 as if it did not exist.

import { Hono } from 'hono';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes, volumeCommits, volumes, volumeMounts } from '../db/schema';
import type { AuthCtx } from '../auth';
import { err } from '../apiError';
import { audit } from '../audit';
import { volLimits, volV1Enabled, cfgNumber, K } from '../config';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { orgScope, waitForCommand } from './_helpers';
import { VolPathError, normalizeSubdir, normalizeVolPath, validVolumeName, newMountId, validateGuestMountPath, volumeMountPathsOverlap } from '../vol/paths';
import { VolConflict, commitById, refOf, type CommitRecord, type VolumeRecord } from '../vol/commits';
import { GatewayError } from '../vol/gateway';
import {
  createVolume, parseSyncMode, deleteTag, deleteVolume, forkVolume, history, listLegacyVolumes, listTags, listVolumes, liveMountCounts, putTag,
  renameVolume, resolveRef, resolveVolume, restorableCommit, restoreVolume, serializeCommit, serializeTag, serializeVolume, splitOverwritten, tagsFor,
  type Author,
} from '../vol/service';
import { claimCommitObjects } from '../vol/gc';
import { scheduleDriveSync } from '../vol/driveSync';
import { templateVolumeSupport } from '../vol/mounts';
import { hostVolV } from '../vol/fastack';
import {
  awaitMerge, commitUpload, listFiles, mutateFiles, normalizePlan, planUpload, putUploadBlock, readFile, refForRead, statFile, writeFile,
  type CommitResultApi,
} from '../vol/files';
import {
  MAX_MOUNTS_PER_SANDBOX, ensureSubimage, findSandboxMount, hostCanMount, mountsWithNames, prepareMounts,
  mountScopeAllowed, volMountPayload,
} from '../vol/mounts';
import { mountKey, waitUntil } from '../vol/events';

type Env = { Variables: { auth: AuthCtx } };

export const SINGLE_PUT_MAX_BYTES = 64 * 1024 * 1024;
const BUFFERED_WRITE_MAX_BYTES = 4 * 1024 * 1024;
const BLOCK_MAX_BYTES = 1024 * 1024;
const MOUNT_WAIT_MS = 30_000;
const COMMIT_WAIT_MS = 60_000;
/**
 * A detach answers 202 with its command id after this; its final commit
 * keeps running on the host. The server closes a connection that has
 * written nothing for SERVER_IDLE_TIMEOUT_S (60 s, limits.ts), which the
 * edge answers as a 502: waiting COMMIT_WAIT_MS turned the designed 202
 * into exactly that. This plus the merge wait (hostCommitToApi, 30 s at
 * most, normally none) stays under it.
 */
const DETACH_WAIT_MS = 20_000;
/** Sandbox states whose mounts the host has already closed and parked (or never opened). */
const SETTLED_STOPPED_STATES = new Set(['stopped', 'paused', 'archived', 'failed-start']);

const authorOf = (auth: AuthCtx): Author => (auth.apiKeyId ? { kind: 'api_key', id: auth.apiKeyId } : { kind: 'user', id: auth.userId ?? null });

/** Map every error this surface can raise onto the {error, code, ...extra} envelope. */
function fail(c: any, e: unknown) {
  if (e instanceof VolConflict || e instanceof GatewayError) {
    // The gateway names its own wait (retryAfterSeconds) on a full or
    // per-org-capped upload table; the CP's own refusals use retry_after.
    const x = (e.extra ?? {}) as Record<string, unknown>;
    const wait = Number(x.retry_after ?? x.retryAfterSeconds);
    if (e.code === 'commit_failed') c.header('Retry-After', '2');
    else if (e.status === 503 || (e.status === 429 && wait > 0)) c.header('Retry-After', String(wait > 0 ? Math.ceil(wait) : 2));
    return err(c, e.status, e.code, e.message, e.extra);
  }
  if (e instanceof VolPathError) return err(c, 400, 'bad_request', e.message);
  throw e;
}

function wrap(h: (c: any) => Promise<Response>) {
  return async (c: any) => { try { return await h(c); } catch (e) { return fail(c, e); } };
}

async function loadVolume(c: any) {
  const auth = c.get('auth') as AuthCtx;
  const vol = await resolveVolume(auth.orgId, c.req.param('v'));
  if (!vol) throw new VolConflict(404, 'volume_not_found', 'volume not found');
  return vol;
}

const clampInt = (raw: string | undefined, dflt: number, min: number, max: number) => {
  const n = raw === undefined ? dflt : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : dflt;
};
const boolQ = (raw: string | undefined, dflt = false) => (raw === undefined ? dflt : raw === 'true' || raw === '1');

function toCommitResult(r: Partial<CommitResultApi> & Record<string, unknown>): CommitResultApi {
  return {
    commit_id: String(r.commit_id), outcome: r.outcome ?? 'fast', head_commit_id: String(r.head_commit_id),
    overwritten: r.overwritten ?? [], skipped: r.skipped ?? [], overwritten_count: r.overwritten_count ?? 0, duration_ms: r.duration_ms ?? 0,
  };
}
const withoutExtra = ({ extra: _extra, ...rest }: CommitResultApi & { extra?: unknown }) => rest;

/**
 * A commit a restore, fork or tag may build on: a sub_path side commit means
 * its merge commit (restorableCommit), and an expired, not yet purged commit
 * has every object it reaches claimed back from the sweep first
 * (claimCommitObjects), or the new head would point at blocks the trash pass
 * is about to delete.
 */
async function pinnable(vol: VolumeRecord, found: CommitRecord): Promise<CommitRecord> {
  const c = await restorableCommit(vol, found);
  if (c.expiredAt) await claimCommitObjects(vol, c);
  return c;
}

// ── /v1/volumes ────────────────────────────────────────────────────────────

export const volumesRoute = new Hono<Env>()
  .use('*', async (c, next) => {
    const auth = c.get('auth');
    if (!auth || !volV1Enabled(auth.orgId)) return err(c, 404, 'not_found', 'no such route');
    return next();
  })

  .post('/', wrap(async (c) => {
    const auth = c.get('auth');
    const body = await c.req.json().catch(() => ({}));
    const temporary = body?.temporary === true;
    if (!temporary && !validVolumeName(body?.name)) return err(c, 400, 'bad_request', 'name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$ and must not start with vol_ or tmp- or be "limits"');
    const syncMode = parseSyncMode(body?.sync_mode);
    if (!syncMode) return err(c, 400, 'bad_request', 'sync_mode must be "drive" or "git"');
    const vol = await createVolume(auth.orgId, { name: body?.name, temporary, syncMode, author: authorOf(auth) });
    await audit(c, 'volume.create', { resourceType: 'volume', resourceId: vol.id, metadata: { name: vol.name, temporary, sync_mode: syncMode } });
    return c.json(serializeVolume(vol), 201);
  }))

  .get('/', wrap(async (c) => {
    const auth = c.get('auth');
    const page = await listVolumes(auth.orgId, {
      limit: clampInt(c.req.query('limit'), 50, 1, 200), before: c.req.query('before') || null,
      includeTemporary: boolQ(c.req.query('include_temporary')),
    });
    // Volumes of the retired engines, read-only, so an owner can see what
    // still awaits import. Never paginated with v1 rows: a separate list.
    if (boolQ(c.req.query('include_legacy'))) return c.json({ ...page, legacy_volumes: await listLegacyVolumes(auth.orgId) });
    return c.json(page);
  }))

  .get('/limits', wrap(async (c) => {
    const auth = c.get('auth');
    const l = volLimits(auth.orgId);
    const [{ n }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM volumes WHERE org_id = ${auth.orgId} AND driver = 'vold' AND deleted_at IS NULL
    `) as any[];
    const gib = 1024 ** 3;
    return c.json({
      max_volumes: l.volMaxCount, max_bytes_per_volume: l.volMaxGiB * gib, commits_per_minute: l.volCommitsPerMinute,
      max_mounts_per_sandbox: l.volMaxMountsPerSandbox, subdir_max_bytes: cfgNumber(K.VOL_SUBDIR_MAX_BYTES), used_volumes: Number(n),
    });
  }))

  // Open-or-create by name: 200 with the existing volume, 201 when created.
  .put('/:v', wrap(async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('v');
    const body = await c.req.json().catch(() => ({}));
    const syncMode = parseSyncMode(body?.sync_mode ?? c.req.query('sync_mode'));
    if (!syncMode) return err(c, 400, 'bad_request', 'sync_mode must be "drive" or "git"');
    const existing = await resolveVolume(auth.orgId, name);
    if (existing) {
      await audit(c, 'volume.open', { resourceType: 'volume', resourceId: existing.id });
      const counts = await liveMountCounts([existing.id]);
      return c.json(serializeVolume(existing, counts.get(existing.id) ?? 0), 200);
    }
    try {
      const vol = await createVolume(auth.orgId, { name, syncMode, author: authorOf(auth) });
      await audit(c, 'volume.create', { resourceType: 'volume', resourceId: vol.id, metadata: { name: vol.name, via: 'open', sync_mode: syncMode } });
      return c.json(serializeVolume(vol), 201);
    } catch (e) {
      // Lost a create race to another open of the same name: that one is ours too.
      if (e instanceof VolConflict && e.code === 'volume_exists') {
        const again = await resolveVolume(auth.orgId, name);
        if (again) { await audit(c, 'volume.open', { resourceType: 'volume', resourceId: again.id }); return c.json(serializeVolume(again), 200); }
      }
      throw e;
    }
  }))

  .get('/:v', wrap(async (c) => {
    const vol = await loadVolume(c);
    const counts = await liveMountCounts([vol.id]);
    return c.json(serializeVolume(vol, counts.get(vol.id) ?? 0));
  }))

  .patch('/:v', wrap(async (c) => {
    let vol = await loadVolume(c);
    const body = await c.req.json().catch(() => ({}));
    if (body?.sync_mode !== undefined) {
      const mode = body.sync_mode === 'drive' || body.sync_mode === 'git' ? body.sync_mode : null;
      if (!mode) return err(c, 400, 'bad_request', 'sync_mode must be "drive" or "git"');
      if (mode !== vol.syncMode) {
        [vol] = await db.update(volumes).set({ syncMode: mode, updatedAt: new Date() }).where(eq(volumes.id, vol.id)).returning();
        await audit(c, 'volume.update', { resourceType: 'volume', resourceId: vol.id, metadata: { sync_mode: mode } });
        if (mode === 'drive') void scheduleDriveSync(vol.id);
      }
    }
    if (body?.name === undefined || body.name === vol.name) return c.json(serializeVolume(vol));
    const renamed = await renameVolume(vol, body?.name);
    await audit(c, 'volume.rename', { resourceType: 'volume', resourceId: vol.id, metadata: { from: vol.name, to: renamed.name } });
    return c.json(serializeVolume(renamed));
  }))

  .delete('/:v', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await resolveVolume(auth.orgId, c.req.param('v'));
    if (!vol) {
      await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: c.req.param('v'), status: 'error', metadata: { missing: true } });
      if (boolQ(c.req.query('missing_ok'))) return c.body(null, 204);
      return err(c, 404, 'volume_not_found', 'volume not found');
    }
    const r = await deleteVolume(vol);
    if ('busy' in r) {
      await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: vol.id, status: 'denied', metadata: { busy: r.busy.length } });
      const mounts = await mountsWithNames(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt)));
      return err(c, 409, 'volume_busy', 'the volume is mounted; detach it first', { mounts: mounts.filter((m) => r.busy.some((b) => b.id === m.id)) });
    }
    await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: vol.id });
    return c.body(null, 204);
  }))

  .post('/:v/heartbeat', wrap(async (c) => {
    const vol = await loadVolume(c);
    // Called every 30 s by a temporary volume's owner; one audit row each
    // would bury the log (audit-coverage exempts it).
    c.set('audited' as any, true);
    await db.update(volumes).set({ tempHeartbeatAt: new Date() }).where(eq(volumes.id, vol.id));
    return c.body(null, 204);
  }))

  .get('/:v/mounts', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json({ mounts: await mountsWithNames(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt))) });
  }))

  // ── history and tags ──
  .get('/:v/commits', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json(await history(vol, {
      limit: clampInt(c.req.query('limit'), 50, 1, 200), before: c.req.query('before') || null, includeSide: boolQ(c.req.query('include_side')),
    }));
  }))

  .get('/:v/commits/:ref', wrap(async (c) => {
    const vol = await loadVolume(c);
    const commit = await resolveRef(vol, c.req.param('ref'));
    if (!commit) return err(c, 404, 'not_found', 'commit not found');
    const tags = await tagsFor(vol.id, [commit.id]);
    return c.json(serializeCommit(commit, tags.get(commit.id) ?? [], true));
  }))

  .get('/:v/tags', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json({ tags: await listTags(vol) });
  }))

  .put('/:v/tags/:tag', wrap(async (c) => {
    const vol = await loadVolume(c);
    const body = await c.req.json().catch(() => ({}));
    const found = await resolveRef(vol, body?.commit ?? 'head');
    if (!found) return err(c, 404, 'not_found', 'commit not found');
    const commit = await pinnable(vol, found);
    const tag = await putTag(vol, c.req.param('tag'), commit);
    await audit(c, 'volume.tag', { resourceType: 'volume', resourceId: vol.id, metadata: { tag: tag.name, commit_id: commit.id } });
    return c.json(serializeTag(tag));
  }))

  .delete('/:v/tags/:tag', wrap(async (c) => {
    const vol = await loadVolume(c);
    const gone = await deleteTag(vol, c.req.param('tag'));
    await audit(c, 'volume.untag', { resourceType: 'volume', resourceId: vol.id, status: gone ? 'ok' : 'error', metadata: { tag: c.req.param('tag') } });
    if (!gone) return err(c, 404, 'not_found', 'tag not found');
    return c.body(null, 204);
  }))

  .post('/:v/restore', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.to !== 'string' || !body.to) return err(c, 400, 'bad_request', 'to is required (a commit id, a tag or head)');
    const found = await resolveRef(vol, body.to);
    if (!found) return err(c, 404, 'not_found', 'commit not found');
    const to = await pinnable(vol, found);
    const row = await restoreVolume(vol, to, authorOf(auth));
    await audit(c, 'volume.restore', { resourceType: 'volume', resourceId: vol.id, metadata: { to: to.id, commit_id: row.id } });
    return c.json(serializeCommit(row));
  }))

  .post('/:v/fork', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const body = await c.req.json().catch(() => ({}));
    const found = await resolveRef(vol, body?.at ?? 'head');
    if (!found) return err(c, 404, 'not_found', 'commit not found');
    const at = await pinnable(vol, found);
    const fork = await forkVolume(vol, at, body?.name, authorOf(auth));
    await audit(c, 'volume.fork', { resourceType: 'volume', resourceId: fork.id, metadata: { from: vol.id, at: at.id } });
    return c.json(serializeVolume(fork), 201);
  }))

  // ── files (no sandbox) ──
  .get('/:v/files', wrap(async (c) => {
    const vol = await loadVolume(c);
    const at = await refForRead(vol, c.req.query('at'));
    const res = await listFiles(vol, at, {
      path: normalizeVolPath(c.req.query('path') ?? '/'), recursive: boolQ(c.req.query('recursive')),
      limit: clampInt(c.req.query('limit'), 1000, 1, 10_000), cursor: c.req.query('cursor'),
    });
    c.header('X-Pt-Commit', at.id);
    return c.json(res);
  }))

  .get('/:v/files/stat', wrap(async (c) => {
    const vol = await loadVolume(c);
    const at = await refForRead(vol, c.req.query('at'));
    const res = await statFile(vol, at, normalizeVolPath(c.req.query('path')));
    c.header('X-Pt-Commit', at.id);
    return c.json(res);
  }))

  .get('/:v/files/content', wrap(async (c) => {
    const vol = await loadVolume(c);
    const at = await refForRead(vol, c.req.query('at'));
    const upstream = await readFile(vol, at, normalizeVolPath(c.req.query('path')), c.req.header('range'));
    const headers = new Headers({ 'content-type': 'application/octet-stream', 'x-pt-commit': at.id });
    for (const h of ['content-length', 'content-range', 'etag', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
  }))

  .put('/:v/files/content', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const path = normalizeVolPath(c.req.query('path'));
    if (!path) return err(c, 400, 'bad_request', 'path must name a file, not the root');
    const declared = c.req.header('content-length');
    const len = declared === undefined ? undefined : Number(declared);
    if (len !== undefined && (!Number.isFinite(len) || len > SINGLE_PUT_MAX_BYTES)) {
      return err(c, 413, 'payload_too_large', `a single write is capped at ${SINGLE_PUT_MAX_BYTES} bytes; use the upload protocol`, { max_bytes: SINGLE_PUT_MAX_BYTES });
    }
    const modeRaw = c.req.query('mode');
    const mode = modeRaw === undefined ? 0o644 : Number.parseInt(modeRaw, modeRaw.startsWith('0') ? 8 : 10);
    if (!Number.isFinite(mode) || mode < 0 || mode > 0o7777) return err(c, 400, 'bad_request', 'mode must be an octal permission like 0644');
    // Without a declared length the body is buffered here, bounded by the cap.
    // A small body is buffered too: the gateway call can then be sent again
    // when its host is restarting, which a consumed stream cannot.
    let body: ReadableStream<Uint8Array> | Uint8Array;
    if (len === undefined || len <= BUFFERED_WRITE_MAX_BYTES) {
      const buf = new Uint8Array(await c.req.arrayBuffer());
      if (buf.byteLength > SINGLE_PUT_MAX_BYTES) return err(c, 413, 'payload_too_large', 'use the upload protocol', { max_bytes: SINGLE_PUT_MAX_BYTES });
      body = buf;
    } else {
      body = c.req.raw.body ?? new Uint8Array();
    }
    const r = await writeFile(vol, authorOf(auth), path, body, { overwrite: boolQ(c.req.query('overwrite'), true), mode, contentLength: len });
    await audit(c, 'volume.file.write', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, commit_id: r.commit_id, outcome: r.outcome } });
    return c.json({ ...withoutExtra(r), path: `/${path}`, size: Number(r.extra.size ?? len ?? 0), version: r.extra.version ?? r.commit_id }, 201);
  }))

  .post('/:v/files/upload', wrap(async (c) => {
    const vol = await loadVolume(c);
    const plan = normalizePlan(await c.req.json().catch(() => null));
    const r = await planUpload(vol, plan);
    await audit(c, 'volume.upload.plan', { resourceType: 'volume', resourceId: vol.id, metadata: { upload_id: r.upload_id, files: plan.files.length, missing: r.missing.length } });
    return c.json(r);
  }))

  .put('/:v/files/upload/:uploadId/blocks/:sha', wrap(async (c) => {
    const vol = await loadVolume(c);
    const sha = c.req.param('sha');
    if (!/^[0-9a-f]{64}$/.test(sha)) return err(c, 400, 'bad_request', 'block name must be a lowercase sha256');
    const len = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(len) && len > BLOCK_MAX_BYTES) return err(c, 413, 'payload_too_large', 'a block is at most 1 MiB', { max_bytes: BLOCK_MAX_BYTES });
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (buf.byteLength > BLOCK_MAX_BYTES) return err(c, 413, 'payload_too_large', 'a block is at most 1 MiB', { max_bytes: BLOCK_MAX_BYTES });
    // Per-MiB data-plane traffic: one audit row per block would bury the log.
    c.set('audited' as any, true);
    await putUploadBlock(vol, c.req.param('uploadId'), sha, buf);
    return c.body(null, 204);
  }))

  .post('/:v/files/upload/:uploadId/commit', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const r = await commitUpload(vol, authorOf(auth), c.req.param('uploadId'));
    await audit(c, 'volume.upload.commit', { resourceType: 'volume', resourceId: vol.id, metadata: { upload_id: c.req.param('uploadId'), commit_id: r.commit_id, files: r.files } });
    return c.json({ ...withoutExtra(r), files: r.files });
  }))

  .post('/:v/files/copy', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const b = await c.req.json().catch(() => ({}));
    const r = await mutateFiles(vol, authorOf(auth), [{ op: 'copy', src: normalizeVolPath(b?.src), dst: normalizeVolPath(b?.dst), recursive: b?.recursive === true, overwrite: b?.overwrite === true }]);
    await audit(c, 'volume.file.copy', { resourceType: 'volume', resourceId: vol.id, metadata: { src: b?.src, dst: b?.dst, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }))

  .post('/:v/files/move', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const b = await c.req.json().catch(() => ({}));
    const r = await mutateFiles(vol, authorOf(auth), [{ op: 'move', src: normalizeVolPath(b?.src), dst: normalizeVolPath(b?.dst), overwrite: b?.overwrite === true }]);
    await audit(c, 'volume.file.move', { resourceType: 'volume', resourceId: vol.id, metadata: { src: b?.src, dst: b?.dst, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }))

  .delete('/:v/files', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const path = normalizeVolPath(c.req.query('path'));
    if (!path) return err(c, 400, 'bad_request', 'the volume root cannot be removed');
    const r = await mutateFiles(vol, authorOf(auth), [{ op: 'remove', path, recursive: boolQ(c.req.query('recursive')) }]);
    await audit(c, 'volume.file.remove', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }));

// ── /v1/sandboxes/{id}/volumes ─────────────────────────────────────────────

async function loadSandbox(c: any) {
  const auth = c.get('auth') as AuthCtx;
  const [sbx] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, c.req.param('id')), orgScope(auth, sandboxes))).limit(1);
  if (!sbx || sbx.deletedAt) throw new VolConflict(404, 'sandbox_not_found', 'sandbox not found');
  return sbx;
}

/**
 * `{mount}`: a mount id, or an absolute mount path URL-encoded as one segment
 * (%2Fdata). The router has already decoded it once; decoding again would turn
 * a literal '%' in a path into something else.
 */
function mountParam(c: any): string {
  return c.req.param('mount') as string;
}

/**
 * Turn a failed host command into the API error the host named in
 * `result.code`. Only a coded refusal carries the host's own message: those
 * are written for the caller. Anything else is an error string from the
 * host's plumbing (the hypervisor, the volume daemon, the guest agent) and
 * stays in the command row for operators; the caller gets what to do next.
 */
function hostFailure(cmd: { result: unknown; errorMessage: string | null }, fallback: 'commit_failed' | 'unavailable'): VolConflict {
  const r = (cmd.result ?? {}) as Record<string, any>;
  const msg = cmd.errorMessage ?? r.error ?? 'the host could not complete the volume operation';
  switch (r.code) {
    case 'volume_busy': return new VolConflict(409, 'volume_busy', msg, { holders: Array.isArray(r.holders) ? r.holders : [] });
    case 'sub_path_too_large': return new VolConflict(422, 'sub_path_too_large', msg, { max_bytes: cfgNumber(K.VOL_SUBDIR_MAX_BYTES), bytes: Number(r.bytes ?? 0) });
    case 'read_only_mount': return new VolConflict(409, 'read_only_mount', msg);
    case 'template_lacks_volume_support': return new VolConflict(409, 'template_lacks_volume_support', msg);
    // The guest refused the mount path itself: the caller picks another.
    // (The host's message is "<code>: <what the guest said>".)
    case 'mount_path_in_use': return new VolConflict(409, 'path_exists', `${stripCode(msg, r.code)}; mount the volume at another path`);
    case 'mount_path_not_directory': return new VolConflict(409, 'not_a_directory', stripCode(msg, r.code));
    case 'mount_path_invalid': return new VolConflict(400, 'bad_request', stripCode(msg, r.code));
    // A detach, stop or delete took the mount while this command waited.
    case 'mount_gone': return new VolConflict(404, 'mount_not_found', 'the mount was detached, or its sandbox stopped, while the operation waited');
    case 'commit_failed': return new VolConflict(503, 'commit_failed', 'the commit did not complete; retry', { retryable: true });
    default: return fallback === 'commit_failed'
      ? new VolConflict(503, 'commit_failed', 'the volume operation did not complete; retry', { retryable: true })
      : new VolConflict(503, 'unavailable', 'the volume could not be attached; retry', { retryable: true });
  }
}

const stripCode = (msg: string, code: string) => (msg.startsWith(`${code}: `) ? msg.slice(code.length + 2) : msg);

/**
 * The commit this mount landed during a discarding detach, if any. A commit
 * already running when the detach arrived finishes before the device closes;
 * the answer names it rather than claim nothing was committed.
 */
async function commitLandedSince(m: { id: string; volumeId: string }, since: Date): Promise<CommitResultApi | null> {
  const [row] = await db.select({ id: volumeCommits.id, onHead: volumeCommits.onHead }).from(volumeCommits)
    .where(and(eq(volumeCommits.volumeId, m.volumeId), eq(volumeCommits.mountId, m.id), gte(volumeCommits.createdAt, since)))
    .orderBy(desc(volumeCommits.createdAt)).limit(1);
  if (!row) return null;
  const [vol] = await db.select({ head: volumes.headCommitId }).from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
  return toCommitResult({ commit_id: row.id, outcome: row.onHead ? 'fast' : 'queued', head_commit_id: vol?.head ?? row.id });
}

/** HostCommitResult → CommitResult, waiting for the merge when the commit was queued. */
async function hostCommitToApi(volumeId: string, r: any): Promise<CommitResultApi | null> {
  if (!r || !r.commitId) return null;
  const base = toCommitResult({
    commit_id: r.commitId, outcome: r.outcome, head_commit_id: r.headCommitId,
    overwritten: splitOverwritten(r.overwritten).overwritten, skipped: splitOverwritten(r.skipped).skipped,
    overwritten_count: r.overwrittenCount ?? 0, duration_ms: r.durationMs ?? 0,
  });
  if (base.outcome === 'queued' && r.mergeJobId) {
    const merged = await awaitMerge(volumeId, r.mergeJobId, r.commitId, 30_000);
    if (merged) return { ...base, ...merged };
  }
  return base;
}

async function enqueueTx(hostId: string, sandboxId: string, op: string, payload: unknown, tx: any): Promise<string> {
  return enqueueHostCommand({ hostId, sandboxId, op, payload } as any, tx);
}

export const sandboxVolumesRoute = new Hono<Env>()
  .use('/:id/volumes', async (c, next) => {
    const auth = c.get('auth');
    if (!auth || !volV1Enabled(auth.orgId)) return err(c, 404, 'not_found', 'no such route');
    return next();
  })
  .use('/:id/volumes/*', async (c, next) => {
    const auth = c.get('auth');
    if (!auth || !volV1Enabled(auth.orgId)) return err(c, 404, 'not_found', 'no such route');
    return next();
  })

  .get('/:id/volumes', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    return c.json({ mounts: await mountsWithNames(and(eq(volumeMounts.sandboxId, sbx.id), isNull(volumeMounts.unmountedAt))) });
  }))

  .get('/:id/volumes/:mount', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'not_found', 'mount not found');
    const [row] = await mountsWithNames(eq(volumeMounts.id, m.id));
    return c.json(row);
  }))

  .post('/:id/volumes/:mount', wrap(async (c) => {
    const auth = c.get('auth');
    const sbx = await loadSandbox(c);
    const body = await c.req.json().catch(() => ({}));
    const raw = mountParam(c);
    if (raw.startsWith('/') && typeof body?.mount_path === 'string' && body.mount_path !== raw) {
      return err(c, 400, 'bad_request', 'the mount path in the URL and mount_path in the body disagree');
    }
    const mountPath = validateGuestMountPath(raw.startsWith('/') ? raw : body?.mount_path);
    if (sbx.state !== 'running' || !sbx.hostId) return err(c, 409, 'sandbox_not_running', 'sandbox is not running');
    if (typeof body?.volume !== 'string' || !body.volume) return err(c, 400, 'bad_request', 'volume is required');
    if (!mountScopeAllowed(auth, [{ readOnly: body.read_only === true }])) {
      const required = `volumes:${body.read_only === true ? 'read' : 'write'}`;
      return c.json({ error: `mounting a volume needs the ${required} scope`, code: 'insufficient_scope', required }, 403);
    }
    if ((await templateVolumeSupport(sbx.templateId)) === false) {
      return err(c, 409, 'template_lacks_volume_support', "this sandbox's template was built before volumes were available; build a new template from any image (for example `pt template build my-template --image ubuntu:24.04 --wait`) and create the sandbox from it; see the Templates docs", { template_id: sbx.templateId });
    }
    const [prepared] = await prepareMounts(auth.orgId, [{ mountPath, volume: body.volume, readOnly: body.read_only === true, subdir: normalizeSubdir(body.subdir) }], { subimageWaitMs: MOUNT_WAIT_MS });
    if (!(await hostCanMount(sbx.hostId, prepared!.vol.storageConfigFingerprint))) {
      return err(c, 409, 'conflict', "this sandbox's host cannot mount this volume; stop and start the sandbox to move it to a host that can");
    }
    const limit = Math.min(MAX_MOUNTS_PER_SANDBOX, volLimits(auth.orgId).volMaxMountsPerSandbox);
    let hostId = '';
    const out = await db.transaction(async (tx: any) => {
      const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) throw new VolConflict(409, 'sandbox_not_running', 'sandbox is not running');
      const live = await tx.select().from(volumeMounts).where(and(eq(volumeMounts.sandboxId, sbx.id), isNull(volumeMounts.unmountedAt)));
      if (live.length >= limit) throw new VolConflict(403, 'quota_exceeded', `a sandbox may have at most ${limit} volume mounts`, { limit: 'mounts', max: limit });
      const clash = live.find((m: any) => volumeMountPathsOverlap(m.mountPath, mountPath));
      if (clash) throw new VolConflict(409, 'path_exists', `mount path ${mountPath} is used by ${clash.mountPath}`, { path: clash.mountPath });
      const [row] = await tx.insert(volumeMounts).values({
        id: newMountId(), volumeId: prepared!.vol.id, orgId: auth.orgId, sandboxId: sbx.id, hostId: locked.hostId, mountPath,
        subPath: prepared!.subPath, readOnly: prepared!.readOnly, generation: 1, baseCommitId: prepared!.baseCommitId,
        mountedCommitId: prepared!.commit.commitId, state: 'pending',
      }).returning();
      const cmd = await enqueueTx(locked.hostId, sbx.id, 'volume.mount', { sandboxId: sbx.id, mount: volMountPayload(row, prepared!.commit, await hostVolV(locked.hostId, tx), prepared!.vol.syncMode) }, tx);
      await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, row.id));
      hostId = locked.hostId;
      return { row, cmd };
    });
    wakeHost(hostId);
    await audit(c, 'sandbox.volume.attach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: out.row.id, volume_id: prepared!.vol.id, mount_path: mountPath, read_only: prepared!.readOnly } });
    const cmd = await waitForCommand(out.cmd, MOUNT_WAIT_MS);
    if (cmd?.status === 'failed') throw hostFailure(cmd, 'unavailable');
    const [row] = await mountsWithNames(eq(volumeMounts.id, out.row.id));
    return c.json(row, cmd?.status === 'done' ? 201 : 202);
  }))

  .delete('/:id/volumes/:mount', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'not_found', 'mount not found');
    const commit = !m.readOnly && boolQ(c.req.query('commit'), true);
    if (m.state === 'unflushed') {
      await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, status: 'error', metadata: { mount_id: m.id, unflushed: true } });
      throw new VolConflict(503, 'commit_failed', 'the mount has changes that are not yet committed; retry once they flush', { retryable: true });
    }
    const attached = ['mounted', 'pulling', 'pending'].includes(m.state);
    // A sandbox between states (stopping, starting, restoring) has a host
    // command deciding this mount right now: a stop's final commit, a boot's
    // device. Ended here, the row answered commit:null while the stop's
    // final commit still landed, or left a booting guest a device nothing
    // tracked. Once the sandbox settles the detach goes through.
    if (attached && sbx.hostId && sbx.state !== 'running' && !SETTLED_STOPPED_STATES.has(sbx.state)) {
      throw new VolConflict(409, 'sandbox_not_running', `the sandbox is ${sbx.state}; retry the detach once it is running or stopped`, { state: sbx.state, retryable: true });
    }
    // Not attached to a running guest: its final commit already ran (parked)
    // or there is nothing to flush (pending, failed, lost). End the row.
    // Every write below is guarded by the state read above: a start, stop or
    // pull that moved the mount in between (a boot re-pointing it to pending,
    // a stop parking it) must not be overwritten by a decision made on the
    // state before it.
    const changed = () => new VolConflict(409, 'mount_state_changed', 'the mount changed state while the detach was deciding; retry', { retryable: true });
    if (sbx.state !== 'running' || !sbx.hostId || !attached) {
      const ended = await db.update(volumeMounts).set({ state: 'unmounted', unmountedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(volumeMounts.id, m.id), isNull(volumeMounts.unmountedAt), eq(volumeMounts.state, m.state))).returning({ id: volumeMounts.id });
      if (!ended.length) {
        const [now] = await db.select({ ended: volumeMounts.unmountedAt }).from(volumeMounts).where(eq(volumeMounts.id, m.id)).limit(1);
        if (now && !now.ended) throw changed();
      }
      await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id } });
      return c.json({ commit: null });
    }
    const { cmdId, since } = await db.transaction(async (tx: any) => {
      const [{ now }] = await tx.execute(sql`SELECT now() AS now`) as Array<{ now: Date | string }>;
      const id = await enqueueTx(sbx.hostId!, sbx.id, 'volume.unmount', { sandboxId: sbx.id, mountId: m.id, commit }, tx);
      // commandId names the detach: a late 'unmounted' report of this mount
      // ends it (mounts.ts detachRequested) instead of parking it.
      const moved = await tx.update(volumeMounts).set({ state: 'unmounting', commandId: id, updatedAt: new Date() })
        .where(and(eq(volumeMounts.id, m.id), isNull(volumeMounts.unmountedAt), eq(volumeMounts.state, m.state))).returning({ id: volumeMounts.id });
      if (!moved.length) throw changed(); // rolls the command back too
      return { cmdId: id, since: new Date(now) };
    });
    wakeHost(sbx.hostId);
    await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, commit } });
    const cmd = await waitForCommand(cmdId, DETACH_WAIT_MS);
    if (!cmd) {
      // The final commit is still running on the host. The row settles when
      // the command ends (or, if it never reports, via the vol reapers).
      const [row] = await mountsWithNames(eq(volumeMounts.id, m.id));
      return c.json({ commit: null, mount: row, command_id: cmdId }, 202);
    }
    if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
    const final = await hostCommitToApi(m.volumeId, (cmd.result as any)?.finalCommit);
    return c.json({ commit: final ?? (commit ? null : await commitLandedSince(m, since)) });
  }))

  .post('/:id/volumes/:mount/commit', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'not_found', 'mount not found');
    if (m.readOnly) return err(c, 409, 'read_only_mount', 'a read-only mount has nothing to commit');
    if (sbx.state !== 'running' || !sbx.hostId || m.state !== 'mounted') return err(c, 409, 'sandbox_not_running', 'the mount is not attached to a running sandbox');
    const body = await c.req.json().catch(() => ({}));
    const cmdId = await enqueueHostCommand({ hostId: sbx.hostId, sandboxId: sbx.id, op: 'volume.commit', payload: { sandboxId: sbx.id, mountId: m.id, reason: 'api' } });
    await audit(c, 'sandbox.volume.commit', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, command_id: cmdId } });
    if (body?.wait === false) return c.json({ command_id: cmdId }, 202);
    const cmd = await waitForCommand(cmdId, COMMIT_WAIT_MS);
    if (!cmd) throw new VolConflict(503, 'commit_failed', 'the commit is still running; poll the mount', { retryable: true, command_id: cmdId });
    if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
    const r = (cmd.result ?? {}) as any;
    const res = await hostCommitToApi(m.volumeId, r);
    return c.json(res ?? toCommitResult({ commit_id: m.baseCommitId ?? '', outcome: 'noop', head_commit_id: r.headCommitId ?? '' }));
  }))

  .post('/:id/volumes/:mount/pull', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'not_found', 'mount not found');
    if (sbx.state !== 'running' || !sbx.hostId || m.state !== 'mounted') return err(c, 409, 'sandbox_not_running', 'the mount is not attached to a running sandbox');
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
    const head = vol?.headCommitId ? await commitById(vol.headCommitId) : null;
    if (!vol || !head) return err(c, 404, 'volume_not_found', 'volume not found');
    let headRef = refOf(head);
    if (m.subPath) {
      const derived = await ensureSubimage(vol, head, m.subPath, MOUNT_WAIT_MS);
      if (!derived) throw new VolConflict(503, 'unavailable', 'the head is still being prepared for this sub_path mount', { retry_after: 2 });
      headRef = derived;
    }
    const cmdId = await db.transaction(async (tx: any) => {
      await tx.update(volumeMounts).set({ state: 'pulling', updatedAt: new Date() }).where(and(eq(volumeMounts.id, m.id), eq(volumeMounts.state, 'mounted')));
      return enqueueTx(sbx.hostId!, sbx.id, 'volume.pull', { sandboxId: sbx.id, mountId: m.id, head: headRef }, tx);
    });
    wakeHost(sbx.hostId);
    await audit(c, 'sandbox.volume.pull', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, head: head.id } });
    const cmd = await waitForCommand(cmdId, COMMIT_WAIT_MS);
    if (!cmd) throw new VolConflict(503, 'commit_failed', 'the pull is still running', { retryable: true, command_id: cmdId });
    if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
    const r = (cmd.result ?? {}) as any;
    await waitUntil(mountKey(m.id), 2_000, async () => {
      const [row] = await db.select({ s: volumeMounts.state }).from(volumeMounts).where(eq(volumeMounts.id, m.id)).limit(1);
      return row?.s !== 'pulling' ? true : null;
    });
    return c.json({
      commit: await hostCommitToApi(m.volumeId, r.commit), head_commit_id: head.id,
      mounted_commit_id: r.mountedCommitId ?? headRef.commitId, generation: Number(r.generation ?? m.generation + 1),
    });
  }));

