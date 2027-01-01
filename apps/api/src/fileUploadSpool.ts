// ── FILE UPLOAD SPOOL ───────────────────────────────────────────────────────
//
// PUT /files receives the whole client body onto local disk and checks its
// length BEFORE the guest sees write_file. The guest truncates its destination
// and then copies, so replaying an interrupted client body would corrupt an
// existing file. Only a complete spool is ever replayed.
//
// Admission, in order (released in reverse, always, by dispose):
//   1. a streamed-transfer slot (bodyBudget.acquireBodyTransfer, per-org capped);
//   2. a small memory envelope for the one input chunk being written
//      (Bun >= 1.4.2 hands request bodies over in chunks of ~1.5 MiB or less);
//   3. a spool slot plus a disk reservation: the declared length, or the
//      transport cap when nothing was declared. The reservation settles to the
//      real size at EOF. Spool slots are capped per org too, because the
//      transfer pool is much larger than the spool and one org could otherwise
//      hold every spool slot. The per-org cap queues (it does not refuse): a
//      capped org's waiters are skipped, not head-of-line, so other orgs pass.
// Every stage waits (bounded, abortable) instead of refusing at once.
//
// Disk: the reservation must also fit the filesystem's real free space minus
// PT_FILE_UPLOAD_SPOOL_MIN_FREE_BYTES, net of bytes other admitted uploads may
// still write. A failed rm keeps only that file's disk bytes counted (retried
// with backoff, then re-checked at every admission scan); slots and memory are
// released regardless, so repeated rm failures cannot strangle admission.
//
// Orphans: each process writes under `.owner-<pid>-<uuid>` and heartbeats the
// directory's mtime while it holds files. A peer directory is reclaimed when
// its PID is dead OR its heartbeat is stale (a PID can be reused, and in a
// container every CP is PID 1). Loose root `*.upload` files (never written by
// this version) are counted while young and deleted once old.

import { lstat, mkdir, open, readdir, rm, stat, statfs, utimes, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_REQUEST_BODY_BYTES, SERVER_IDLE_TIMEOUT_S } from './limits';
import {
  BODY_BUDGET_BYTES, BODY_BUDGET_WAIT_MS, BodyBudgetExhausted, acquireBodyBudget, acquireBodyTransfer, parsePositiveInt,
  type BodyBudgetLease,
} from './bodyBudget';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

type FileUploadSpoolLimits = {
  dir: string;
  capacityBytes: number;
  maxActive: number;
  maxPerOrg: number;
  maxWaiters: number;
  waitMs: number;
  idleReceiveMs: number;
  absoluteReceiveMs: number;
  minFreeBytes: number;
  inputEnvelopeBytes: number;
  maxInputChunkBytes: number;
  orphanAgeMs: number;
  ownerStaleMs: number;
};

const nonNegativeInt = (raw: string | undefined, dflt: number) => {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 0 ? v : dflt;
};

/** Every knob, resolved and clamped from an environment. Pure, so the parsing is testable. */
export function fileUploadSpoolLimitsFromEnv(env: Record<string, string | undefined>): FileUploadSpoolLimits {
  // A spool smaller than one transport-cap body would refuse every undeclared upload.
  const capacityBytes = Math.max(MAX_REQUEST_BODY_BYTES, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_BYTES, 4 * GiB));
  const maxActive = Math.min(4096, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_MAX_ACTIVE, 32));
  // Three quarters of the slots (24 of 32): one org's scripted fan-out of 16+
  // parallel uploads still runs at once, while a quarter always stays free for
  // every other org. A capped org waits in the queue rather than failing.
  const maxPerOrg = Math.min(maxActive, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_MAX_PER_ORG, Math.max(4, Math.floor(maxActive * 3 / 4))));
  // Below Bun.serve's idleTimeout, which closes a silent request body first:
  // at 120 s the 408 below could never be sent (the client saw a reset at 60 s).
  const idleCeilingMs = (SERVER_IDLE_TIMEOUT_S - 10) * 1000;
  const idleReceiveMs = Math.min(idleCeilingMs, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_IDLE_MS ?? env.PT_FILE_UPLOAD_SPOOL_RECEIVE_MS, idleCeilingMs));
  const absoluteReceiveMs = Math.max(idleReceiveMs, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_ABSOLUTE_MS, 900_000));
  // Envelope never above the whole memory budget (it would never be admitted).
  const inputEnvelopeBytes = Math.min(BODY_BUDGET_BYTES, parsePositiveInt(env.PT_FILE_UPLOAD_INPUT_ENVELOPE_BYTES, 2 * MiB));
  const maxInputChunkBytes = Math.max(inputEnvelopeBytes, parsePositiveInt(env.PT_FILE_UPLOAD_MAX_INPUT_CHUNK_BYTES, 4 * MiB));
  const ownerStaleMs = Math.max(60_000, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_OWNER_STALE_MS, 10 * 60_000));
  return {
    dir: env.PT_FILE_UPLOAD_SPOOL_DIR || '/var/lib/platinum/file-upload-spool',
    capacityBytes,
    maxActive,
    maxPerOrg,
    maxWaiters: Math.min(4096, parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_MAX_WAITERS, 128)),
    waitMs: parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_WAIT_MS, BODY_BUDGET_WAIT_MS),
    idleReceiveMs,
    absoluteReceiveMs,
    minFreeBytes: nonNegativeInt(env.PT_FILE_UPLOAD_SPOOL_MIN_FREE_BYTES, GiB),
    inputEnvelopeBytes,
    maxInputChunkBytes,
    orphanAgeMs: parsePositiveInt(env.PT_FILE_UPLOAD_SPOOL_ORPHAN_AGE_MS, 24 * 60 * 60_000),
    ownerStaleMs,
  };
}

