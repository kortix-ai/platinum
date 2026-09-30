// File access with no sandbox (contract 4.3): every read goes to the volume's
// gateway host against one commit's index; every mutation is one commit the
// gateway builds on a scratch overlay over the head, and the CP then runs the
// head compare-and-set in-process with base = the head it read. A mutation that
// lost the race to a mount commit becomes a side commit and is merged; the
// request waits (up to 30 s) for that merge so the caller sees the final head.

import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes, volumeCommitIntents } from '../db/schema';
import { newCommitId, normalizeVolPath, apiPath } from './paths';
import { beginIntent, commitById, finishIntent, mergeJobState, refOf, submitCommit, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { gatewayCall, ensureGateway, pickGatewayHost, refQuery, GatewayError } from './gateway';
import { reserveStoredBytes, splitOverwritten, type Author } from './service';
import { headKey, waitUntil } from './events';
import type { CommitRef } from './format';

export const MERGE_WAIT_MS = 30_000;

export type MutationResult = {
  commit: CommitRef; logicalBytes: number; fileCount: number; stats?: Record<string, unknown>;
  overwritten?: Array<{ path: string; reason: string }>; skipped?: Array<{ path: string; reason: string }>;
  base?: CommitRef; [k: string]: unknown;
};

export type CommitResultApi = {
  commit_id: string; outcome: 'fast' | 'merged' | 'queued' | 'noop'; head_commit_id: string;
  overwritten: Array<{ path: string; reason: string }>; skipped: Array<{ path: string; reason: string }>;
  overwritten_count: number; duration_ms: number;
};

async function headOf(vol: VolumeRecord): Promise<CommitRecord> {
  const [fresh] = await db.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1);
  if (!fresh || fresh.deletedAt || !fresh.headCommitId) throw new VolConflict(404, 'volume_not_found', 'volume not found');
  Object.assign(vol, fresh);
  const head = await commitById(fresh.headCommitId);
  if (!head) throw new VolConflict(503, 'unavailable', 'volume head is missing');
  return head;
}

/**
 * Wait for a queued commit's merge. `merged` with the side commit's
 * overwritten/skipped lists when it lands in time, else `queued` as it stands.
 */
export async function awaitMerge(volumeId: string, jobId: string, commitId: string, waitMs: number): Promise<Pick<CommitResultApi, 'outcome' | 'head_commit_id' | 'overwritten' | 'skipped' | 'overwritten_count'> | null> {
  const done = await waitUntil(headKey(volumeId), waitMs, async () => {
    const st = await mergeJobState(jobId);
    return st && st.state !== 'pending' ? st : null;
  });
  if (!done) return null;
  if (done.state === 'failed') throw new VolConflict(503, 'commit_failed', `merging the commit failed: ${done.job.error ?? 'unknown error'}`, { retryable: true });
  const side = await commitById(commitId);
  const { overwritten, skipped } = splitOverwritten(side?.overwritten);
  return { outcome: 'merged', head_commit_id: done.job.resultCommitId!, overwritten, skipped, overwritten_count: side?.overwrittenCount ?? 0 };
}

/**
 * One gateway mutation as one commit: open an intent on the gateway host, let
 * the gateway build the image, CAS it onto the head, and wait for a merge when
 * the head moved underneath.
 */
