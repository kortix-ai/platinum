// File access with no sandbox (contract 4.3): every read goes to the volume's
// gateway host against one commit's index; every mutation is one commit the
// gateway builds on a scratch overlay over the head, and the CP then runs the
// head compare-and-set in-process with base = the head it read. A mutation that
// lost the race to a mount commit becomes a side commit and is merged; the
// request waits (up to 30 s) for that merge so the caller sees the final head.

import { and, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes, volumeCommitIntents, volumeMergeJobs } from '../db/schema';
import { COMMIT_ID_RE, newCommitId, normalizeVolPath, apiPath } from './paths';
import { beginIntent, commitById, finishIntent, indexPending, mergeJobState, mergePending, refOf, submitCommit, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { gatewayCall, ensureGateway, pickGatewayHost, refQuery, GatewayError } from './gateway';
import { assertStoredBudget, reserveStoredBytes, splitOverwritten, type Author } from './service';
import { limitRefusal, SINGLE_PUT_MAX_BYTES, volumeSizeCap } from './limits';
import { headKey, waitUntil } from './events';
import type { CommitRef } from './format';
import { withoutClassSlot, writeSlotWaitMs } from './writeSlots';
import { assertNotLostFound, boolField, parseModeValue, parseMtimeValue, type Attribution, type OnBehalfOf } from './validate';
import { entryOut, listEntryOut } from './listEntry';
import type { FilePieces } from './sharedfsFiles';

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

type Preset = { base: CommitRecord; commitId: string; uploadIntent?: boolean };

/**
 * One gateway mutation as one commit: open an intent on the gateway host, let
 * the gateway build the image, CAS it onto the head, and wait for a merge when
 * the head moved underneath.
 */
async function mutate(vol: VolumeRecord, author: Author, run: (base: CommitRecord, commitId: string) => Promise<MutationResult>, preset?: Preset, adding = 0, onHead?: CommitRecord): Promise<CommitResultApi & { extra: MutationResult }> {
  return (await mutateRecorded(vol, author, run, preset, adding, onHead)).result;
}

/**
 * mutate, with the row of the commit its answer names (`record`): the commit
 * it recorded, the one recorded before under the same id, or the base it left
 * alone. Null only when submitCommit could not say.
 */
async function mutateRecorded(vol: VolumeRecord, author: Author, run: (base: CommitRecord, commitId: string) => Promise<MutationResult>, preset?: Preset, adding = 0, onHead?: CommitRecord): Promise<{ result: CommitResultApi & { extra: MutationResult }; record: CommitRecord | null }> {
  const t0 = Date.now();
  const base = preset?.base ?? onHead ?? await headOf(vol);
  assertIndexed(base); // the gateway applies a write to its base's index
  const commitId = preset?.commitId ?? newCommitId();
  const gw = await ensureGateway(vol);
  // An upload commit was budgeted (and its intent opened) when it was
  // planned; this only renews that intent. A write reserves its bytes now.
  // A write's intent opens on the base image it read (409 base_changed when a
  // redaction scrubbed it since); an upload's was opened on its plan's, and
  // submitCommit compares that one (commitUpload).
  const intent = preset
    ? await beginIntent({ volumeId: vol.id, orgId: vol.orgId, hostId: gw.id, commitId, baseCommitId: base.id })
    : await reserveStoredBytes(vol, adding, { hostId: gw.id, commitId, baseCommitId: base.id, baseImageSha: base.imageSha });
  const tPrep = Date.now() - t0;
  const slotsBefore = writeSlotWaitMs();
  let res: MutationResult;
  // An upload's commit is built already (commitUpload): `run` only hands it over.
  try { res = await (preset ? run(base, commitId) : withoutClassSlot(() => run(base, commitId))); }
  catch (e) { await finishIntent(intent.intentId, 'released').catch(() => {}); throw volumeFull(vol, e, adding); }
  const tRun = Date.now() - t0, reslot = writeSlotWaitMs() - slotsBefore;
  const out = (r: Partial<CommitResultApi>): CommitResultApi & { extra: MutationResult } => ({
    commit_id: r.commit_id ?? commitId, outcome: r.outcome ?? 'fast', head_commit_id: r.head_commit_id ?? base.id,
    overwritten: r.overwritten ?? [], skipped: r.skipped ?? [], overwritten_count: r.overwritten_count ?? 0,
    duration_ms: Date.now() - t0, extra: res,
  });
  if (res.commit.imageSha === base.imageSha && res.commit.indexSha === base.indexSha) {
    // On a head that moved, "nothing changed" is only true of the base.
    const moved = onHead !== undefined && (await headOf(vol)).id !== base.id;
    // An upload that changed nothing ends done, as submitCommit's noop ends
    // it: a repeated commit call then answers noop again (recordedAnswer).
    if (moved) {
      await releaseUploadIntent(intent.intentId, null, 'head_moved').catch(() => {});
      throw headMoved(vol);
    }
    await finishIntent(intent.intentId, preset?.uploadIntent ? 'done' : 'released').catch(() => {});
    return { result: out({ commit_id: base.id, outcome: 'noop', head_commit_id: vol.headCommitId ?? base.id }), record: base };
  }
  let sub: Awaited<ReturnType<typeof submitCommit>>;
  try {
    sub = await submitCommit({
      volumeId: vol.id, commitId: res.commit.commitId || commitId, baseCommitId: base.id, baseImageSha: base.imageSha, intentId: intent.intentId,
      requireActiveIntent: preset?.uploadIntent === true, requireHead: onHead !== undefined,
      imageSha: res.commit.imageSha, indexSha: res.commit.indexSha, sizeBytes: Number(res.commit.sizeBytes),
      logicalBytes: Number(res.logicalBytes ?? 0), fileCount: Number(res.fileCount ?? 0), stats: res.stats ?? {},
      authorKind: author.kind, authorId: author.id, headKind: 'api',
      onBehalfOf: author.onBehalfOf ?? null, message: author.message ?? null,
    });
  } catch (e) {
    // Bound to the head: released, and why, in one statement (a call that
    // waits for this upload to end reads both at once). base_changed: the
    // build carries the old image, and so would every retry of it; its
    // intent ends with it.
    if (onHead) await releaseUploadIntent(intent.intentId, null, isHeadMoved(e) ? 'head_moved' : undefined).catch(() => {});
    else if (e instanceof VolConflict && (e.code === 'base_changed' || e.code === 'volume_converting')) await finishIntent(intent.intentId, 'released').catch(() => {});
    throw e;
  }
  const { overwritten, skipped } = splitOverwritten([...(res.overwritten ?? []), ...(res.skipped ?? [])]);
  const overwrittenCount = Math.max(overwritten.length, Number(res.overwrittenCount ?? 0));
  console.log(`[perf] vol mutate ${vol.id} ${sub.outcome} prep=${tPrep}ms gateway=${tRun - tPrep - reslot}ms submit=${Date.now() - t0 - tRun}ms total=${Date.now() - t0}ms slots=${writeSlotWaitMs()}ms ${commitId}`);
  const record = sub.record ?? null;
  if (sub.outcome !== 'queued' || !sub.mergeJobId) {
    return { result: out({ commit_id: sub.commitId, outcome: sub.outcome, head_commit_id: sub.headCommitId, overwritten, skipped, overwritten_count: overwrittenCount }), record };
  }
  const { mergeJobId } = sub, tMerge = Date.now();
  const merged = await withoutClassSlot(() => awaitMerge(vol.id, mergeJobId, sub.commitId, MERGE_WAIT_MS)
    .finally(() => console.log(`[perf] vol merge wait ${vol.id} ${sub.commitId} ${Date.now() - tMerge}ms`)));
  // What this request replaced on purpose (overwrite) stays in the answer
  // next to what its merge replaced.
  return { result: out(merged
    ? { commit_id: sub.commitId, ...merged, overwritten: [...overwritten, ...merged.overwritten], overwritten_count: overwrittenCount + merged.overwritten_count }
    : { commit_id: sub.commitId, outcome: 'queued', head_commit_id: sub.headCommitId, overwritten, skipped, overwritten_count: overwrittenCount }), record };
}

/**
 * The gateway's "the volume is full" (ENOSPC in the volume's filesystem) with
 * the numbers of the limit it hit: the volume's size, what it held at the
 * base, and what the write asked for when that is known.
 */
export function volumeFull(vol: VolumeRecord, e: unknown, requested?: number): unknown {
  if (!(e instanceof GatewayError) || e.code !== 'quota_exceeded' || (e.extra as Record<string, unknown>)?.limit !== 'bytes') return e;
  const max = volumeSizeCap(vol);
  const used = Number(vol.logicalBytes ?? 0);
  return limitRefusal(e.status, e.code, 'bytes', { max, used, ...(requested ? { requested } : {}) },
    `the volume is full: it holds ${used} of ${max} bytes. Remove files or use another volume`, { ...e.extra, limit: 'bytes' });
}

// ── reads ─────────────────────────────────────────────────────────────────

export async function listFiles(vol: VolumeRecord, at: CommitRecord, q: { path: string; recursive: boolean; limit: number; cursor?: string }) {
  const r = await gatewayCall(vol, 'GET', 'ls', {
    query: { ...refQuery(refOf(at)), path: apiPath(q.path), recursive: q.recursive ? '1' : '0', limit: String(q.limit), cursor: q.cursor || undefined },
  });
  return { entries: (r?.entries ?? []).map(listEntryOut), next_cursor: r?.nextCursor ?? null, commit_id: at.id };
}



export type DiffSide = { nlink?: number; type: string; size: number; mode: number; mtime: number };
export type DiffChangeApi = {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string; old_path: string | null; type: string;
  before: DiffSide | null; after: DiffSide | null;
};

const diffSide = (m: any): DiffSide | null => m
  ? { ...(m.nlink !== undefined ? { nlink: Number(m.nlink) } : {}), type: String(m.type ?? 'other'), size: Number(m.size ?? 0), mode: Number(m.mode ?? 0), mtime: Number(m.mtime ?? 0) }
  : null;

/** The gateway's change row, as the public snake_case shape. */
export const diffChangeOut = (c: any): DiffChangeApi => ({
  status: c.status, path: c.path, old_path: c.oldPath ?? null, type: String(c.type ?? 'other'),
  before: diffSide(c.before), after: diffSide(c.after),
});

/**
 * The file-level changes from one commit to another, compared on the
 * gateway from the two commits' indexes (no file data is read). One page,
 * sorted by path; `cursor` is the last path of the previous page.
 */
export async function diffCommits(vol: VolumeRecord, from: CommitRecord, to: CommitRecord, q: { path: string; limit: number; cursor?: string; conversion?: boolean }) {
  const r = await gatewayCall(vol, 'GET', 'diff', {
    query: {
      ...refQuery(refOf(from), 'from'), ...refQuery(refOf(to), 'to'), conversion: q.conversion ? '1' : undefined,
      path: apiPath(q.path), limit: String(q.limit), cursor: q.cursor || undefined,
    },
  });
  return {
    ...(q.conversion ? { conversion: r?.conversion === true } : {}),
    from_commit_id: from.id, to_commit_id: to.id,
    changes: ((r?.changes ?? []) as any[]).map(diffChangeOut),
    next_cursor: (r?.nextCursor ?? null) as string | null,
  };
}

export async function statFile(vol: VolumeRecord, at: CommitRecord, path: string) {
  const e = await gatewayCall(vol, 'GET', 'stat', { query: { ...refQuery(refOf(at)), path: apiPath(path) } });
  return {
    ...entryOut(e), mode: Number(e.mode ?? 0), uid: Number(e.uid ?? 0), gid: Number(e.gid ?? 0),
    symlink_target: e.symlinkTarget ?? null, version: e.version ?? null, commit_id: at.id,
  };
}

/**
 * A file of a format 2 commit as the format 2 pieces that hold its bytes
 * (volgw pieces.go): the body a shared volume's adopt takes. 409 not_pieces
 * when a block of it is stored whole; 413 too_many_pieces past the gateway's
 * bound. A gateway from before the route answers 404 not_found.
 */
export function filePieces(vol: VolumeRecord, at: CommitRecord, path: string): Promise<FilePieces> {
  return gatewayCall(vol, 'GET', 'pieces', { query: { ...refQuery(refOf(at)), path: apiPath(path) }, timeoutMs: 120_000 });
}

/** The gateway's raw response, streamed through. The caller copies status and headers. */
export function readFile(vol: VolumeRecord, at: CommitRecord, path: string, range: string | undefined): Promise<Response> {
  return gatewayCall(vol, 'GET', 'read', {
    query: { ...refQuery(refOf(at)), path: apiPath(path) },
    headers: range ? { range } : {}, raw: true, timeoutMs: 60_000,
  });
}

/**
 * The client's answer to a content read: the gateway's own body stream, with
 * its exact length in X-Pt-Content-Length. Bun frames a streamed response
 * chunked and drops any Content-Length (Bun 1.4.2: a fetch body passed
 * through, a JS stream, a direct stream and an async generator all go out
 * chunked with the header set), so the 200 is on the wire before the
 * first byte and the only failure signal left is a connection closed before
 * the last chunk. Bun gives exactly that when the fetch body it is passing
 * through fails, and Bun's fetch fails a body that ends short of the
 * gateway's Content-Length or is reset. The body is never re-wrapped in a JS
 * stream: one that errors as Bun starts the response can leave the
 * connection open with no end at all (Bun 1.4.2, ~0.5% of early errors).
 */
export function contentResponse(upstream: Response, headers: Headers): Response {
  const declared = upstream.headers.get('content-length');
  if (declared !== null && /^[0-9]+$/.test(declared)) headers.set('x-pt-content-length', declared);
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
}

// ── mutations ─────────────────────────────────────────────────────────────

const headMoved = (vol: VolumeRecord, headId?: string | null, busy = false) =>
  new VolConflict(409, 'head_moved', busy ? 'a merge is pending on the volume; it moves the head when it lands' : 'the volume head moved',
    { head_commit_id: headId ?? vol.headCommitId, ...(busy ? { merge_pending: true } : {}) });
const isHeadMoved = (e: unknown) => e instanceof VolConflict && e.code === 'head_moved';

/**
 * The refusal of a base_id that is not the head: head_moved when it names a
 * commit of this volume, else 404 commit_not_found, as GET commits/{ref}
 * answers an unknown commit. Only a commit id is a base: a tag or "head"
 * could name another commit by the time the upload commits.
 */
async function notOnHead(vol: VolumeRecord, baseId: string, headId: string): Promise<VolConflict> {
  const c = COMMIT_ID_RE.test(baseId) ? await commitById(baseId) : null;
  if (!c || c.volumeId !== vol.id || c.purgedAt) {
    return new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit ${JSON.stringify(baseId)}`, { ref: baseId });
  }
  return headMoved(vol, headId);
}

/**
 * An upload commit's head_moved: nothing changed and the upload is released
 * (upload_released), so the client plans again on the new head.
 * merge_pending: a merge was queued or running, so the head had not moved
 * yet but will: wait for it to land, then plan again.
 */
const uploadHeadMoved = (vol: VolumeRecord, headId: string | null | undefined, busy = false) =>
  new VolConflict(409, 'head_moved', busy
    ? 'a merge is pending on the volume; nothing changed and the upload is released: plan it again once the merge has landed'
    : 'the volume head moved past the commit the upload names as base_id; nothing changed and the upload is released: plan it again',
  { head_commit_id: headId ?? vol.headCommitId, upload_released: true, ...(busy ? { merge_pending: true } : {}) });

/** How long a conditional write keeps trying while other writes keep moving the head. */
export const IF_MATCH_WAIT_MS = MERGE_WAIT_MS;

/** True once no merge is queued or running on the volume; false at the deadline. */
async function mergesSettled(vol: VolumeRecord, waitMs: number): Promise<boolean> {
  const idle = await waitUntil(headKey(vol.id), waitMs, async () => {
    const [busy] = await db.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, vol.id), inArray(volumeMergeJobs.state, ['pending', 'running']))).limit(1);
    return busy ? null : true;
  });
  return idle === true;
}

/** The file's version (its read ETag) at a commit; null when nothing is there. */
async function versionAt(vol: VolumeRecord, at: CommitRecord, path: string): Promise<string | null> {
  try {
    return (await statFile(vol, at, path)).version ?? null;
  } catch (e) {
    if (e instanceof GatewayError && e.status === 404) return null;
    throw e;
  }
}

/** An If-Match value as the version it names: quotes and W/ dropped; '*' is any existing file. */
export function ifMatchVersions(raw: string): string[] {
  return raw.split(',').map((t) => t.trim().replace(/^W\//, '').replace(/^"|"$/g, '')).filter(Boolean);
}

/**
 * Write one file. With `ifMatch` the write happens only while the file is at
 * that version: the version is checked at a base, the write is built on that
 * base, and the commit must land on the head as that base (submitCommit
 * requireHead, under the volume row lock). Two writes from the same version
 * cannot both land: the second one's base is no longer the head, and on the
 * new head its version no longer matches (412). A head moved by other paths
 * waits out any queued merge and retries on the new head (up to
 * IF_MATCH_WAIT_MS); a streamed body cannot be sent twice, so it is refused
 * rather than retried.
 */
export async function writeFile(vol: VolumeRecord, author: Author, path: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { overwrite: boolean; mode: number; contentLength?: number; ifMatch?: string }) {
  const put = (base: CommitRecord, commitId: string) => gatewayCall(vol, 'PUT', 'write', {
    query: { ...refQuery(refOf(base), 'base'), commitId, path: apiPath(path), overwrite: opts.overwrite ? '1' : '0', mode: String(opts.mode) },
    body, write: true, timeoutMs: 300_000,
    headers: opts.contentLength !== undefined ? { 'content-length': String(opts.contentLength) } : {},
  });
  const adding = writeReservation(vol, body, opts.contentLength);
  // A create-only gateway write checked absence on its own base. Merging
  // onto a later head could replace a file created since that check.
  if (opts.ifMatch === undefined) return mutate(vol, author, put, undefined, adding, opts.overwrite ? undefined : await headOf(vol));
  const want = ifMatchVersions(opts.ifMatch);
  // A streamed body cannot be sent twice: it gets one attempt.
  const deadline = Date.now() + (body instanceof Uint8Array ? IF_MATCH_WAIT_MS : 0);
  for (;;) {
    // A write built while a merge is on its way could never land on the head.
    if (!await withoutClassSlot(() => mergesSettled(vol, Math.max(0, deadline - Date.now())))) throw stillChanging(body);
    const base = await headOf(vol);
    const current = await versionAt(vol, base, path);
    if (!current || !(want.includes('*') || want.includes(current))) {
      throw new VolConflict(412, 'precondition_failed', 'the file is not at the version If-Match names', { current_version: current });
    }
    try {
      return await mutate(vol, author, put, undefined, adding, base);
    } catch (e) {
      if (!isHeadMoved(e)) throw e;
      if (Date.now() >= deadline) throw stillChanging(body);
    }
  }
}

const stillChanging = (body: ReadableStream<Uint8Array> | Uint8Array) => body instanceof Uint8Array
  ? new VolConflict(503, 'unavailable', 'the volume kept changing while the file was written', { retryable: true })
  : new VolConflict(412, 'precondition_failed', 'the volume changed while the file was written; read it again', { current_version: null });

/**
 * What a write reserves against the stored-bytes budget: its length, or for
 * a streamed body of unknown length the most one file write can add: the
 * single-PUT cap, which the gateway enforces too (volgw MaxWriteBytes), or the
 * volume's size when smaller. Reserving 0 for an unknown length let any stream
 * through a full budget; reserving the volume's size held a whole 1 TiB of an
 * org's budget for one small file.
 */
export function writeReservation(vol: Pick<VolumeRecord, 'maxBytes' | 'sizeGb'>, body: ReadableStream<Uint8Array> | Uint8Array, contentLength?: number): number {
  if (contentLength !== undefined && Number.isFinite(contentLength) && contentLength >= 0) return contentLength;
  if (body instanceof Uint8Array) return body.byteLength;
  return Math.min(SINGLE_PUT_MAX_BYTES, volumeSizeCap(vol));
}

export type MutateOp =
  // into: dst names a directory to put src in (it ended with '/').
  | { op: 'copy'; src: string; dst: string; into?: boolean; recursive: boolean; overwrite: boolean }
  | { op: 'move'; src: string; dst: string; into?: boolean; overwrite: boolean }
  | { op: 'remove'; path: string; recursive: boolean }
  | { op: 'mkdirs'; path: string }
  | { op: 'restore_attrs'; path: string; mode: number; mtime: number }
  | { op: 'restore_symlink'; path: string; target: string; mtime: number };

export async function removeIfVersion(vol: VolumeRecord, author: Author, path: string, version: string) {
  const head = await headOf(vol);
  if (await versionAt(vol, head, path) !== version) {
    throw new VolConflict(412, 'precondition_failed', 'file changed before expiration');
  }
  return mutate(vol, author, (base, commitId) => gatewayCall(vol, 'POST', 'mutate', {
    json: { base: refOf(base), commitId, ops: [{ op: 'remove', path: apiPath(path), recursive: false }] },
    write: true, timeoutMs: 300_000,
  }), undefined, 0, head);
}

export function mutateFiles(vol: VolumeRecord, author: Author, ops: MutateOp[]) {
  const wire = ops.map((o) => {
    if ('path' in o) return { ...o, path: apiPath(o.path) };
    return { ...o, src: apiPath(o.src), dst: apiPath(o.dst) };
  });
  return mutate(vol, author, (base, commitId) => gatewayCall(vol, 'POST', 'mutate', {
    json: { base: refOf(base), commitId, ops: wire }, write: true, timeoutMs: 300_000,
  }));
}

/** Stats in flight while removeFiles finds which of its paths are there. */
const REMOVE_STATS_IN_FLIGHT = 8;
/** The gateway's refusals of a removal that are about one path (volgw fsErr), not the volume. */
const REMOVE_REFUSALS = new Set(['path_not_found', 'not_a_directory', 'directory_not_empty']);

/**
 * Remove these files (or empty folders) in one commit. The gateway applies a
 * batch whole or not at all, and refuses one that names a path that is not
 * there or a folder that holds files. Then each path is asked about at one
 * commit, what can go is sent again, and the rest are answered as `kept`
 * (a folder with files) or as gone already. Every path not in `kept` is off
 * the head the commit landed on, or was never there.
 */
export async function removeFiles(vol: VolumeRecord, author: Author, paths: string[]): Promise<{ commitId: string | null; kept: string[] }> {
  let left = [...new Set(paths)];
  const kept: string[] = [];
  for (let attempt = 1; left.length; attempt++) {
    let base!: CommitRecord;
    try {
      const r = await mutate(vol, author, (b, commitId) => {
        base = b;
        return gatewayCall(vol, 'POST', 'mutate', {
          json: { base: refOf(b), commitId, ops: left.map((p) => ({ op: 'remove', path: apiPath(p), recursive: false })) }, write: true, timeoutMs: 300_000,
        });
      });
      return { commitId: r.commit_id, kept };
    } catch (e) {
      if (!(e instanceof GatewayError) || !REMOVE_REFUSALS.has(e.code) || attempt >= 3) throw e;
    }
    const there: string[] = [];
    const ask = left;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(REMOVE_STATS_IN_FLIGHT, ask.length) }, async () => {
      for (let i = next++; i < ask.length; i = next++) {
        const p = ask[i]!;
        const st = await statFile(vol, base, p).catch((e) => {
          if (e instanceof GatewayError && REMOVE_REFUSALS.has(e.code)) return null;
          throw e;
        });
        if (!st) continue;
        if (st.type === 'dir' && (await listFiles(vol, base, { path: p, recursive: false, limit: 1 })).entries.length) kept.push(p);
        else there.push(p);
      }
    }));
    left = there;
  }
  return { commitId: null, kept };
}

/**
 * Make sure `subPath` exists as a directory at the head, creating the missing
 * chain with one mkdirs commit when `create` is set. Without it a missing
 * path is a 404: the caller may only read the volume, and a commit is a write.
 * Returns the volume as it now stands.
 */
export async function ensureDir(vol: VolumeRecord, subPath: string, opts: { create: boolean; head?: CommitRecord }): Promise<VolumeRecord> {
  // A caller that read the volume a moment ago passes the commit its head
  // names: the folder is stat-ed there, without reading the volume and its
  // head again (a mount's prepare, vol/mounts.ts prepareOne: two round trips).
  const head = opts.head && opts.head.id === vol.headCommitId ? opts.head : await headOf(vol);
  try {
    const st = await statFile(vol, head, subPath);
    if (st.type !== 'dir') throw new VolConflict(409, 'not_a_directory', `${apiPath(subPath)} exists and is not a directory`, { path: apiPath(subPath) });
    return vol;
  } catch (e: any) {
    if (e?.code !== 'path_not_found') throw e;
  }
  if (!opts.create) {
    throw new VolConflict(404, 'sub_path_not_found',
      `${apiPath(subPath)} does not exist on volume ${vol.name}; creating it needs the volumes:write scope`, { path: apiPath(subPath) });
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
  /**
   * Paths the commit removes before it writes `dirs` and `files`, in the same
   * commit: remove a and write b is a rename. A folder goes with its
   * contents. A path missing at the plan's base refuses the commit (409
   * path_not_found) and nothing changes.
   */
  removes: string[];
};

/** Validate and normalize a plan body; throws VolConflict(400) on any bad field. */
export function normalizePlan(body: any): UploadPlan {
  const bad = (m: string) => new VolConflict(400, 'bad_request', m);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be an object');
  if (body.files !== undefined && !Array.isArray(body.files)) throw bad('files must be an array');
  if (body.dirs !== undefined && !Array.isArray(body.dirs)) throw bad('dirs must be an array');
  if (body.removes !== undefined && body.removes !== null && !Array.isArray(body.removes)) throw bad('removes must be an array');
  const files = body.files ?? [];
  const dirs = body.dirs ?? [];
  const removes = body.removes ?? [];
  // An empty plan still takes one of the org's upload slots until it lapses.
  if (!files.length && !dirs.length && !removes.length) throw bad('an upload names at least one file, directory or remove');
  if (files.length > UPLOAD_MAX_FILES) throw bad(`at most ${UPLOAD_MAX_FILES} files per upload`);
  if (removes.length > UPLOAD_MAX_FILES) throw bad(`at most ${UPLOAD_MAX_FILES} removes per upload`);
  let blocks = 0;
  const outFiles = files.map((f: any, i: number) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw bad('each file must be an object');
    if (typeof f.path !== 'string') throw bad(`files[${i}].path must be a string`);
    const path = normalizeVolPath(f.path);
    if (!path) throw bad(`files[${i}].path must name a file, not the root`);
    assertNotLostFound(path);
    const size = f.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw bad(`files[${i}].size must be a non-negative integer`);
    if (!Array.isArray(f.blocks)) throw bad(`files[${i}].blocks must be an array of sha256 hex strings`);
    const list = f.blocks;
    if (list.length !== Math.ceil(size / 1_048_576)) throw bad(`file ${f.path}: expected ${Math.ceil(size / 1_048_576)} block hashes, got ${list.length}`);
    for (const s of list) if (typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s)) throw bad('block hashes must be lowercase sha256 hex');
    blocks += list.length;
    return {
      path: apiPath(path), size, blocks: list,
      mode: f.mode === undefined || f.mode === null ? 0o644 : parseModeValue(f.mode, `files[${i}].mode`),
      mtime: f.mtime === undefined || f.mtime === null ? Date.now() : parseMtimeValue(f.mtime, `files[${i}].mtime`),
    };
  });
  if (blocks > UPLOAD_MAX_BLOCKS) throw bad(`at most ${UPLOAD_MAX_BLOCKS} blocks per upload`);
  const outDirs = dirs.map((d: any, i: number) => {
    if (typeof d !== 'string') throw bad(`dirs[${i}] must be a string`);
    const p = normalizeVolPath(d);
    assertNotLostFound(p);
    return apiPath(p);
  });
  // A path is removed or written, never both: which one would win is not
  // what the caller meant.
  const written = new Set<string>([...outFiles.map((f: { path: string }) => f.path), ...outDirs]);
  const named = new Set<string>();
  const outRemoves = removes.map((r: any, i: number) => {
    if (typeof r !== 'string') throw bad(`removes[${i}] must be a string`);
    const p = normalizeVolPath(r);
    if (!p) throw bad(`removes[${i}] must name a file or folder, not the root`);
    assertNotLostFound(p);
    const out = apiPath(p);
    if (named.has(out)) throw bad(`removes[${i}]: ${out} is named twice`);
    if (written.has(out)) throw bad(`removes[${i}]: ${out} is also written by this upload`);
    named.add(out);
    return out;
  });
  return { overwrite: boolField(body.overwrite, 'overwrite'), files: outFiles, dirs: outDirs, removes: outRemoves };
}

/** Other gateway hosts a plan may try when the volume's gateway is at its upload limit. */
const UPLOAD_SPREAD = 2;

/**
 * A plan's gateway forgets it after 15 minutes unused (2 hours at most), so
 * its intent (and the bytes it reserves) lapses on the same clock rather
 * than the 2 h commit lease: each block renews it.
 */
export const UPLOAD_LEASE_MS = 16 * 60_000;
const UPLOAD_LEASE_RENEW_MS = 10 * 60_000;
export const UPLOAD_MAX_LIFETIME_MS = 2 * 3_600_000 + 60_000;
const BLOCK_BYTES = 1_048_576;

/**
 * What a plan can still write: the raw bytes of the distinct blocks the
 * store lacks. A re-upload of bytes the org already holds writes nothing.
 */
export function missingBytes(plan: Pick<UploadPlan, 'files'>, missing: string[]): number {
  const want = new Set(missing);
  const seen = new Set<string>();
  let n = 0;
  for (const f of plan.files) {
    f.blocks.forEach((sha, k) => {
      if (!want.has(sha) || seen.has(sha)) return;
      seen.add(sha);
      n += Math.min(BLOCK_BYTES, f.size - k * BLOCK_BYTES);
    });
  }
  // A sha the plan does not name (never expected) counts as a whole block.
  return n + (want.size - seen.size) * BLOCK_BYTES;
}

type UploadIntent = {
  id: string; hostId: string; commitId: string; baseCommitId: string | null; state: string; createdAt: Date; leaseExpiresAt: Date; pendingBytes: number;
  onBehalfOf: OnBehalfOf | null; message: string | null; baseCheck: string | null;
};

/**
 * A plan's blocks and its commit must reach the gateway that holds it in
 * memory, which is not always the volume's gateway: when that one is full, a
 * plan spreads to another healthy host on the same object store. The intent
 * remembers where it landed.
 */
async function uploadIntent(vol: VolumeRecord, uploadId: string): Promise<UploadIntent | undefined> {
  const [row] = await db.select({
    id: volumeCommitIntents.id, hostId: volumeCommitIntents.hostId, commitId: volumeCommitIntents.commitId, baseCommitId: volumeCommitIntents.baseCommitId, state: volumeCommitIntents.state,
    createdAt: volumeCommitIntents.createdAt, leaseExpiresAt: volumeCommitIntents.leaseExpiresAt, pendingBytes: volumeCommitIntents.pendingBytes,
    onBehalfOf: volumeCommitIntents.onBehalfOf, message: volumeCommitIntents.message, baseCheck: volumeCommitIntents.baseCheck,
  }).from(volumeCommitIntents)
    .where(and(eq(volumeCommitIntents.volumeId, vol.id), eq(volumeCommitIntents.uploadId, uploadId))).limit(1);
  return row;
}

/** Keep a plan's intent alive while its blocks keep arriving, up to the gateway's lifetime for it. */
async function renewUploadLease(it: UploadIntent | undefined): Promise<void> {
  if (!it || it.state !== 'active') return;
  const now = Date.now();
  if (it.leaseExpiresAt.getTime() - now > UPLOAD_LEASE_RENEW_MS) return;
  const until = Math.min(now + UPLOAD_LEASE_MS, it.createdAt.getTime() + UPLOAD_MAX_LIFETIME_MS);
  if (until <= it.leaseExpiresAt.getTime()) return;
  await db.update(volumeCommitIntents).set({ leaseExpiresAt: new Date(until) })
    .where(and(eq(volumeCommitIntents.id, it.id), eq(volumeCommitIntents.state, 'active')));
}

/**
 * End a plan without a commit. What it staged stays in the org's store until
 * the sweep, so that much stays reserved (for 48 h, pendingReserved); a
 * plan that staged nothing reserves nothing. `staged` null keeps the
 * reservation as planned (the gateway could not say). The gateway's count
 * includes blocks still being stored when the plan ended, and no block
 * starts after it, so it is never below what the plan leaves behind.
 *
 * Returns the intent's state afterwards: 'released' when this (or an earlier
 * cancel) ended it, 'done' when its commit landed first.
 */
export async function endUploadIntent(intentId: string, staged: number | null, reason?: 'head_moved'): Promise<string | undefined> {
  if (await releaseUploadIntent(intentId, staged, reason)) return 'released';
  const [row] = await db.select({ state: volumeCommitIntents.state }).from(volumeCommitIntents).where(eq(volumeCommitIntents.id, intentId)).limit(1);
  return row?.state;
}

/**
 * Release an active intent in one statement: what it staged (null keeps the
 * reservation as planned) and, when given, why (base_check 'head_moved', which
 * every later commit call of the upload answers). False when it was not active.
 */
async function releaseUploadIntent(intentId: string, staged: number | null, reason?: 'head_moved'): Promise<boolean> {
  const ended = await db.update(volumeCommitIntents).set({
    state: 'released', finishedAt: new Date(),
    ...(staged === null ? {} : { pendingBytes: sql`LEAST(${volumeCommitIntents.pendingBytes}, ${Math.max(0, Math.floor(staged))})` }),
    ...(reason ? { baseCheck: reason } : {}),
  }).where(and(eq(volumeCommitIntents.id, intentId), eq(volumeCommitIntents.state, 'active'))).returning({ state: volumeCommitIntents.state });
  return ended.length > 0;
}

/** A plan that was cancelled or lapsed: its blocks and commit are refused, as the gateway would. */
function uploadEnded(): VolConflict {
  return new VolConflict(404, 'not_found', 'upload not found or expired: it was cancelled or has ended');
}

/** The per-org slot refusal, in the public shape: which uploads hold the slots. */
function orgUploadsFull(e: GatewayError): GatewayError {
  const { uploads, nextLapseSeconds, ...rest } = e.extra as Record<string, any>;
  return new GatewayError(e.status, e.code, e.message, {
    ...rest,
    next_lapse_seconds: Number(nextLapseSeconds ?? 0),
    uploads: (Array.isArray(uploads) ? uploads : []).map((u: any) => ({ upload_id: u.uploadId, volume_id: u.volume, expires_at: u.expiresAt })),
  });
}

/**
 * `opts.baseId`: plan only on that commit (head_moved when the head is
 * another). A caller that decided what to write from a listing at one
 * commit uses it with commitUpload's, so the files land on exactly that
 * commit or not at all (vol/source/volumeSide.ts).
 *
 * `opts.attribution`: the on_behalf_of and message the plan named, kept on
 * its intent until the commit lands (commitUpload).
 */
export async function planUpload(vol: VolumeRecord, plan: UploadPlan, opts: { baseId?: string; attribution?: Attribution } = {}) {
  const t0 = Date.now();
  // A plan stages its blocks in the org namespace before any commit exists,
  // so it is bounded by what the volume could ever hold, and the blocks it
  // can write are reserved against the stored-bytes budget until it commits
  // (or, what it really staged, for 48 h after it ends without one).
  const total = plan.files.reduce((a, f) => a + f.size, 0);
  const maxBytes = Number(vol.maxBytes ?? 0);
  if (maxBytes > 0) {
    const big = plan.files.find((f) => f.size > maxBytes);
    if (big) {
      throw limitRefusal(413, 'file_too_large', 'file_bytes', { max: maxBytes, requested: big.size },
        `${big.path} is ${big.size} bytes; one file holds at most ${maxBytes}, the volume's size`, { path: big.path });
    }
    if (total > maxBytes) {
      throw limitRefusal(403, 'quota_exceeded', 'bytes', { max: maxBytes, used: Number(vol.logicalBytes ?? 0), requested: total },
        `the upload is ${total} bytes; the volume holds at most ${maxBytes}`);
    }
    // Nothing a plan without overwrite writes replaces anything, so what the
    // volume holds now plus the plan is a floor of what it would hold: past
    // the size it cannot commit, and is refused before any block is sent.
    // A plan with removes frees bytes first: its gateway counts them at the
    // plan's base, and the same check runs on its answer (below).
    if (!plan.removes.length) assertFits(vol, plan, total, 0);
  }
  const base = await headOf(vol);
  if (opts.baseId && base.id !== opts.baseId) throw await notOnHead(vol, opts.baseId, base.id);
  // A pending merge moves the head when it lands, and refuses every commit
  // bound to the head until then: the upload could not land. Nothing staged.
  if (opts.baseId && await mergePending(vol.id)) throw headMoved(vol, base.id, true);
  const commitId = newCommitId();
  const gw = await ensureGateway(vol);
  // The blocks start arriving before the commit exists; the intent is what
  // keeps the sweep off them. It opens before the gateway plans (reserving
  // nothing yet, but refusing an org already past its budget), and reserves
  // once the gateway has said which blocks the store lacks. On the base image
  // read above: one a redaction scrubbed since is refused (base_changed).
  const { intentId } = await reserveStoredBytes(vol, 0, { hostId: gw.id, commitId, baseCommitId: base.id, baseImageSha: base.imageSha, leaseMs: UPLOAD_LEASE_MS });
  const tReserved = Date.now();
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
        const next = await pickGatewayHost(vol.storageConfigFingerprint, tried, undefined, Number((vol as { volFormat?: number | null }).volFormat ?? 1) >= 2 ? 1 : 0);
        if (!next) throw e;
        tried.push(next.id);
        hostId = next.id;
      }
    }
  } catch (e) {
    await finishIntent(intentId, 'released').catch(() => {});
    if (e instanceof GatewayError && e.status === 429 && e.extra?.reason === 'org_uploads') throw orgUploadsFull(e);
    throw e;
  }
  const uploadId = String(r.uploadId);
  // A gateway that predates removes decodes the plan without them and would
  // commit the files alone. This one says how many removes it took; with no
  // such count the plan is cancelled before any block is sent.
  if (plan.removes.length && Number(r.removes) !== plan.removes.length) {
    await gatewayCall(vol, 'DELETE', `uploads/${encodeURIComponent(uploadId)}`, { write: true, hostId, timeoutMs: 30_000 }).catch(() => {});
    await finishIntent(intentId, 'released').catch(() => {});
    throw new VolConflict(409, 'removes_unsupported',
      'the volume\'s gateway does not take removes in an upload yet; nothing was planned or changed. Remove the paths with DELETE files, or retry later',
      { removes: plan.removes.length });
  }
  if (plan.removes.length && maxBytes > 0) {
    try {
      assertFits(vol, plan, total, Number(r.removedBytes ?? 0), r.removedBytesPartial === true);
    } catch (e) {
      await gatewayCall(vol, 'DELETE', `uploads/${encodeURIComponent(uploadId)}`, { write: true, hostId, timeoutMs: 30_000 }).catch(() => {});
      await finishIntent(intentId, 'released').catch(() => {});
      throw e;
    }
  }
  const missing = (r.missing ?? []) as string[];
  const reserve = missingBytes(plan, missing);
  const tPlanned = Date.now();
  try {
    await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`volbudget:${vol.orgId}`}))`);
      await assertStoredBudget(vol, reserve, tx);
      await tx.update(volumeCommitIntents).set({
        uploadId, hostId, pendingBytes: reserve,
        onBehalfOf: opts.attribution?.onBehalfOf ?? null, message: opts.attribution?.message ?? null,
        // The plan binds its commit to its base: see commitUpload.
        baseCheck: opts.baseId ? 'bound' : null,
      }).where(eq(volumeCommitIntents.id, intentId));
    });
  } catch (e) {
    await gatewayCall(vol, 'DELETE', `uploads/${encodeURIComponent(uploadId)}`, { write: true, hostId, timeoutMs: 30_000 }).catch(() => {});
    await finishIntent(intentId, 'released').catch(() => {});
    throw e;
  }
  console.log(`[perf] vol upload plan ${vol.id} ${commitId} reserve=${tReserved - t0}ms gateway=${tPlanned - tReserved}ms budget=${Date.now() - tPlanned}ms total=${Date.now() - t0}ms`);
  return {
    upload_id: uploadId, missing,
    expires_at: r.expiresAt ?? new Date(Date.now() + UPLOAD_LEASE_MS).toISOString(),
    reserved_bytes: reserve,
    // Block encodings the plan's gateway accepts besides raw; an older
    // gateway names none, and its clients send raw.
    codecs: (Array.isArray(r.codecs) ? r.codecs : []).filter((c: unknown) => BLOCK_CODECS.has(String(c))) as string[],
    // How many removes the plan holds, confirmed by its gateway: a client
    // that sent removes and reads no count here talks to an API that
    // predates them, and cancels the plan rather than commit without them.
    removes: plan.removes.length,
    // The base the plan was checked against, echoed only when the request
    // named one: a client that sent base_id and reads none here talks to an
    // API that did not check it, and cancels the plan.
    ...(opts.baseId ? { base_id: opts.baseId } : {}),
  };
}

/**
 * The size check of a plan without overwrite: what the volume holds, less
 * what its removes free (`freed`), plus what it writes, must fit. `freed` is
 * a floor its gateway counted at the plan's base, in the unit of the held
 * bytes (the filesystem's allocated blocks): a sparse file's holes free
 * nothing, and a hardlinked file counts nothing. So the check may refuse a
 * plan that would fit, and never admits one that it would refuse with the
 * exact count; the commit's own filesystem bounds what lands either way.
 * `partial`: a bound stopped the gateway's count, and the removes free at
 * least `freed`.
 */
function assertFits(vol: VolumeRecord, plan: UploadPlan, total: number, freed: number, partial = false) {
  const maxBytes = Number(vol.maxBytes ?? 0);
  const used = Number(vol.logicalBytes ?? 0);
  if (maxBytes <= 0 || plan.overwrite || Math.max(0, used - freed) + total <= maxBytes) return;
  throw limitRefusal(403, 'quota_exceeded', 'bytes', { max: maxBytes, used, requested: total },
    freed > 0 || partial
      ? `the volume holds ${used} of ${maxBytes} bytes; the upload frees ${partial ? 'at least ' : ''}${freed} and adds ${total}. Remove files or use another volume`
      : `the volume holds ${used} of ${maxBytes} bytes; the upload adds ${total}. Remove files or use another volume`);
}

/** Block encodings the CP forwards (x-pt-block-codec). */
export const BLOCK_CODECS = new Set(['deflate-raw']);

/** A block PUT at least this slow is logged; the rest are one per MiB of every upload. */
const SLOW_BLOCK_MS = 1_000;

export async function putUploadBlock(vol: VolumeRecord, uploadId: string, sha: string, body: Uint8Array, codec?: string) {
  const t0 = Date.now();
  const it = await uploadIntent(vol, uploadId);
  // Its reservation is settled once it ends: nothing more may be staged.
  if (it && it.state !== 'active') throw uploadEnded();
  const r = await gatewayCall(vol, 'PUT', `uploads/${encodeURIComponent(uploadId)}/blocks/${sha}`, {
    body, write: true, timeoutMs: 120_000, hostId: it?.hostId,
    headers: codec ? { 'x-pt-block-codec': codec } : undefined,
  });
  await renewUploadLease(it).catch(() => {});
  if (Date.now() - t0 >= SLOW_BLOCK_MS) console.log(`[perf] vol upload block ${vol.id} ${it?.commitId ?? uploadId} ${body.byteLength}B total=${Date.now() - t0}ms`);
  return r;
}

/** The commit id an upload plan will commit as (minted when it was planned). */
export async function uploadCommitId(vol: VolumeRecord, uploadId: string): Promise<string | null> {
  return (await uploadIntent(vol, uploadId))?.commitId ?? null;
}

/**
 * `opts.baseId`: the commit must land with that commit as its parent, on
 * the head (head_moved otherwise, and nothing changes), never merged.
 *
 * The commit records one on_behalf_of and message pair, never a mix: the
 * commit call's pair when it names either one (a field it leaves out is
 * then null), else the pair its plan named.
 *
 * The answer carries the pair of the commit it names in commit_id, read from
 * that commit's row on every outcome and never taken from this call:
 *  - the commit this call landed: the pair above;
 *  - a commit an earlier call of the same upload landed (a repeated call):
 *    that call's pair, so a caller that sent another pair sees that it was
 *    not used;
 *  - nothing changed: no commit is recorded, and the pair is that of the
 *    commit left alone (the upload's base).
 *
 * Two commit calls of one upload, at once or one after the other, make one
 * commit. The gateway builds an upload's commit once (it checks the upload
 * has not ended again under the volume's lock), and submitCommit refuses a
 * second build of a recorded commit id. A call that finds the upload
 * committed by another call answers what that call answered (recordedAnswer).
 */
export async function commitUpload(vol: VolumeRecord, author: Author, uploadId: string, opts: { baseId?: string } = {}) {
  const t0 = Date.now();
  // The gateway answers with the plan's base and the commit id minted at plan
  // time; mutate() then CASes against exactly that base.
  const it = await uploadIntent(vol, uploadId);
  // The upload was planned on one commit and is built on it: a commit call
  // that names another base asks for something it cannot be.
  if (opts.baseId && it && it.baseCommitId !== opts.baseId) throw baseMismatch(opts.baseId, it.baseCommitId);
  // A plan that named base_id binds its commit to that base, whether or not
  // the commit call names it again.
  const baseId = opts.baseId ?? (it?.baseCheck === 'bound' ? it.baseCommitId ?? undefined : undefined);
  if (it && it.state !== 'active') {
    // Committed already (a retry whose first answer was lost): the same
    // answer, not a 404 that would make the client plan it all again.
    const again = await recordedAnswer(vol, it);
    if (again) return again;
    // Released on head_moved: every later call answers what that call did.
    if (it.baseCheck === 'head_moved') throw uploadHeadMoved(vol, (await headOf(vol)).id);
    throw uploadEnded();
  }
  // The intent keeps the sweep off the plan's staged blocks: it must outlive
  // the gateway building the commit, however near its lease was to lapsing.
  if (it) await renewUploadCommitLease(it.id);
  // The head left the base already, or a pending merge will move it: release
  // the upload before the gateway builds anything (its slot and the bytes it
  // reserved). submitCommit's check on the head (requireHead, below) still
  // decides a race.
  if (baseId && it) {
    const busy = await mergePending(vol.id);
    const now = await headOf(vol);
    if (busy || now.id !== baseId) {
      if ((await dropPlan(vol, uploadId, it, 'head_moved')).state === 'done') {
        // Another call of this upload landed it between this call's read of
        // the upload and its read of the head: answer what that call answered.
        const again = await recordedAnswer(vol, { ...it, state: 'done' });
        if (again) return again;
      }
      throw uploadHeadMoved(vol, now.id, busy);
    }
  }
  let built: MutationResult;
  const tBuild = Date.now(), slots = writeSlotWaitMs();
  try {
    built = await withoutClassSlot(() => gatewayCall(vol, 'POST', `uploads/${encodeURIComponent(uploadId)}/commit`, {
      json: {}, write: true, timeoutMs: UPLOAD_COMMIT_TIMEOUT_MS, hostId: it?.hostId,
    }).finally(() => console.log(`[perf] vol upload build ${vol.id} ${it?.commitId ?? uploadId} slots=${slots}ms check=${tBuild - t0}ms gateway=${Date.now() - tBuild}ms`)));
  } catch (e) {
    // Another commit call of this upload built its commit while this one
    // waited for the volume's lock on the gateway: once that call has
    // recorded it, answer what it answered. Checked first: a committed plan
    // is never released, whatever else the answer says (an intent ended
    // released here would make the first call's commit be refused).
    if (it && e instanceof GatewayError && e.extra?.committed === true) {
      const ended = await withoutClassSlot(() => waitUntil(headKey(vol.id), COMMITTED_WAIT_MS, async () => {
        const now = await uploadIntent(vol, uploadId);
        return now && now.state !== 'active' ? now : null;
      }));
      const again = ended ? await recordedAnswer(vol, ended) : null;
      if (again) return again;
      // The call that built it was refused on head_moved and released it.
      if (ended?.baseCheck === 'head_moved') throw uploadHeadMoved(vol, (await headOf(vol)).id);
      throw uploadEnded();
    }
    // Refused for good (a path conflict or a full volume against the plan's
    // base): the gateway dropped the plan, so its slot is free and only what
    // it staged stays reserved. An incomplete upload or a transient error
    // keeps both, and the client may send what is missing and commit again.
    if (e instanceof GatewayError && e.extra?.uploadReleased === true) {
      const { uploadReleased: _r, stagedBytes, ...rest } = e.extra as Record<string, unknown>;
      if (it) await endUploadIntent(it.id, Number(stagedBytes ?? 0)).catch(() => {});
      const out = volumeFull(vol, new GatewayError(e.status, e.code, e.message, { ...rest, upload_released: true }));
      throw out;
    }
    throw e;
  }
  const row = built.base?.commitId ? await commitById(built.base.commitId) : null;
  if (!row || row.volumeId !== vol.id) throw new VolConflict(503, 'unavailable', 'the upload does not name its base commit');
  // The base as the gateway built on it: the image its plan was given. A
  // redaction that scrubbed the base since gave the row another image, and
  // submitCommit refuses the commit with 409 base_changed (mutate releases
  // its intent): the build carries the old image's residue.
  const base: CommitRecord = { ...row, imageSha: built.base?.imageSha || row.imageSha };
  if (baseId && base.id !== baseId) {
    if (it) await releaseUploadIntent(it.id, null, 'head_moved').catch(() => {});
    throw uploadHeadMoved(vol, (await headOf(vol)).id);
  }
  const named = (author.onBehalfOf ?? null) !== null || (author.message ?? null) !== null;
  const said = named
    ? { ...author, onBehalfOf: author.onBehalfOf ?? null, message: author.message ?? null }
    : { ...author, onBehalfOf: it?.onBehalfOf ?? null, message: it?.message ?? null };
  let landed: Awaited<ReturnType<typeof mutateRecorded>>;
  try {
    landed = await mutateRecorded(vol, said, async () => built, { base, commitId: built.commit.commitId, uploadIntent: true }, 0, baseId ? base : undefined);
  } catch (e) {
    // With a base the commit lands on the head or not at all (mutate
    // released the intent, with the reason): never a side commit to merge.
    // requireHead refuses on a pending merge too: say so.
    if (baseId && isHeadMoved(e)) {
      throw uploadHeadMoved(vol, (e as VolConflict).extra.head_commit_id as string | undefined, await mergePending(vol.id).catch(() => false));
    }
    throw e;
  }
  const { result: res, record } = landed;
  // The pair comes from the row of the commit the answer names, never from
  // `said`: when that commit id is recorded already, submitCommit answers
  // from the recorded row, and that row holds the pair it was recorded with.
  // A commit that changed nothing is the commit it left alone. submitCommit
  // hands the row back, so no read after the commit landed can fail it.
  const rec = record && record.id === res.commit_id ? record : await commitById(res.commit_id);
  if (!rec) throw new VolConflict(503, 'unavailable', 'the commit this upload answers with is missing', { commit_id: res.commit_id });
  return { ...res, files: Number(built.files ?? 0), ...recordedPair(rec) };
}

/**
 * What a commit call of an upload that has ended answers: what the call that
 * ended it answered, so a client that retries a call whose answer was lost
 * reads the same commit and outcome, never a 404 that makes it plan again.
 *  - fast: the commit is on the head;
 *  - merged: it landed as a side commit and its merge is done
 *    (head_commit_id is the merge's commit);
 *  - queued: its merge has not landed;
 *  - noop: the upload changed nothing (its intent ended done with no commit
 *    of its id), and commit_id is the base it left alone.
 * Null when the upload ended without a commit: cancelled, lapsed or refused.
 * The file count is the gateway's and is not recorded: left out.
 */
async function recordedAnswer(vol: VolumeRecord, it: UploadIntent) {
  if (it.state !== 'done') return null;
  const answer = (c: CommitRecord, outcome: CommitResultApi['outcome'], headCommitId: string) => ({
    commit_id: c.id, outcome, head_commit_id: headCommitId,
    overwritten: [] as Array<{ path: string; reason: string }>, skipped: [] as Array<{ path: string; reason: string }>, overwritten_count: 0,
    duration_ms: 0, extra: null as MutationResult | null, files: undefined as number | undefined,
    ...recordedPair(c),
  });
  const c = await commitById(it.commitId);
  if (c) {
    if (c.volumeId !== vol.id) return null;
    if (c.onHead) return answer(c, 'fast', (await headOf(vol)).id);
    const [job] = await db.select({ state: volumeMergeJobs.state, resultCommitId: volumeMergeJobs.resultCommitId })
      .from(volumeMergeJobs).where(eq(volumeMergeJobs.sideCommitId, c.id)).limit(1);
    if (job?.state === 'done' && job.resultCommitId) return answer(c, 'merged', job.resultCommitId);
    return answer(c, 'queued', (await headOf(vol)).id);
  }
  // Done with no commit of its id: nothing changed. Only within the plan's
  // lifetime: a commit row is deleted days after retention purges it, and
  // a call that late is not a retry of this upload's commit.
  if (!it.baseCommitId || Date.now() - it.createdAt.getTime() > UPLOAD_MAX_LIFETIME_MS) return null;
  const base = await commitById(it.baseCommitId);
  if (!base || base.volumeId !== vol.id) return null;
  return answer(base, 'noop', (await headOf(vol)).id);
}

/** The on_behalf_of and message a commit was recorded with, as the API names them. */
function recordedPair(c: CommitRecord): { on_behalf_of: OnBehalfOf | null; message: string | null } {
  return { on_behalf_of: (c.onBehalfOf as OnBehalfOf | null) ?? null, message: c.message ?? null };
}

const UPLOAD_COMMIT_TIMEOUT_MS = 600_000;

/**
 * How long a commit call the gateway refused as committed waits for the
 * call that built the commit to record it: that call has the commit built
 * and only records it (one transaction). Past it, the call answers 404.
 */
export const COMMITTED_WAIT_MS = 10_000;

export async function renewUploadCommitLease(intentId: string): Promise<void> {
  // A bound Date is not serialisable inside raw sql; an ISO string cast is.
  const until = new Date(Date.now() + UPLOAD_COMMIT_TIMEOUT_MS + 60_000).toISOString();
  await db.update(volumeCommitIntents).set({ leaseExpiresAt: sql`GREATEST(${volumeCommitIntents.leaseExpiresAt}, ${until}::timestamptz)` })
    .where(and(eq(volumeCommitIntents.id, intentId), eq(volumeCommitIntents.state, 'active')));
}

/**
 * Cancel a plan: its gateway slot is freed at once, and only the bytes it
 * really staged stay reserved. Cancelling one that already ended is a no-op;
 * one that committed cannot be cancelled.
 */
export async function cancelUpload(vol: VolumeRecord, uploadId: string) {
  const it = await uploadIntent(vol, uploadId);
  if (!it) throw new VolConflict(404, 'not_found', 'upload not found');
  const cancelled = { upload_id: uploadId, cancelled: true, staged_bytes: null as number | null };
  // An upload whose commit changed nothing made no commit: cancelling it
  // changes nothing, as it did when such an upload ended released.
  if (it.state === 'done') {
    if (await madeNoCommit(vol, it)) return cancelled;
    throw new VolConflict(409, 'conflict', 'the upload already committed');
  }
  let staged: number | null = null;
  if (it.state === 'active') {
    const dropped = await dropPlan(vol, uploadId, it);
    staged = dropped.staged;
    if (dropped.state === 'done') {
      if (await madeNoCommit(vol, it)) return cancelled;
      throw new VolConflict(409, 'conflict', 'the upload already committed');
    }
  }
  return { ...cancelled, staged_bytes: staged };
}

/**
 * End an active plan without a commit: its gateway forgets it (its slot is
 * free) and only what it staged stays reserved. Returns what it staged (null
 * when its gateway could not say) and the intent's state afterwards, as
 * endUploadIntent does ('done' when its commit landed first).
 */
async function dropPlan(vol: VolumeRecord, uploadId: string, it: UploadIntent, reason?: 'head_moved'): Promise<{ staged: number | null; state: string | undefined }> {
  let staged: number | null = null;
  try {
    const r = await gatewayCall(vol, 'DELETE', `uploads/${encodeURIComponent(uploadId)}`, { write: true, hostId: it.hostId, timeoutMs: 30_000 });
    staged = Number(r?.stagedBytes ?? 0);
  } catch (e) {
    // Gone already (lapsed, or its gateway restarted), or on a host that
    // cannot be reached: it cannot commit any more either way. A release on
    // head_moved ends the intent whatever the gateway answered: the upload
    // cannot land, and its intent refuses its blocks and commit from now on
    // (the gateway forgets the plan when it lapses; staged null keeps the
    // whole reservation until then). A cancel reports the error instead.
    const gone = e instanceof GatewayError && (e.status === 404 || e.status === 503);
    if (!gone && !reason) throw e;
  }
  return { staged, state: await endUploadIntent(it.id, staged, reason) };
}

/** A commit call whose base_id is not the commit its upload was planned on. */
function baseMismatch(baseId: string, planBaseId: string | null): VolConflict {
  return new VolConflict(400, 'base_mismatch',
    `the upload was planned on ${planBaseId ?? 'another commit'} and can only commit on it; base_id names ${baseId}. Send the plan's base_id, or plan again`,
    { base_id: baseId, plan_base_id: planBaseId });
}