const ENV_LIMITS = fileUploadSpoolLimitsFromEnv(process.env);
let L: FileUploadSpoolLimits = { ...ENV_LIMITS };

export const FILE_UPLOAD_SPOOL_DIR = ENV_LIMITS.dir;
export const FILE_UPLOAD_SPOOL_BYTES = ENV_LIMITS.capacityBytes;
const FILE_UPLOAD_SPOOL_MAX_ACTIVE = ENV_LIMITS.maxActive;
const FILE_UPLOAD_SPOOL_MAX_PER_ORG = ENV_LIMITS.maxPerOrg;
const FILE_UPLOAD_SPOOL_MAX_WAITERS = ENV_LIMITS.maxWaiters;
const FILE_UPLOAD_SPOOL_WAIT_MS = ENV_LIMITS.waitMs;
const FILE_UPLOAD_SPOOL_IDLE_MS = ENV_LIMITS.idleReceiveMs;
const FILE_UPLOAD_SPOOL_ABSOLUTE_MS = ENV_LIMITS.absoluteReceiveMs;
const FILE_UPLOAD_SPOOL_MIN_FREE_BYTES = ENV_LIMITS.minFreeBytes;
const FILE_UPLOAD_INPUT_ENVELOPE_BYTES = ENV_LIMITS.inputEnvelopeBytes;
// The unit the spool writes and replays in. Every replayed chunk is a fresh
// allocation, an awaited read and two JS stream hops (the spool's pull, then
// prefixedStream's) before Bun's native sink: a 64 MiB upload at 64 KiB was
// 1,024 of each. Measured through this exact pipeline (Bun 1.3.14, 64 MiB
// body into a local sink): 1,401 ms CPU per GB at 64 KiB, 846 at 256 KiB,
// 588 at 1 MiB. On the lane, the PR benchmark's mixed-arrivals load moves
// 64 MiB files through a CP whose single thread saturated (2026-10-28). 1 MiB
// stays inside the 2 MiB input envelope each upload is already accounted for.
export const FILE_UPLOAD_SPOOL_CHUNK_BYTES = 1024 * 1024;

/**
 * `body` re-cut into chunks of at most `maxChunk` bytes, as views of the
 * chunks it already holds (nothing is copied). For a body the control plane
 * fetched itself, such as an S3 object it spools for a Worker: those bytes are
 * already in memory when a chunk arrives, so the spool's per-chunk cap, which
 * bounds what a CLIENT can make the CP hold, has nothing to protect there.
 * Without this, one large upstream chunk failed the whole read as
 * "chunk-oversize" (a 503 claiming the CP was at capacity); a local MinIO
 * hands out 5 MiB at once.
 */
export function splitBodyChunks(body: ReadableStream<Uint8Array>, maxChunk = FILE_UPLOAD_SPOOL_CHUNK_BYTES): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let held: Uint8Array | undefined;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!held || offset >= held.byteLength) {
        const next = await reader.read();
        if (next.done) { controller.close(); return; }
        held = next.value;
        offset = 0;
      }
      const end = Math.min(held.byteLength, offset + maxChunk);
      controller.enqueue(held.subarray(offset, end));
      offset = end;
    },
    cancel(reason) { return reader.cancel(reason); },
  }, { highWaterMark: 0 });
}

type FileUploadSpoolRefusal =
  | 'busy'                 // no slot / capacity within the wait
  | 'org-cap'              // this org already holds or awaits its share
  | 'disk-short'           // the filesystem lacks reserve + minimum free
  | 'too-large-for-spool'  // the reservation exceeds the whole spool
  | 'unavailable'          // the spool directory cannot be used or scanned
  | 'chunk-oversize'       // an input chunk larger than the accounted envelope
  | 'transfer'             // no streamed-transfer slot
  | 'memory';              // no memory envelope

export class FileUploadSpoolExhausted extends Error {
  readonly code = 'overloaded';
  readonly retryAfterS = 1;
  constructor(readonly reason: FileUploadSpoolRefusal = 'busy', options?: { cause?: unknown }) {
    super(`file upload spool is busy (${reason}), retry shortly`, options);
  }
}
export class FileUploadTooLarge extends Error {
  constructor() { super(`file too large: maximum is ${MAX_REQUEST_BODY_BYTES} bytes`); }
}
export class FileUploadLengthMismatch extends Error {
  constructor() { super('upload body length does not match Content-Length'); }
}
/** Bun.serve's maxRequestBodySize tripped on a body with no (or a false) Content-Length. */
function isBodyOverTransportCap(error: unknown): boolean {
  return /maxRequestBodySize/.test((error as Error | undefined)?.message ?? '');
}

