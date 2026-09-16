import { mkdir, open, readdir, rm, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_REQUEST_BODY_BYTES } from './limits';
import { acquireBodyBudget, acquireBodyTransfer, type BodyBudgetLease } from './bodyBudget';
import { currentTransportFrontOwner } from './transportFrontContext';

const intEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};

/** Root-disk staging, never the process heap or a tmpfs default. */
let fileUploadSpoolDir = process.env.PT_FILE_UPLOAD_SPOOL_DIR || '/var/lib/platinum/file-upload-spool';
export const FILE_UPLOAD_SPOOL_DIR = fileUploadSpoolDir;
export const FILE_UPLOAD_SPOOL_BYTES = intEnv('PT_FILE_UPLOAD_SPOOL_BYTES', MAX_REQUEST_BODY_BYTES * 2);
export const FILE_UPLOAD_SPOOL_MAX_ACTIVE = intEnv('PT_FILE_UPLOAD_SPOOL_MAX_ACTIVE', 4);
export const FILE_UPLOAD_SPOOL_MAX_WAITERS = intEnv('PT_FILE_UPLOAD_SPOOL_MAX_WAITERS', 64);
export const FILE_UPLOAD_SPOOL_WAIT_MS = intEnv('PT_FILE_UPLOAD_SPOOL_WAIT_MS', 15_000);
export const FILE_UPLOAD_SPOOL_RECEIVE_MS = intEnv('PT_FILE_UPLOAD_SPOOL_RECEIVE_MS', 120_000);
export const FILE_UPLOAD_SPOOL_CHUNK_BYTES = 64 * 1024;
// Before Bun hands a request body to this spool it can retain bytes in its
// HTTP/socket queues. The transfer lease below covers that native retention
// from admission through cleanup, including while the disk-slot queue waits.

export class FileUploadSpoolExhausted extends Error {
  readonly code = 'overloaded';
  readonly retryAfterS = 1;
  constructor() { super('file upload spool is busy, retry shortly'); }
}
export class FileUploadTooLarge extends Error {
  constructor() { super(`file too large: maximum is ${MAX_REQUEST_BODY_BYTES} bytes`); }
}
export class FileUploadLengthMismatch extends Error {
  constructor() { super('upload body length does not match Content-Length'); }
}

type Waiter = { bytes: number; resolve: (release: () => void) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; signal?: AbortSignal; onAbort?: () => void };
let usedBytes = 0;
let externalBytes = 0;
let active = 0;
let accounting: Promise<void> | undefined;
let receiveTimeoutMs = FILE_UPLOAD_SPOOL_RECEIVE_MS;
const spoolOwner = `${process.pid}-${randomUUID()}`;
const ownerPrefix = '.owner-';
const waiters: Waiter[] = [];

/**
 * Each process writes under a private owner directory. On admission we refresh
 * other owners: live PIDs are retained, proven-dead owners are reclaimed, and
 * legacy root files remain counted fail-closed. This avoids deleting a
 * blue/green peer while letting its released files stop consuming our quota.
 */
const ownerDir = () => join(fileUploadSpoolDir, `${ownerPrefix}${spoolOwner}`);
const ownerIsLive = (name: string) => {
  const match = new RegExp(`^${ownerPrefix}(\\d+)-`).exec(name);
  if (!match) return true;
  try { process.kill(Number(match[1]), 0); return true; }
  catch (error: any) { return error?.code !== 'ESRCH'; }
};
const isNotFound = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
async function directoryUploadBytes(dir: string): Promise<number> {
  let bytes = 0;
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.upload')) continue;
    try { const info = await stat(join(dir, name)); if (info.isFile()) bytes += info.size; }
    catch (error) { if (!isNotFound(error)) throw error; }
  }
  return bytes;
}
async function accountExistingSpoolFiles(): Promise<void> {
  if (accounting) return accounting;
  accounting = (async () => {
    await mkdir(fileUploadSpoolDir, { recursive: true, mode: 0o700 });
    let retained = 0;
    for (const name of await readdir(fileUploadSpoolDir)) {
      const path = join(fileUploadSpoolDir, name);
      try {
        const info = await stat(path);
        if (info.isFile() && name.endsWith('.upload')) { retained += info.size; continue; }
        if (!info.isDirectory() || !name.startsWith(ownerPrefix) || name === `${ownerPrefix}${spoolOwner}`) continue;
        if (!ownerIsLive(name)) { await rm(path, { recursive: true, force: true }); continue; }
        retained += await directoryUploadBytes(path);
      } catch (error) {
        // A peer may remove a file between readdir/stat. Permission and I/O
        // errors are not races: failing open would hide disk usage after a
        // crashed owner and let later admissions exceed the configured ceiling.
        if (!isNotFound(error)) throw error;
      }
    }
    externalBytes = retained;
  })();
  try { await accounting; } finally { accounting = undefined; }
}

