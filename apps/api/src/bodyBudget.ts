// ── A BUDGET FOR BYTES HELD IN MEMORY ON BEHALF OF A REQUEST ─────────────────
//
// Three paths buffer a whole body in process memory: PUT /files (the upload,
// up to MAX_REQUEST_BODY_BYTES), GET /files (the file, up to 256 MiB), and the
// sandbox proxy (the request body before it dials the guest). Nothing bounded
// how many of those were in flight at once, and the control plane's memory was
// whatever the tenants' concurrency happened to be.
//
// Prod 2026-09-15 20:00-20:20 UTC, one tenant: 10,763 GET /files, 1,390 PUT
// /files and 3,659 exec in ten minutes, PUTs taking 1.5-4 s each. rss climbed
// 0.4 -> 3.0 GB in 20 minutes with `external` at 1.5-2.7 GB, and the forced
// collection freed almost nothing (2.72 -> 2.19 GB, 1.54 -> 1.53 GB): the
// bytes were LIVE, bodies of requests still in flight. At 3.0 GB the control
// plane replaced itself, cleanly, for the fourth time that day.
//
// So the buffering paths now take their bytes from one budget. A request whose
// body does not fit waits, in arrival order, for up to BODY_BUDGET_WAIT_MS;
// past that it is refused with a Retry-After, which is a bounded, reported
// failure instead of an unbounded, silent climb. The budget sits well under
// the 3.0 GB handover line so the line is reached only by something else.
//
// A body larger than the whole budget is admitted alone (clamped): the caller
// has already bounded it by its own cap, and refusing it forever would turn a
// configuration mismatch into an outage.

import { MAX_REQUEST_BODY_BYTES } from './limits';
import { createDirectResponseBridge, DIRECT_RESPONSE_HIGH_WATER_BYTES } from './directResponse';

function parseBytes(raw: string | undefined, dflt: number): number {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

export const BODY_BUDGET_BYTES = parseBytes(process.env.PT_BODY_BUDGET_BYTES, 1280 * 1024 * 1024);
export const BODY_BUDGET_WAIT_MS = parseBytes(process.env.PT_BODY_BUDGET_WAIT_MS, 15_000);
/** A queue is itself retained request state; never let an overload turn it unbounded. */
export const BODY_BUDGET_MAX_WAITERS = parseBytes(process.env.PT_BODY_BUDGET_MAX_WAITERS, 512);
export const BODY_BUDGET_STREAM_CHUNK_BYTES = parseBytes(process.env.PT_BODY_BUDGET_STREAM_CHUNK_BYTES, 64 * 1024);
/** Even zero-byte responses consume an HTTP socket and native transport state. */
export const BODY_BUDGET_MAX_ACTIVE_TRANSFERS = parseBytes(process.env.PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS, 32);
/** Per direct response: native sink, bridge queue, and one producer chunk. */
// Linux stalled-reader probe on Bun 1.4.2 observed up to roughly 6MiB before
// native/socket flow control stopped the producer; reserve 8MiB for that tail,
// the direct bridge, parser state, and one producer chunk.
export const BODY_BUDGET_TRANSFER_ENVELOPE_BYTES = parseBytes(process.env.PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, 8 * 1024 * 1024);

// What a body with NO declared Content-Length reserves while it is being read.
//
// It used to reserve the transport cap (MAX_REQUEST_BODY_BYTES, 128 MiB),
// because `Number(req.headers.get('content-length'))` is 0 when the header is
// absent and 0 fails the `> 0` test in `budgetBytesFor`, so every undeclared
// body fell through to the fallback. At a 1.25 GiB budget that is TEN
// concurrent undeclared bodies for the whole fleet — and admission is strict
// FIFO, so the eleventh did not merely wait for room, it parked every small
// request behind it for the full BODY_BUDGET_WAIT_MS. Prod 2026-09-15/16:
// every POST through the sandbox proxy failed for hours while GET and HEAD
// (which never take the budget) served normally.
//
// So an undeclared body now PRE-charges this much and the caller `settle`s the
// lease to the real length the moment the body is in memory. The transport cap
// still bounds the worst case, and the accounting is exact from the instant
// the bytes actually exist — which is what the handover line cares about.
export const BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES = parseBytes(
  process.env.PT_BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES,
  1024 * 1024,
);

export class BodyBudgetExhausted extends Error {
  readonly code = 'overloaded';
  readonly retryAfterS = 1;
  constructor(public readonly bytes: number, public readonly waitedMs: number) {
    super(`body budget exhausted: ${bytes} bytes still not admitted after ${waitedMs} ms (${BODY_BUDGET_BYTES} bytes total)`);
  }
}

/**
 * A held slice of the budget. Calling it releases the whole slice (idempotent)
 * — it IS the release function every caller already had. `settle` corrects the
 * reservation to what the body actually weighs once it is in memory.
 */
export interface BodyBudgetLease {
  (): void;
  settle: (actualBytes: number) => void;
  readonly heldBytes: number;
}

type Waiter = { bytes: number; resolve: (lease: BodyBudgetLease) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number; signal?: AbortSignal; onAbort?: () => void };

let inUse = 0;
const waiters: Waiter[] = [];
type TransferWaiter = { resolve: (release: () => void) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number; signal?: AbortSignal; onAbort?: () => void };
let activeTransfers = 0;
const transferWaiters: TransferWaiter[] = [];
const stats = { admitted: 0, waited: 0, refused: 0, settled: 0, peakInUse: 0, peakWaiters: 0 };
const effectiveBudget = () => BODY_BUDGET_BYTES;

function finiteBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError(`invalid body size ${bytes}`);
  return Math.floor(bytes);
}