export class FileUploadReceiveTimeout extends Error {
  override readonly name = 'FileUploadReceiveTimeout';
  constructor(readonly kind: 'idle' | 'absolute') { super(`file upload receive timed out (${kind})`); }
}

const abortError = () => Object.assign(new Error('upload aborted'), { name: 'AbortError' });
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const isNotFound = (error: unknown) => errno(error) === 'ENOENT';

// ── injectable filesystem edges (tests) ─────────────────────────────────────
type StatfsLike = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
type RmLike = (path: string, options: { force?: boolean; recursive?: boolean }) => Promise<void>;
let statfsImpl: StatfsLike = (path) => statfs(path);
let rmImpl: RmLike = (path, options) => rm(path, options);
let retryDelaysMs = [1_000, 10_000, 60_000];
/** The receive loop's idle and absolute timers. Real timers in production; a
 *  test swaps in a virtual clock so the timeouts never depend on runner load. */
export type ReceiveTimers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const REAL_RECEIVE_TIMERS: ReceiveTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
let receiveTimers = REAL_RECEIVE_TIMERS;
const HEARTBEAT_MS = 60_000;

// ── state ───────────────────────────────────────────────────────────────────
type GrantState = { org: string; held: number; written: number };
type Waiter = {
  bytes: number; org: string; resolve: (grant: SpoolGrant) => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>; signal?: AbortSignal; onAbort?: () => void;
};
type Retained = { bytes: number; attempt: number; timer?: ReturnType<typeof setTimeout> };

let generation = 0;
let usedBytes = 0;
let externalBytes = 0;
let active = 0;
const grants = new Set<GrantState>();
const orgs = new Map<string, { active: number; waiting: number }>();
const waiters: Waiter[] = [];
const retained = new Map<string, Retained>();
let accounting: Promise<void> | undefined;
let resolvedDir: string | undefined;
let fallbackDir = join(tmpdir(), 'platinum-file-upload-spool');
let warnedFallback = false;
let heartbeat: ReturnType<typeof setInterval> | undefined;
const spoolOwner = `${process.pid}-${randomUUID()}`;
const ownerPrefix = '.owner-';
const counters = {
  admitted: 0, waited: 0, refusedBusy: 0, refusedOrgCap: 0, refusedDiskShort: 0, refusedUnavailable: 0,
  chunkOversize: 0, rmFailures: 0, orphans: 0, reclaimedOwners: 0, reclaimedFiles: 0, receiveTimeouts: 0,
};

const retainedBytes = () => { let n = 0; for (const r of retained.values()) n += r.bytes; return n; };
const orgKey = (orgId: string | null | undefined) => (typeof orgId === 'string' ? orgId : '');
const orgEntry = (org: string) => { let e = orgs.get(org); if (!e) { e = { active: 0, waiting: 0 }; orgs.set(org, e); } return e; };
const orgForget = (org: string) => { const e = orgs.get(org); if (e && e.active <= 0 && e.waiting <= 0) orgs.delete(org); };
const orgAtCap = (org: string) => (orgs.get(org)?.active ?? 0) >= L.maxPerOrg;
/** One org may queue at most half the waiter list, so a flood cannot lock other orgs out of the queue. */
const orgWaiterLimit = () => Math.max(1, Math.floor(L.maxWaiters / 2));

// ── directory ───────────────────────────────────────────────────────────────
const FALLBACK_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR']);

/** The configured directory, or a private tmpdir one when it cannot be created (Mac dev, unprivileged units). */
async function spoolDir(): Promise<string> {
  if (resolvedDir) {
    await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    return resolvedDir;
  }
  try {
    await mkdir(L.dir, { recursive: true, mode: 0o700 });
    resolvedDir = L.dir;
  } catch (error) {
    if (!FALLBACK_CODES.has(errno(error) ?? '')) throw error;
    await mkdir(fallbackDir, { recursive: true, mode: 0o700 });
    // A shared tmpdir: refuse a directory someone else created or a symlink planted there.
    const info = await lstat(fallbackDir);
    const uid = typeof process.getuid === 'function' ? process.getuid() : info.uid;
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
      throw new Error(`file upload spool fallback ${fallbackDir} is not a private directory owned by this user`);
    }
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(`[file-upload-spool] cannot use ${L.dir} (${errno(error)}); spooling uploads under ${fallbackDir}`);
    }
    resolvedDir = fallbackDir;
  }
  return resolvedDir;
}
const ownerDirIn = (dir: string) => join(dir, `${ownerPrefix}${spoolOwner}`);

function ownerPidIsLive(name: string): boolean {
  const match = new RegExp(`^${ownerPrefix}(\\d+)-`).exec(name);
  if (!match) return true;
  try { process.kill(Number(match[1]), 0); return true; }
  catch (error) { return errno(error) !== 'ESRCH'; }
}