function canGrant(bytes: number) {
  return active < FILE_UPLOAD_SPOOL_MAX_ACTIVE && usedBytes + externalBytes + bytes <= FILE_UPLOAD_SPOOL_BYTES;
}
function grant(bytes: number) {
  usedBytes += bytes;
  active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    usedBytes -= bytes;
    active--;
    drain();
  };
}
function drain() {
  while (waiters.length && canGrant(waiters[0].bytes)) {
    const waiter = waiters.shift()!;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort!);
    waiter.resolve(grant(waiter.bytes));
  }
}

/** Reserve both a spool slot and its maximum on-disk footprint before reading. */
export async function acquireFileUploadSpool(bytes: number, waitMs = FILE_UPLOAD_SPOOL_WAIT_MS, signal?: AbortSignal): Promise<() => void> {
  await accountExistingSpoolFiles();
  if (signal?.aborted) return Promise.reject(abortError());
  const reserve = Number.isSafeInteger(bytes) && bytes >= 0 ? Math.min(bytes, MAX_REQUEST_BODY_BYTES) : MAX_REQUEST_BODY_BYTES;
  if (reserve > FILE_UPLOAD_SPOOL_BYTES) return Promise.reject(new FileUploadSpoolExhausted());
  if (!waiters.length && canGrant(reserve)) return Promise.resolve(grant(reserve));
  if (waiters.length >= FILE_UPLOAD_SPOOL_MAX_WAITERS) return Promise.reject(new FileUploadSpoolExhausted());
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { bytes: reserve, resolve, reject, timer: undefined as any, signal };
    waiter.timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index < 0) return;
      waiters.splice(index, 1);
      waiter.signal?.removeEventListener('abort', waiter.onAbort!);
      reject(new FileUploadSpoolExhausted());
      drain();
    }, waitMs);
    const onAbort = () => {
      const index = waiters.indexOf(waiter);
      if (index < 0) return;
      waiters.splice(index, 1); clearTimeout(waiter.timer); reject(abortError()); drain();
    };
    waiter.onAbort = onAbort;
    signal?.addEventListener('abort', waiter.onAbort, { once: true });
    waiters.push(waiter);
  });
}

export type FileUploadSpool = {
  readonly path: string;
  readonly size: number;
  openReadable(): Promise<ReadableStream<Uint8Array>>;
  dispose(): Promise<void>;
};

const abortError = () => Object.assign(new Error('upload aborted'), { name: 'AbortError' });

/**
 * Fully receive and validate a file upload before the guest sees write_file.
 * A disconnect therefore leaves an existing guest destination untouched.
 */