function grant(bytes: number): BodyBudgetLease {
  let held = bytes;
  inUse += held;
  if (inUse > stats.peakInUse) stats.peakInUse = inUse;
  stats.admitted++;
  let released = false;
  const release = (() => {
    if (released) return;
    released = true;
    inUse -= held;
    held = 0;
    drain(); drainTransfers();
  }) as BodyBudgetLease;
  // The reservation was a guess (a declared content-length, or the pre-charge
  // below when nothing was declared). `settle` corrects it once bytes exist.
  // It may refuse a growth that would exceed the global cap: callers must not
  // allocate beyond their reservation and then call settle as an afterthought.
  release.settle = (actualBytes: number) => {
    if (released) return;
    if (!Number.isFinite(actualBytes) || actualBytes < 0) throw new Error(`invalid settled body size ${actualBytes}`);
    if (actualBytes > BODY_BUDGET_BYTES) throw new BodyBudgetExhausted(actualBytes, 0);
    const next = Math.floor(actualBytes);
    if (next === held) return;
    // A pre-charge is not permission to allocate past the global ceiling.
    // Callers with an unknown-length source must either stream bounded chunks
    // or reserve their transport cap before bytes arrive.  Silently growing a
    // lease here made aggregate `inUse` exceed the budget by gigabytes.
    if (next > held && inUse - held + next + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES > effectiveBudget()) {
      throw new BodyBudgetExhausted(next, 0);
    }
    const shrank = next < held;
    inUse += next - held;
    held = next;
    if (inUse > stats.peakInUse) stats.peakInUse = inUse;
    stats.settled++;
    // Only a shrink frees capacity, and only then is there anything to wake.
    if (shrank) { drain(); drainTransfers(); }
  };
  Object.defineProperty(release, 'heldBytes', { get: () => held });
  return release;
}

function drain() {
  while (waiters.length && inUse + waiters[0].bytes + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES <= effectiveBudget()) {
    const w = waiters.shift()!;
    clearTimeout(w.timer);
    w.signal?.removeEventListener('abort', w.onAbort!);
    w.resolve(grant(w.bytes));
  }
}

/**
 * Transfer an already-admitted body through the bounded direct HTTP bridge.
 * The lease is deliberately released by `onSettled`, after Bun's native sink
 * has finished or the client cancellation path has cleared it — handler return
 * and producer enqueue are both too early. Each bridge queue item owns a fresh
 * small allocation so it cannot retain a 256 MiB source backing store.
 */
export function directBudgetedResponseBody(source: Uint8Array | ReadableStream<Uint8Array>, release: (() => void) | undefined): ReadableStream<Uint8Array> {
  const reader = source instanceof Uint8Array
    ? new ReadableStream<Uint8Array>({ start(c) { c.enqueue(source); c.close(); } }).getReader()
    : source.getReader();
  const bridge = createDirectResponseBridge({
    highWaterBytes: DIRECT_RESPONSE_HIGH_WATER_BYTES,
    onCancel: (reason) => { reader.cancel(reason).catch(() => {}); },
    onSettled: () => release?.(),
  });
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        for (let offset = 0; offset < value.byteLength;) {
          const end = Math.min(value.byteLength, offset + BODY_BUDGET_STREAM_CHUNK_BYTES);
          // slice, rather than subarray: a queued chunk must not retain a
          // large producer allocation after the producer advances.
          const accepted = bridge.write(value.slice(offset, end));
          offset = end;
          if (!accepted) await bridge.waitForDrain();
        }
      }
      bridge.close();
    } catch (e) {
      try { await reader.cancel(e); } catch {}
      bridge.error(e);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  })();
  return bridge.stream;
}

/** The bytes a request wants to hold, clamped to what the budget could ever admit. */
export function budgetBytesFor(declared: number | null | undefined, fallback = MAX_REQUEST_BODY_BYTES): number {
  const b = typeof declared === 'number' && Number.isFinite(declared) && declared > 0 ? declared : fallback;
  return Math.min(Math.floor(b), BODY_BUDGET_BYTES);
}