/** Bytes of a live peer's files; files past the orphan age are reclaimed even there. */
async function peerUploadBytes(dir: string, now: number): Promise<number> {
  let bytes = 0;
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.upload')) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (now - info.mtimeMs > L.orphanAgeMs && await reclaim(path, false)) continue;
      bytes += info.size;
    } catch (error) { if (!isNotFound(error)) throw error; }
  }
  return bytes;
}

async function reclaim(path: string, recursive: boolean): Promise<boolean> {
  try {
    await rmImpl(path, { recursive, force: true });
    if (recursive) counters.reclaimedOwners++; else counters.reclaimedFiles++;
    console.warn(`[file-upload-spool] reclaimed orphan ${path}`);
    return true;
  } catch (error) {
    console.warn(`[file-upload-spool] could not reclaim orphan ${path}: ${(error as Error)?.message ?? error}`);
    return false;
  }
}

async function recursiveUploadBytes(path: string): Promise<number> {
  let bytes = 0;
  try {
    for (const name of await readdir(path)) {
      try { const info = await stat(join(path, name)); if (info.isFile()) bytes += info.size; }
      catch (error) { if (!isNotFound(error)) throw error; }
    }
  } catch (error) { if (!isNotFound(error)) throw error; }
  return bytes;
}

/**
 * Recount what other owners (and our own failed removals) really hold on disk.
 * A peer may remove a file between readdir and stat; permission and I/O errors
 * are not races and fail admission closed rather than hide disk usage.
 */