export async function spoolFileUpload(
  body: ReadableStream<Uint8Array> | null,
  declaredLength: number | null,
  signal?: AbortSignal,
): Promise<FileUploadSpool> {
  const declared = declaredLength !== null && Number.isSafeInteger(declaredLength) && declaredLength >= 0 ? declaredLength : null;
  if (declared !== null && declared > MAX_REQUEST_BODY_BYTES) throw new FileUploadTooLarge();
  let releaseNativeEnvelope: () => void;
  try {
    // Do not park a live HTTP body behind an application-memory waiter: Bun can
    // prebuffer it before this route reads. A transfer lease is admitted without
    // waiting and, under the raw front, remains owned through both socket legs
    // until their kernel queues have drained or the front resets them.
    releaseNativeEnvelope = await acquireBodyTransfer(0, signal);
  } catch (error: any) {
    if (error?.name === 'AbortError') throw error;
    throw new FileUploadSpoolExhausted();
  }
  let releaseInputMemory: BodyBudgetLease | undefined;
  const frontOwner = currentTransportFrontOwner();
  const releaseInputEnvelope = () => {
    if (!releaseInputMemory) return;
    const release = releaseInputMemory;
    releaseInputMemory = undefined;
    if (frontOwner) frontOwner.settleBodyTransfer(release);
    else release();
  };
  try {
    // Bun may deliver a valid network upload as one large Request.body chunk.
    // Reserve its declared (or worst-case) size before reading, in addition to
    // the fixed native transport envelope, then still write only 64 KiB slices.
    releaseInputMemory = await acquireBodyBudget(declared ?? MAX_REQUEST_BODY_BYTES, 0, signal);
  } catch (error: any) {
    releaseNativeEnvelope();
    if (error?.name === 'AbortError') throw error;
    throw new FileUploadSpoolExhausted();
  }
  let releaseReservation: (() => void) | undefined;
  try {
    releaseReservation = await acquireFileUploadSpool(declared ?? MAX_REQUEST_BODY_BYTES, FILE_UPLOAD_SPOOL_WAIT_MS, signal);
  } catch (error) {
    releaseInputEnvelope();
    releaseNativeEnvelope();
    throw error;
  }
  let file: FileHandle | undefined;
  let path = '';
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    try { await file?.close(); } catch {}
    file = undefined;
    if (path) {
      try { await rm(path, { force: true }); }
      catch { return; } // retain quota for an orphan rather than over-admit disk.
    }
    disposed = true;
    releaseReservation?.();
    releaseInputEnvelope();
    releaseNativeEnvelope();
  };
  try {
    if (signal?.aborted) throw abortError();
    await mkdir(ownerDir(), { recursive: true, mode: 0o700 });
    path = join(ownerDir(), `${randomUUID()}.upload`);
    file = await open(path, 'wx', 0o600);
    const reader = body?.getReader();
    let size = 0;
    // `reader.cancel()` commonly resolves a pending read as `{ done: true }`.
    // Keep the cancellation cause separately so that a truncated unknown-length
    // request can never be mistaken for a successfully completed upload.
    let receiveFailure: Error | undefined;
    const cancelReader = (error: Error) => {
      receiveFailure ??= error;
      reader?.cancel(receiveFailure).catch(() => {});
    };
    const onAbort = () => cancelReader(abortError());
    const onTimeout = () => cancelReader(new Error('file upload receive timed out'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(onTimeout, receiveTimeoutMs);
    try {
      while (reader) {
        if (signal?.aborted) throw abortError();
        const next = await reader.read();
        if (receiveFailure) throw receiveFailure;
        if (next.done) break;
        const value = next.value;
        if (!value?.byteLength) continue;
        if (size + value.byteLength > MAX_REQUEST_BODY_BYTES || (declared !== null && size + value.byteLength > declared)) throw new FileUploadTooLarge();
        for (let offset = 0; offset < value.byteLength;) {
          const end = Math.min(value.byteLength, offset + FILE_UPLOAD_SPOOL_CHUNK_BYTES);
          const { bytesWritten } = await file.write(value.subarray(offset, end));
          if (bytesWritten !== end - offset) throw new Error('short file upload spool write');
          offset = end;
        }
        size += value.byteLength;
      }
    } catch (error) {
      await reader?.cancel(error).catch(() => {});
      throw error;
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', onAbort);
      reader?.releaseLock();
    }
    if (declared !== null && size !== declared) throw new FileUploadLengthMismatch();
    await file.close();
    file = undefined;
    // Keep the native-input envelope through guest replay and route cleanup.
    // A source EOF only proves Bun handed us bytes, not that the front's two
    // socket legs have relinquished their receive queues.
    return {
      path,
      size,
      async openReadable() {
        const input = await open(path, 'r');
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

export function fileUploadSpoolStats() { return { usedBytes, externalBytes, totalReservedBytes: usedBytes + externalBytes, active, waiters: waiters.length }; }
export function _resetFileUploadSpoolForTests() {
  for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.signal?.removeEventListener('abort', waiter.onAbort!); waiter.reject(new FileUploadSpoolExhausted()); }
  usedBytes = 0; externalBytes = 0; active = 0; accounting = undefined;
}
export function _setFileUploadSpoolDirForTests(path: string) { fileUploadSpoolDir = path; externalBytes = 0; accounting = undefined; }
export function _setFileUploadSpoolReceiveTimeoutForTests(ms: number) { receiveTimeoutMs = ms; }