async function mutate(vol: VolumeRecord, author: Author, run: (base: CommitRecord, commitId: string) => Promise<MutationResult>, preset?: { base: CommitRecord; commitId: string }, adding = 0): Promise<CommitResultApi & { extra: MutationResult }> {
  const t0 = Date.now();
  const base = preset?.base ?? await headOf(vol);
  const commitId = preset?.commitId ?? newCommitId();
  const gw = await ensureGateway(vol);
  // An upload commit was budgeted (and its intent opened) when it was
  // planned; this only renews that intent. A write reserves its bytes now.
  const intent = preset
    ? await beginIntent({ volumeId: vol.id, orgId: vol.orgId, hostId: gw.id, commitId, baseCommitId: base.id })
    : await reserveStoredBytes(vol, adding, { hostId: gw.id, commitId, baseCommitId: base.id });
  const tPrep = Date.now() - t0;
  let res: MutationResult;
  try { res = await run(base, commitId); }
  catch (e) { await finishIntent(intent.intentId, 'released').catch(() => {}); throw e; }
  const tRun = Date.now() - t0;
  const out = (r: Partial<CommitResultApi>): CommitResultApi & { extra: MutationResult } => ({
    commit_id: r.commit_id ?? commitId, outcome: r.outcome ?? 'fast', head_commit_id: r.head_commit_id ?? base.id,
    overwritten: r.overwritten ?? [], skipped: r.skipped ?? [], overwritten_count: r.overwritten_count ?? 0,
    duration_ms: Date.now() - t0, extra: res,
  });
  if (res.commit.imageSha === base.imageSha && res.commit.indexSha === base.indexSha) {
    await finishIntent(intent.intentId, 'released').catch(() => {});
    return out({ commit_id: base.id, outcome: 'noop', head_commit_id: vol.headCommitId ?? base.id });
  }
  const sub = await submitCommit({
    volumeId: vol.id, commitId: res.commit.commitId || commitId, baseCommitId: base.id, intentId: intent.intentId,
    imageSha: res.commit.imageSha, indexSha: res.commit.indexSha, sizeBytes: Number(res.commit.sizeBytes),
    logicalBytes: Number(res.logicalBytes ?? 0), fileCount: Number(res.fileCount ?? 0), stats: res.stats ?? {},
    authorKind: author.kind, authorId: author.id, headKind: 'api',
  });
  const { overwritten, skipped } = splitOverwritten([...(res.overwritten ?? []), ...(res.skipped ?? [])]);
  console.log(`[perf] vol mutate ${vol.id} ${sub.outcome} prep=${tPrep}ms gateway=${tRun - tPrep}ms submit=${Date.now() - t0 - tRun}ms total=${Date.now() - t0}ms`);
  if (sub.outcome !== 'queued' || !sub.mergeJobId) {
    return out({ commit_id: sub.commitId, outcome: sub.outcome, head_commit_id: sub.headCommitId, overwritten, skipped, overwritten_count: overwritten.length });
  }
  const merged = await awaitMerge(vol.id, sub.mergeJobId, sub.commitId, MERGE_WAIT_MS);
  return out(merged ? { commit_id: sub.commitId, ...merged } : { commit_id: sub.commitId, outcome: 'queued', head_commit_id: sub.headCommitId });
}

// ── reads ─────────────────────────────────────────────────────────────────

export async function listFiles(vol: VolumeRecord, at: CommitRecord, q: { path: string; recursive: boolean; limit: number; cursor?: string }) {
  const r = await gatewayCall(vol, 'GET', 'ls', {
    query: { ...refQuery(refOf(at)), path: apiPath(q.path), recursive: q.recursive ? '1' : '0', limit: String(q.limit), cursor: q.cursor || undefined },
  });
  return { entries: (r?.entries ?? []).map(entryOut), next_cursor: r?.nextCursor ?? null, commit_id: at.id };
}

const entryOut = (e: any) => ({ path: e.path, type: e.type, size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0) });

export async function statFile(vol: VolumeRecord, at: CommitRecord, path: string) {
  const e = await gatewayCall(vol, 'GET', 'stat', { query: { ...refQuery(refOf(at)), path: apiPath(path) } });
  return {
    ...entryOut(e), mode: Number(e.mode ?? 0), uid: Number(e.uid ?? 0), gid: Number(e.gid ?? 0),
    symlink_target: e.symlinkTarget ?? null, version: e.version ?? null, commit_id: at.id,
  };
}