async function accountExistingSpoolFiles(): Promise<void> {
  if (accounting) return accounting;
  accounting = (async () => {
    const dir = await spoolDir();
    const now = Date.now();
    let counted = 0;
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      try {
        const info = await stat(path);
        if (info.isFile() && name.endsWith('.upload')) {
          if (now - info.mtimeMs > L.orphanAgeMs && await reclaim(path, false)) continue;
          counted += info.size;
          continue;
        }
        if (!info.isDirectory() || !name.startsWith(ownerPrefix) || name === `${ownerPrefix}${spoolOwner}`) continue;
        if (!ownerPidIsLive(name) || now - info.mtimeMs > L.ownerStaleMs) {
          if (await reclaim(path, true)) continue;
          counted += await recursiveUploadBytes(path);
          continue;
        }
        counted += await peerUploadBytes(path, now);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    // Our own removals that exhausted their timed retries: try again now, and
    // count whatever is really still there.
    for (const [path, entry] of retained) {
      if (entry.timer) continue;
      try { await rmImpl(path, { force: true }); retained.delete(path); continue; } catch {}
      try { entry.bytes = (await stat(path)).size; }
      catch (error) { if (isNotFound(error)) retained.delete(path); }
    }
    externalBytes = counted;
  })();
  try { await accounting; } finally { accounting = undefined; }
}

function syncHeartbeat() {
  const needed = active > 0 || retained.size > 0;
  if (needed && !heartbeat) {
    heartbeat = setInterval(() => {
      if (!resolvedDir) return;
      const now = new Date();
      utimes(ownerDirIn(resolvedDir), now, now).catch(() => {});
    }, HEARTBEAT_MS);
    (heartbeat as { unref?: () => void }).unref?.();
  } else if (!needed && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
}

// ── slots and disk quota ────────────────────────────────────────────────────

/** A spool slot plus its disk reservation. Calling it releases both (idempotent). */
interface SpoolGrant {
  (): void;
  /** Shrink the disk reservation to the bytes actually spooled. Never grows. */
  settle(actualBytes: number): void;
  /** Record bytes written so far (for the free-space check of later admissions). */
  progress(writtenBytes: number): void;
  readonly heldBytes: number;
}

function canGrant(bytes: number) {
  return active < L.maxActive && usedBytes + externalBytes + retainedBytes() + bytes <= L.capacityBytes;
}

function grant(bytes: number, org: string): SpoolGrant {
  const gen = generation;
  const state: GrantState = { org, held: bytes, written: 0 };
  usedBytes += bytes;
  active++;
  orgEntry(org).active++;
  grants.add(state);
  counters.admitted++;
  syncHeartbeat();
  let released = false;
  const release = (() => {
    if (released) return;
    released = true;
    if (gen !== generation) return;
    usedBytes -= state.held;
    active--;
    grants.delete(state);
    const e = orgs.get(org);
    if (e) { e.active--; orgForget(org); }
    syncHeartbeat();
    drain();
  }) as SpoolGrant;
  release.settle = (actualBytes: number) => {
    if (released || gen !== generation) return;
    const next = Math.max(0, Math.min(state.held, Math.floor(Number(actualBytes) || 0)));
    if (next === state.held) return;
    usedBytes -= state.held - next;
    state.held = next;
    drain();
  };
  release.progress = (writtenBytes: number) => { state.written = Math.max(state.written, Math.floor(Number(writtenBytes) || 0)); };
  Object.defineProperty(release, 'heldBytes', { get: () => state.held });
  return release;
}

function removeWaiter(w: Waiter): boolean {
  const i = waiters.indexOf(w);
  if (i < 0) return false;
  waiters.splice(i, 1);
  clearTimeout(w.timer);
  if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
  const e = orgs.get(w.org);
  if (e) { e.waiting--; orgForget(w.org); }
  return true;
}

/**
 * FIFO over waiters whose org is under its cap. A capped org's waiters are
 * skipped (they keep their place for when a slot of theirs frees); the first
 * eligible waiter that does not fit stops the scan, so a large reservation is
 * never starved by smaller ones behind it.
 */
function drain() {
  for (let i = 0; i < waiters.length;) {
    const w = waiters[i];
    if (orgAtCap(w.org)) { i++; continue; }
    if (!canGrant(w.bytes)) return;
    removeWaiter(w);
    w.resolve(grant(w.bytes, w.org));
  }
}

const hasEligibleWaiter = () => waiters.some((w) => !orgAtCap(w.org));

/**
 * Reserve a spool slot and `bytes` of spool quota (`max`, the transport cap
 * by default, when `bytes` is not a valid size). Waits up to `waitMs`, abortable. An org that
 * already holds FILE_UPLOAD_SPOOL_MAX_PER_ORG slots waits too (refused as
 * 'org-cap' if still capped when the wait ends); only an org already queueing
 * half the waiter list is refused at once.
 */
export async function acquireFileUploadSpool(
  bytes: number, waitMs = L.waitMs, signal?: AbortSignal, orgId?: string | null, max = MAX_REQUEST_BODY_BYTES,
): Promise<SpoolGrant> {
  if (signal?.aborted) throw abortError();
  const reserve = Number.isSafeInteger(bytes) && bytes >= 0 ? Math.min(bytes, max) : max;
  if (reserve > L.capacityBytes) { counters.refusedBusy++; throw new FileUploadSpoolExhausted('too-large-for-spool'); }
  try { await accountExistingSpoolFiles(); }
  catch (error) {
    counters.refusedUnavailable++;
    console.warn(`[file-upload-spool] spool unavailable: ${(error as Error)?.message ?? error}`);
    throw new FileUploadSpoolExhausted('unavailable', { cause: error });
  }
  if (signal?.aborted) throw abortError();
  const org = orgKey(orgId);
  if ((orgs.get(org)?.waiting ?? 0) >= orgWaiterLimit()) {
    counters.refusedOrgCap++;
    throw new FileUploadSpoolExhausted('org-cap');
  }
  drain();
  if (!orgAtCap(org) && !hasEligibleWaiter() && canGrant(reserve)) return grant(reserve, org);
  if (!(waitMs > 0) || waiters.length >= L.maxWaiters) {
    const capped = orgAtCap(org);
    if (capped) counters.refusedOrgCap++; else counters.refusedBusy++;
    throw new FileUploadSpoolExhausted(capped ? 'org-cap' : 'busy');
  }
  counters.waited++;
  return new Promise<SpoolGrant>((resolve, reject) => {
    const w: Waiter = { bytes: reserve, org, resolve, reject, signal, timer: undefined as unknown as ReturnType<typeof setTimeout> };
    w.timer = setTimeout(() => {
      if (!removeWaiter(w)) return;
      const capped = orgAtCap(w.org);
      if (capped) counters.refusedOrgCap++; else counters.refusedBusy++;
      reject(new FileUploadSpoolExhausted(capped ? 'org-cap' : 'busy'));
      drain();
    }, Math.min(waitMs, 2 ** 31 - 1));
    if (signal) {
      w.onAbort = () => { if (removeWaiter(w)) { reject(abortError()); drain(); } };
      signal.addEventListener('abort', w.onAbort, { once: true });
    }
    waiters.push(w);
    orgEntry(org).waiting++;
  });
}

/**
 * Refuse when the filesystem cannot hold this reservation plus what other uploads may still write.
 *
 * Free-space requirement: an upload without Content-Length reserves the whole
 * transport cap (128 MiB) up front, so a full spool of undeclared uploads
 * (32 by default) needs capacity (4 GiB) plus PT_FILE_UPLOAD_SPOOL_MIN_FREE_BYTES
 * (1 GiB) free on the spool filesystem, or the later ones 503 'disk-short'.
 * Size the CP's /var/lib/platinum for that, or lower the spool knobs. The
 * reservation is deliberately not grown in steps as bytes arrive: a step that
 * failed mid-body would refuse an upload after the client had already sent it.
 */
async function checkDiskFree(dir: string, own: SpoolGrant): Promise<void> {
  let free: number;
  try {
    const s = await statfsImpl(dir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch (error) {
    counters.refusedUnavailable++;
    throw new FileUploadSpoolExhausted('unavailable', { cause: error });
  }
  let pending = 0;
  for (const g of grants) pending += Math.max(0, g.held - g.written);
  // `pending` includes our own reservation (nothing written yet).
  if (!Number.isFinite(free) || free < pending + L.minFreeBytes) {
    counters.refusedDiskShort++;
    console.warn(`[file-upload-spool] refusing upload: ${free} bytes free, ${pending} reserved-unwritten, ${L.minFreeBytes} minimum (reserve ${own.heldBytes})`);
    throw new FileUploadSpoolExhausted('disk-short');
  }
}

function retainOrphan(path: string, bytes: number) {
  retained.set(path, { bytes, attempt: 0 });
  scheduleRetry(path);
  syncHeartbeat();
}
function scheduleRetry(path: string) {
  const entry = retained.get(path);
  if (!entry) return;
  if (entry.attempt >= retryDelaysMs.length) {
    entry.timer = undefined;
    counters.orphans++;
    console.warn(`[file-upload-spool] giving up removing ${path} (${entry.bytes} bytes stay counted until an admission scan removes it)`);
    return;
  }
  const gen = generation;
  entry.timer = setTimeout(async () => {
    if (gen !== generation || retained.get(path) !== entry) return;
    try {
      await rmImpl(path, { force: true });
      retained.delete(path);
      syncHeartbeat();
      drain();
    } catch {
      entry.attempt++;
      scheduleRetry(path);
    }
  }, retryDelaysMs[entry.attempt]);
  (entry.timer as { unref?: () => void }).unref?.();
}

// ── the upload ──────────────────────────────────────────────────────────────

export type FileUploadSpool = {
  readonly path: string;
  readonly size: number;
  openReadable(): Promise<ReadableStream<Uint8Array>>;
  /** Idempotent. Always releases the transfer slot, memory envelope and spool slot; a failed rm keeps only disk quota. */
  dispose(): Promise<void>;
};

function admissionError(error: unknown, kind: 'transfer' | 'memory'): Error {
  if ((error as Error)?.name === 'AbortError') return error as Error;
  if (error instanceof BodyBudgetExhausted) return new FileUploadSpoolExhausted(error.reason === 'org-cap' ? 'org-cap' : kind, { cause: error });
  return error as Error;
}

/**
 * Fully receive and validate a file upload before the guest sees write_file. With `onProgress`, a caller may
 * read the bytes already on disk before the body ends (a browser upload's parts, written to a scratch directory
 * the browser cannot see and removed if the upload fails); nothing becomes a guest's file before the spool resolves.
 * A disconnect, timeout or length mismatch leaves no spool file and holds nothing.
 * `maxBytes` (default the transport cap) bounds a body that is not a request's.
 */
export async function spoolFileUpload(
  body: ReadableStream<Uint8Array> | null,
  declaredLength: number | null,
  signal?: AbortSignal,
  options?: {
    orgId?: string | null;
    maxBytes?: number;
    /** Each time more of the body is on disk: the spool file and how many bytes it holds. A reader may read those
     *  bytes before the body ends; the file is removed if the upload fails. */
    onProgress?: (path: string, written: number) => void;
  },
): Promise<FileUploadSpool> {
  const declared = declaredLength !== null && Number.isSafeInteger(declaredLength) && declaredLength >= 0 ? declaredLength : null;
  const max = options?.maxBytes ?? MAX_REQUEST_BODY_BYTES;
  if (declared !== null && declared > max) throw new FileUploadTooLarge();
  const orgId = options?.orgId;
  const deadline = Date.now() + L.waitMs;
  const remaining = () => Math.max(1, deadline - Date.now());

  let releaseTransfer: (() => void) | undefined;
  let memory: BodyBudgetLease | undefined;
  let spool: SpoolGrant | undefined;
  const releaseAdmission = () => {
    const s = spool, m = memory, t = releaseTransfer;
    spool = undefined; memory = undefined; releaseTransfer = undefined;
    s?.(); m?.(); t?.();
  };

  try { releaseTransfer = await acquireBodyTransfer(orgId, remaining(), signal); }
  catch (error) { throw admissionError(error, 'transfer'); }
  try { memory = await acquireBodyBudget(L.inputEnvelopeBytes, remaining(), signal); }
  catch (error) { releaseAdmission(); throw admissionError(error, 'memory'); }
  try { spool = await acquireFileUploadSpool(declared ?? max, remaining(), signal, orgId, max); }
  catch (error) { releaseAdmission(); throw error; }

  const grantRef = spool;
  let file: FileHandle | undefined;
  let path = '';
  let written = 0;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      const handle = file;
      file = undefined;
      if (handle) await handle.close().catch(() => {});
      if (path) {
        try { await rmImpl(path, { force: true }); }
        catch (error) {
          counters.rmFailures++;
          console.warn(`[file-upload-spool] rm ${path} failed: ${(error as Error)?.message ?? error}; retrying`);
          retainOrphan(path, written);
        }
      }
    } finally {
      releaseAdmission();
    }
  };

  try {
    if (signal?.aborted) throw abortError();
    const dir = await spoolDir().catch((error) => {
      counters.refusedUnavailable++;
      throw new FileUploadSpoolExhausted('unavailable', { cause: error });
    });
    await checkDiskFree(dir, grantRef);
    const owner = ownerDirIn(dir);
    const candidate = join(owner, `${randomUUID()}.upload`);
    // A peer's scan may reclaim our empty, idle owner directory between mkdir
    // and open; recreate it once rather than fail the upload.
    for (let attempt = 0; ; attempt++) {
      await mkdir(owner, { recursive: true, mode: 0o700 });
      const now = new Date();
      await utimes(owner, now, now).catch(() => {});
      try { file = await open(candidate, 'wx', 0o600); break; }
      catch (error) { if (attempt > 0 || !isNotFound(error)) throw error; }
    }
    path = candidate;

    const reader = body?.getReader();
    // `reader.cancel()` commonly resolves a pending read as `{ done: true }`.
    // Keep the cancellation cause so a truncated unknown-length request is
    // never mistaken for a completed upload.
    let receiveFailure: Error | undefined;
    const cancelReader = (error: Error) => {
      receiveFailure ??= error;
      reader?.cancel(receiveFailure).catch(() => {});
    };
    const onAbort = () => cancelReader(abortError());
    const onIdle = () => { counters.receiveTimeouts++; cancelReader(new FileUploadReceiveTimeout('idle')); };
    const onAbsolute = () => { counters.receiveTimeouts++; cancelReader(new FileUploadReceiveTimeout('absolute')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timers = receiveTimers;
    let idle = timers.set(onIdle, L.idleReceiveMs);
    const absolute = timers.set(onAbsolute, L.absoluteReceiveMs);
    try {
      while (reader) {
        if (signal?.aborted) throw abortError();
        const next = await reader.read().catch((error: unknown) => {
          if (receiveFailure) throw receiveFailure;
          if (signal?.aborted) throw abortError();
          // Bun has already answered 413 and ends the body with this error; say
          // so, rather than let the route log a 500 the client never saw.
          if (isBodyOverTransportCap(error)) throw new FileUploadTooLarge();
          throw error;
        });
        if (receiveFailure) throw receiveFailure;
        if (next.done) break;
        timers.clear(idle);
        idle = timers.set(onIdle, L.idleReceiveMs);
        const value = next.value;
        if (!value?.byteLength) continue;
        if (value.byteLength > L.maxInputChunkBytes) {
          counters.chunkOversize++;
          console.warn(`[file-upload-spool] spool-chunk-oversize: ${value.byteLength} bytes > ${L.maxInputChunkBytes}`);
          throw new FileUploadSpoolExhausted('chunk-oversize');
        }
        if (written + value.byteLength > max) throw new FileUploadTooLarge();
        if (declared !== null && written + value.byteLength > declared) throw new FileUploadLengthMismatch();
        for (let offset = 0; offset < value.byteLength;) {
          const end = Math.min(value.byteLength, offset + FILE_UPLOAD_SPOOL_CHUNK_BYTES);
          const { bytesWritten } = await file.write(value.subarray(offset, end));
          if (bytesWritten !== end - offset) throw new Error('short file upload spool write');
          offset = end;
          written += bytesWritten;
        }
        grantRef.progress(written);
        options?.onProgress?.(path, written);
        if (receiveFailure) throw receiveFailure;
      }
    } catch (error) {
      // Not awaited: a request body's cancel can stay pending while the client
      // is still sending (seen after an ENOSPC spool write on Bun 1.4.2), and
      // awaiting it pinned the slot, envelope, reservation and open file.
      reader?.cancel(error).catch(() => {});
      throw error;
    } finally {
      timers.clear(idle); timers.clear(absolute);
      signal?.removeEventListener('abort', onAbort);
      try { reader?.releaseLock(); } catch {}
    }
    if (declared !== null && written !== declared) throw new FileUploadLengthMismatch();
    await file.close();
    file = undefined;
    // The disk reservation was the declared length or the transport cap; the
    // file is now exactly `written` bytes and stays so through guest replay.
    grantRef.settle(written);
    const size = written;
    const spoolPath = path;
    return {
      path: spoolPath,
      size,
      async openReadable() {
        if (disposed) throw new Error('file upload spool already disposed');
        const input = await open(spoolPath, 'r');
        let position = 0;
        let closed = false;
        const close = async () => { if (!closed) { closed = true; await input.close().catch(() => {}); } };
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (position >= size) { await close(); controller.close(); return; }
              const buffer = new Uint8Array(Math.min(FILE_UPLOAD_SPOOL_CHUNK_BYTES, size - position));
              const { bytesRead } = await input.read(buffer, 0, buffer.byteLength, position);
              if (!bytesRead) throw new Error('truncated file upload spool');
              position += bytesRead;
              controller.enqueue(buffer.subarray(0, bytesRead));
            } catch (error) { await close(); controller.error(error); }
          },
          async cancel() { await close(); },
        });
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * How far a spool has got, for readers that start before the body ends: `waitFor(n)` answers the spool file once
 * it holds `n` bytes, and rejects when the upload fails or ends short of `n`. `held()` is how many bytes it holds:
 * every one of them was written in full (onProgress is called after each write).
 */
export function spoolProgress() {
  let path = '';
  let written = 0;
  let failure: { error: unknown } | null = null;
  let ended = false;
  const waiters: Array<{ n: number; resolve: (path: string) => void; reject: (error: unknown) => void }> = [];
  const settle = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (failure) w.reject(failure.error);
      else if (path && written >= w.n) w.resolve(path);
      else if (ended) w.reject(new Error(`the upload ended at ${written} bytes, before byte ${w.n}`));
      else continue;
      waiters.splice(i, 1);
    }
  };
  return {
    progress(p: string, n: number) { path = p; written = n; settle(); },
    end() { ended = true; settle(); },
    fail(error: unknown) { failure ??= { error }; settle(); },
    held: () => written,
    waitFor(n: number): Promise<string> {
      return new Promise((resolve, reject) => { waiters.push({ n, resolve, reject }); settle(); });
    },
  };
}
export type SpoolProgress = ReturnType<typeof spoolProgress>;

/**
 * The first `size` bytes of a spool that is still receiving, as they land: each pull hands on what the spool holds
 * past the last read, up to `chunkBytes`, waiting only for the next byte. It errors when the upload fails or ends
 * short. `close()` (also cancel, EOF or an error) closes its file handle and stops a pending wait from reading;
 * the stream may be locked by its consumer, so the caller closes it this way.
 */
export function spoolTail(progress: SpoolProgress, size: number, chunkBytes = FILE_UPLOAD_SPOOL_CHUNK_BYTES): {
  stream: ReadableStream<Uint8Array>; close: () => Promise<void>;
} {
  let input: FileHandle | undefined;
  let position = 0;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const handle = input;
    input = undefined;
    await handle?.close().catch(() => {});
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (position >= size) { await close(); controller.close(); return; }
        const path = await progress.waitFor(position + 1);
        if (closed) return;
        input ??= await open(path, 'r');
        // A close while the open was pending: nothing else will close this handle.
        if (closed) { const h = input; input = undefined; await h.close().catch(() => {}); return; }
        const n = Math.min(chunkBytes, size - position, progress.held() - position);
        const buffer = new Uint8Array(n);
        const { bytesRead } = await input.read(buffer, 0, n, position);
        if (!bytesRead) throw new Error('truncated file upload spool');
        position += bytesRead;
        controller.enqueue(bytesRead === n ? buffer : buffer.subarray(0, bytesRead));
      } catch (error) {
        await close();
        controller.error(error);
      }
    },
    async cancel() { await close(); },
  }, { highWaterMark: 0 });
  return { stream, close };
}