/** An upload that ended done with no commit of its id: its commit was a noop. */
async function madeNoCommit(vol: VolumeRecord, it: UploadIntent): Promise<boolean> {
  const c = await commitById(it.commitId);
  return !c || c.volumeId !== vol.id;
}

/** Uploads planned on this volume that have not committed, been cancelled or lapsed. */
export async function listUploads(vol: VolumeRecord) {
  const rows = await db.select({
    uploadId: volumeCommitIntents.uploadId, createdAt: volumeCommitIntents.createdAt,
    leaseExpiresAt: volumeCommitIntents.leaseExpiresAt, pendingBytes: volumeCommitIntents.pendingBytes,
  }).from(volumeCommitIntents).where(and(
    eq(volumeCommitIntents.volumeId, vol.id), eq(volumeCommitIntents.state, 'active'),
    isNotNull(volumeCommitIntents.uploadId), gt(volumeCommitIntents.leaseExpiresAt, new Date()),
  )).orderBy(volumeCommitIntents.createdAt).limit(100);
  return {
    uploads: rows.map((u: any) => ({
      upload_id: u.uploadId, created_at: u.createdAt.toISOString(), expires_at: u.leaseExpiresAt.toISOString(), reserved_bytes: Number(u.pendingBytes),
    })),
  };
}

/** Normalize an optional commit ref query (`at`) for reads. */
export async function refForRead(vol: VolumeRecord, at: string | undefined): Promise<CommitRecord> {
  const { resolveRef } = await import('./service');
  const c = await resolveRef(vol, at);
  if (!c) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(at ?? 'head')}`, { ref: at ?? 'head' });
  assertIndexed(c);
  return c;
}

/**
 * The files API reads a commit's file index. A commit accepted without one
 * (ptxp-v2 P1) is answered 409 index_pending until its host reports it
 * (usually seconds; vold retries a failed index with a backoff): its data is
 * saved, only this view of it waits.
 */
export function assertIndexed(c: CommitRecord): void {
  if (indexPending(c)) {
    // On demand: a read waiting on it asks a host to build it now.
    void import('./lateIndex').then((m) => m.kickIndex(c, { onDemand: true })).catch(() => {});
    throw new VolConflict(409, 'index_pending', `the file index of commit ${c.id} is still being built; the data is saved. Retry shortly`, { retryable: true, commit_id: c.id });
  }
}