/**
 * Admit `bytes` of in-memory body. Resolves to a lease (release is idempotent);
 * rejects with BodyBudgetExhausted after `waitMs` in the queue.
 */
export function acquireBodyBudget(bytes: number, waitMs = BODY_BUDGET_WAIT_MS, signal?: AbortSignal): Promise<BodyBudgetLease> {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('body admission aborted'), { name: 'AbortError' }));
  let want: number;
  try { want = Math.min(finiteBytes(bytes), BODY_BUDGET_BYTES); }
  catch (error) { return Promise.reject(error); }
  if (!waiters.length && inUse + want + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES <= effectiveBudget()) {
    return Promise.resolve(grant(want));
  }
  if (waiters.length >= BODY_BUDGET_MAX_WAITERS) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0));
  }
  stats.waited++;
  return new Promise<BodyBudgetLease>((resolve, reject) => {
    const w: Waiter = {
      bytes: want, resolve, reject, since: Date.now(),
      signal,
      timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i < 0) return;
        waiters.splice(i, 1);
        w.signal?.removeEventListener('abort', w.onAbort!);
        stats.refused++;
        reject(new BodyBudgetExhausted(want, Date.now() - w.since));
        // The expired head may have been blocking a smaller follower behind
        // it even though capacity was already free.
        drain();
      }, waitMs),
    };
    w.onAbort = () => {
      const i = waiters.indexOf(w);
      if (i < 0) return;
      waiters.splice(i, 1); clearTimeout(w.timer);
      reject(Object.assign(new Error('body admission aborted'), { name: 'AbortError' }));
      drain();
    };
    signal?.addEventListener('abort', w.onAbort, { once: true });
    waiters.push(w);
    if (waiters.length > stats.peakWaiters) stats.peakWaiters = waiters.length;
  });
}

export function bodyBudgetStats() {
  return { budgetBytes: BODY_BUDGET_BYTES, inUseBytes: inUse, waiters: waiters.length,
    activeTransfers, transferWaiters: transferWaiters.length,
    transferEnvelopeBytes: activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, ...stats };
}

function grantTransfer(): () => void {
  activeTransfers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTransfers--;
    drainTransfers(); drain();
  };
}
function canGrantTransfer() {
  return activeTransfers < BODY_BUDGET_MAX_ACTIVE_TRANSFERS &&
    inUse + (activeTransfers + 1) * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES <= effectiveBudget();
}
function drainTransfers() {
  while (transferWaiters.length && canGrantTransfer()) {
    const next = transferWaiters.shift()!;
    clearTimeout(next.timer);
    next.signal?.removeEventListener('abort', next.onAbort!);
    next.resolve(grantTransfer());
  }
}

/**
 * Reserve one bounded response-transport envelope before opening a file stream.
 * A slot represents BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, independently capped
 * at 32, so streamed files account for the direct queue/native tail they retain
 * without pretending the entire on-disk file lives in process memory.
 */
export function acquireBodyTransfer(waitMs = BODY_BUDGET_WAIT_MS, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('transport admission aborted'), { name: 'AbortError' }));
  if (!transferWaiters.length && canGrantTransfer()) return Promise.resolve(grantTransfer());
  if (transferWaiters.length >= BODY_BUDGET_MAX_WAITERS) return Promise.reject(new BodyBudgetExhausted(0, 0));
  return new Promise<() => void>((resolve, reject) => {
    const w: TransferWaiter = { resolve, reject, since: Date.now(), timer: undefined as any, signal };
    w.timer = setTimeout(() => {
      const i = transferWaiters.indexOf(w);
      if (i < 0) return;
      transferWaiters.splice(i, 1);
      w.signal?.removeEventListener('abort', w.onAbort!);
      reject(new BodyBudgetExhausted(0, Date.now() - w.since));
    }, waitMs);
    w.onAbort = () => {
      const i = transferWaiters.indexOf(w);
      if (i < 0) return;
      transferWaiters.splice(i, 1); clearTimeout(w.timer);
      reject(Object.assign(new Error('transport admission aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', w.onAbort, { once: true });
    transferWaiters.push(w);
  });
}

/** Test hook: return to an empty budget. */
export function _resetBodyBudgetForTests() {
  for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.signal?.removeEventListener('abort', w.onAbort!); w.reject(new BodyBudgetExhausted(w.bytes, 0)); }
  inUse = 0;
  for (const w of transferWaiters.splice(0)) { clearTimeout(w.timer); w.signal?.removeEventListener('abort', w.onAbort!); w.reject(new BodyBudgetExhausted(0, 0)); }
  activeTransfers = 0;
  stats.admitted = 0; stats.waited = 0; stats.refused = 0; stats.settled = 0; stats.peakInUse = 0; stats.peakWaiters = 0;
}