export function fileUploadSpoolStats() {
  const retainedTotal = retainedBytes();
  return {
    dir: resolvedDir ?? L.dir,
    capacityBytes: L.capacityBytes,
    maxActive: L.maxActive,
    maxPerOrg: L.maxPerOrg,
    usedBytes,
    externalBytes,
    retainedBytes: retainedTotal,
    retainedFiles: retained.size,
    totalReservedBytes: usedBytes + externalBytes + retainedTotal,
    active,
    waiters: waiters.length,
    orgs: orgs.size,
    ...counters,
  };
}

// ── test hooks ──────────────────────────────────────────────────────────────
export function _resetFileUploadSpoolForTests() {
  for (const w of waiters.splice(0)) { clearTimeout(w.timer); if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort); w.reject(new FileUploadSpoolExhausted('busy')); }
  for (const entry of retained.values()) if (entry.timer) clearTimeout(entry.timer);
  retained.clear();
  grants.clear();
  orgs.clear();
  usedBytes = 0; externalBytes = 0; active = 0; accounting = undefined;
  generation++;
  syncHeartbeat();
  for (const k of Object.keys(counters) as Array<keyof typeof counters>) counters[k] = 0;
  L = { ...ENV_LIMITS, dir: L.dir };
  statfsImpl = (path) => statfs(path);
  rmImpl = (path, options) => rm(path, options);
  retryDelaysMs = [1_000, 10_000, 60_000];
  receiveTimers = REAL_RECEIVE_TIMERS;
  resolvedDir = undefined;
}
export function _setFileUploadSpoolDirForTests(path: string, fallback?: string) {
  L = { ...L, dir: path };
  if (fallback) fallbackDir = fallback;
  resolvedDir = undefined; externalBytes = 0; accounting = undefined; warnedFallback = false;
}
export function _setFileUploadSpoolLimitsForTests(limits: Partial<FileUploadSpoolLimits>) { L = { ...L, ...limits }; }
export function _setFileUploadSpoolReceiveTimeoutForTests(idleMs: number, absoluteMs = Math.max(idleMs, L.absoluteReceiveMs)) {
  L = { ...L, idleReceiveMs: idleMs, absoluteReceiveMs: absoluteMs };
}
export function _setFileUploadSpoolReceiveTimersForTests(timers: ReceiveTimers) { receiveTimers = timers; }
export function _setFileUploadSpoolFsForTests(fs: { statfs?: StatfsLike; rm?: RmLike; retryDelaysMs?: number[] }) {
  if (fs.statfs) statfsImpl = fs.statfs;
  if (fs.rm) rmImpl = fs.rm;
  if (fs.retryDelaysMs) retryDelaysMs = fs.retryDelaysMs;
}