/** The gateway's raw response, streamed through. The caller copies status and headers. */
export function readFile(vol: VolumeRecord, at: CommitRecord, path: string, range: string | undefined): Promise<Response> {
  return gatewayCall(vol, 'GET', 'read', {
    query: { ...refQuery(refOf(at)), path: apiPath(path) },
    headers: range ? { range } : {}, raw: true, timeoutMs: 60_000,
  });
}

/**
 * A gateway body passed through with its length enforced. Bun frames a
 * streamed response chunked and drops any Content-Length, so the 200 is on the
 * wire before the first byte and the only failure signal left is a connection
 * that closes before the last chunk. Bun gives exactly that when the stream
 * errors, and the terminating chunk (a complete-looking body) when it ends.
 * So a body that fails, ends short or runs long always errors here: a client
 * can never take a truncated file for a whole one.
 */
export function lengthChecked(body: ReadableStream<Uint8Array> | null, expected: number, what: string): ReadableStream<Uint8Array> {
  if (!body) {
    return new ReadableStream({ start(c) { expected === 0 ? c.close() : c.error(new Error(`${what}: no body, ${expected} bytes expected`)); } });
  }
  const reader = body.getReader();
  let got = 0;
  const fail = (c: ReadableStreamDefaultController<Uint8Array>, why: string) => {
    console.warn(`[vol] ${what}: aborting the response after ${got} of ${expected} bytes: ${why}`);
    c.error(new Error(`${what}: ${why} after ${got} of ${expected} bytes`));
    reader.cancel().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const r = await reader.read().catch((e: any) => new Error(`upstream failed: ${e?.code ?? e?.message ?? e}`));
      if (r instanceof Error) return fail(c, r.message);
      if (r.done) return got === expected ? c.close() : fail(c, 'upstream ended early');
      got += r.value.byteLength;
      if (got > expected) return fail(c, 'upstream sent more than it declared');
      c.enqueue(r.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

// ── mutations ─────────────────────────────────────────────────────────────

export function writeFile(vol: VolumeRecord, author: Author, path: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { overwrite: boolean; mode: number; contentLength?: number }) {
  return mutate(vol, author, (base, commitId) => gatewayCall(vol, 'PUT', 'write', {
    query: { ...refQuery(refOf(base), 'base'), commitId, path: apiPath(path), overwrite: opts.overwrite ? '1' : '0', mode: String(opts.mode) },
    body, write: true, timeoutMs: 300_000,
    headers: opts.contentLength !== undefined ? { 'content-length': String(opts.contentLength) } : {},
  }), undefined, writeReservation(vol, body, opts.contentLength));
}

/**
 * What a write reserves against the stored-bytes budget: its length, or for
 * a streamed body of unknown length the most one file write can add (the
 * volume's size cap). Reserving 0 for an unknown length let any stream
 * through a full budget.
 */
export function writeReservation(vol: Pick<VolumeRecord, 'maxBytes' | 'sizeGb'>, body: ReadableStream<Uint8Array> | Uint8Array, contentLength?: number): number {
  if (contentLength !== undefined && Number.isFinite(contentLength) && contentLength >= 0) return contentLength;
  if (body instanceof Uint8Array) return body.byteLength;
  return Number(vol.maxBytes ?? Number(vol.sizeGb) * 1024 ** 3);
}

export type MutateOp =
  | { op: 'copy'; src: string; dst: string; recursive: boolean; overwrite: boolean }
  | { op: 'move'; src: string; dst: string; overwrite: boolean }
  | { op: 'remove'; path: string; recursive: boolean }
  | { op: 'mkdirs'; path: string };

export function mutateFiles(vol: VolumeRecord, author: Author, ops: MutateOp[]) {
  const wire = ops.map((o) => {
    if (o.op === 'remove' || o.op === 'mkdirs') return { ...o, path: apiPath(o.path) };
    return { ...o, src: apiPath(o.src), dst: apiPath(o.dst) };
  });
  return mutate(vol, author, (base, commitId) => gatewayCall(vol, 'POST', 'mutate', {
    json: { base: refOf(base), commitId, ops: wire }, write: true, timeoutMs: 300_000,
  }));
}

/**
 * Make sure `subPath` exists as a directory at the head, creating the missing
 * chain with one mkdirs commit. Returns the volume as it now stands.
 */
export async function ensureDir(vol: VolumeRecord, subPath: string): Promise<VolumeRecord> {
  const head = await headOf(vol);
  try {
    const st = await statFile(vol, head, subPath);
    if (st.type !== 'dir') throw new VolConflict(409, 'not_a_directory', `${apiPath(subPath)} exists and is not a directory`, { path: apiPath(subPath) });
    return vol;
  } catch (e: any) {
    if (e?.code !== 'path_not_found') throw e;
  }
  await mutateFiles(vol, { kind: 'system', id: null }, [{ op: 'mkdirs', path: subPath }]);
  const [fresh] = await db.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1);
  return fresh ?? vol;
}

// ── uploads ───────────────────────────────────────────────────────────────

export const UPLOAD_MAX_FILES = 10_000;
export const UPLOAD_MAX_BLOCKS = 1_000_000;

export type UploadPlan = {
  overwrite: boolean;
  files: Array<{ path: string; size: number; mode?: number; mtime?: number; blocks: string[] }>;
  dirs: string[];
};

/** Validate and normalize a plan body; throws VolConflict(400) on any bad field. */
export function normalizePlan(body: any): UploadPlan {
  const bad = (m: string) => new VolConflict(400, 'bad_request', m);
  if (!body || typeof body !== 'object') throw bad('body must be an object');
  const files = Array.isArray(body.files) ? body.files : [];
  const dirs = Array.isArray(body.dirs) ? body.dirs : [];
  if (files.length > UPLOAD_MAX_FILES) throw bad(`at most ${UPLOAD_MAX_FILES} files per upload`);
  let blocks = 0;
  const outFiles = files.map((f: any) => {
    if (!f || typeof f !== 'object') throw bad('each file must be an object');
    const size = Number(f.size);
    if (!Number.isSafeInteger(size) || size < 0) throw bad('file size must be a non-negative integer');
    const list = Array.isArray(f.blocks) ? f.blocks : [];
    if (list.length !== Math.ceil(size / 1_048_576)) throw bad(`file ${f.path}: expected ${Math.ceil(size / 1_048_576)} block hashes, got ${list.length}`);
    for (const s of list) if (typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s)) throw bad('block hashes must be lowercase sha256 hex');
    blocks += list.length;
    return {
      path: apiPath(normalizeVolPath(f.path)), size, blocks: list,
      mode: f.mode === undefined ? 0o644 : Number(f.mode), mtime: f.mtime === undefined ? Date.now() : Number(f.mtime),
    };
  });
  if (blocks > UPLOAD_MAX_BLOCKS) throw bad(`at most ${UPLOAD_MAX_BLOCKS} blocks per upload`);
  return { overwrite: body.overwrite === true, files: outFiles, dirs: dirs.map((d: any) => apiPath(normalizeVolPath(d))) };
}

/** Other gateway hosts a plan may try when the volume's gateway is at its upload limit. */
const UPLOAD_SPREAD = 2;

/**
 * A plan's blocks and its commit must reach the gateway that holds it in
 * memory, which is not always the volume's gateway: when that one is full, a
 * plan spreads to another healthy host on the same object store. The intent
 * remembers where it landed.
 */
async function uploadHost(vol: VolumeRecord, uploadId: string): Promise<string | undefined> {
  const [row] = await db.select({ hostId: volumeCommitIntents.hostId }).from(volumeCommitIntents)
    .where(and(eq(volumeCommitIntents.volumeId, vol.id), eq(volumeCommitIntents.uploadId, uploadId))).limit(1);
  return row?.hostId;
}

export async function planUpload(vol: VolumeRecord, plan: UploadPlan) {
  // A plan stages its blocks in the org namespace before any commit exists,
  // so it is bounded by what the volume could ever hold, and its bytes are
  // reserved against the stored-bytes budget until it commits (or for 48 h
  // after it lapses, while its staged blocks wait for the sweep).
  const total = plan.files.reduce((a, f) => a + f.size, 0);
  const maxBytes = Number(vol.maxBytes ?? 0);
  if (maxBytes > 0 && total > maxBytes) {
    throw new VolConflict(403, 'quota_exceeded', `the upload is ${total} bytes; the volume holds at most ${maxBytes}`, { limit: 'bytes', max: maxBytes });
  }
  const base = await headOf(vol);
  const commitId = newCommitId();
  const gw = await ensureGateway(vol);
  // The blocks start arriving before the commit exists; the intent is what
  // keeps the sweep off them.
  const { intentId } = await reserveStoredBytes(vol, total, { hostId: gw.id, commitId, baseCommitId: base.id });
  const body = { json: { base: refOf(base), commitId, ...plan }, write: true, timeoutMs: 120_000 };
  let hostId = gw.id;
  let r: any;
  try {
    const tried = [gw.id];
    for (;;) {
      try {
        r = await gatewayCall(vol, 'POST', 'uploads', { ...body, hostId });
        break;
      } catch (e) {
        // Full (every upload slot or its block budget taken, by whichever
        // orgs): spread to another gateway host rather than fail the org.
        // A per-org refusal (429) is this org's own limit and stands.
        if (!(e instanceof GatewayError) || e.status !== 503 || tried.length > UPLOAD_SPREAD) throw e;
        const next = await pickGatewayHost(vol.storageConfigFingerprint, tried);
        if (!next) throw e;
        tried.push(next.id);
        hostId = next.id;
      }
    }
  } catch (e) {
    await finishIntent(intentId, 'released').catch(() => {});
    throw e;
  }
  await db.update(volumeCommitIntents).set({ uploadId: String(r.uploadId), hostId }).where(eq(volumeCommitIntents.id, intentId));
  return {
    upload_id: r.uploadId as string, missing: (r.missing ?? []) as string[],
    expires_at: r.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
  };
}

export async function putUploadBlock(vol: VolumeRecord, uploadId: string, sha: string, body: Uint8Array) {
  return gatewayCall(vol, 'PUT', `uploads/${encodeURIComponent(uploadId)}/blocks/${sha}`, {
    body, write: true, timeoutMs: 120_000, hostId: await uploadHost(vol, uploadId),
  });
}

export async function commitUpload(vol: VolumeRecord, author: Author, uploadId: string) {
  // The gateway answers with the plan's base and the commit id minted at plan
  // time; mutate() then CASes against exactly that base.
  const built: MutationResult = await gatewayCall(vol, 'POST', `uploads/${encodeURIComponent(uploadId)}/commit`, {
    json: {}, write: true, timeoutMs: 600_000, hostId: await uploadHost(vol, uploadId),
  });
  const base = built.base?.commitId ? await commitById(built.base.commitId) : null;
  if (!base || base.volumeId !== vol.id) throw new VolConflict(503, 'unavailable', 'the upload does not name its base commit');
  const res = await mutate(vol, author, async () => built, { base, commitId: built.commit.commitId });
  return { ...res, files: Number(built.files ?? 0) };
}

/** Normalize an optional commit ref query (`at`) for reads. */
export async function refForRead(vol: VolumeRecord, at: string | undefined): Promise<CommitRecord> {
  const { resolveRef } = await import('./service');
  const c = await resolveRef(vol, at);
  if (!c) throw new VolConflict(404, 'not_found', `commit ${at ?? 'head'} not found`);
  return c;
}
