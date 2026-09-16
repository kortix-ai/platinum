// ── BOUNDED REQUEST AND RESPONSE RETENTION ──────────────────────────────────
//
// The control plane uses one admission budget for application buffers and
// direct HTTP response transports. A body lease counts bytes retained by code;
// each active file/proxy response also reserves a fixed transport envelope for
// the direct bridge, parser, socket, and Bun native tail. Admission happens
// before opening an upstream transfer. A reservation remains held until the
// direct stream settles after native transmission or cancellation, never merely
// because a handler returned or a chunk was queued.
//
// Unknown-length inputs use bounded stream/spool paths. Their leases may only
// settle to bytes already retained; a settlement that would exceed the shared
// ceiling fails instead of silently oversubscribing process memory. Both body
// and transport queues are bounded, timed, and abortable.

import { MAX_REQUEST_BODY_BYTES } from './limits';
import { createDirectResponseBridge, DIRECT_RESPONSE_HIGH_WATER_BYTES } from './directResponse';
import { currentTransportFrontOwner } from './transportFrontContext';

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
// The raw-front Linux 256 MiB stalled-reader probe produced 11.6 MiB before
// backpressure; the public and loopback socket queues add another retention
// boundary. Reserve 32 MiB until the integrated fault matrix can justify less.
export const BODY_BUDGET_TRANSFER_ENVELOPE_BYTES = parseBytes(process.env.PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, 32 * 1024 * 1024);

// Unknown-length bodies reserve this small precharge until their bounded
// streaming/spooling path can account for retained bytes exactly.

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
const stats = {
  admitted: 0, waited: 0, refused: 0, settled: 0,
  peakInUse: 0, peakTotalReserved: 0, peakWaiters: 0,
};
const effectiveBudget = () => BODY_BUDGET_BYTES;
const totalReserved = () => inUse + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES;
const recordPeaks = () => {
  if (inUse > stats.peakInUse) stats.peakInUse = inUse;
  const reserved = totalReserved();
  if (reserved > stats.peakTotalReserved) stats.peakTotalReserved = reserved;
};

function finiteBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError(`invalid body size ${bytes}`);
  return Math.floor(bytes);
}

function grant(bytes: number): BodyBudgetLease {
  let held = bytes;
  inUse += held;
  recordPeaks();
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
    recordPeaks();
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

/** The reservation for a declared body; actual admission rejects values above the shared ceiling. */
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
  try { want = finiteBytes(bytes); }
  catch (error) { return Promise.reject(error); }
  if (want > BODY_BUDGET_BYTES) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0));
  }
  if (!waiters.length && inUse + want + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES <= effectiveBudget()) {
    return Promise.resolve(grant(want));
  }
  // Native HTTP may already retain incoming bytes while a route awaits this
  // admission. Callers that cannot safely park a body use waitMs=0 and get a
  // prompt refusal instead of an invisible second queue.
  if (waitMs <= 0) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0));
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
    if (signal?.aborted) w.onAbort();
    if (waiters.length > stats.peakWaiters) stats.peakWaiters = waiters.length;
  });
}

export function bodyBudgetStats() {
  const transferEnvelopeBytes = activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES;
  return {
    budgetBytes: BODY_BUDGET_BYTES,
    inUseBytes: inUse,
    transferEnvelopeBytes,
    totalReservedBytes: inUse + transferEnvelopeBytes,
    waiters: waiters.length,
    activeTransfers,
    transferWaiters: transferWaiters.length,
    ...stats,
  };
}

function grantTransfer(): () => void {
  activeTransfers++;
  recordPeaks();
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
  // Capture the owner at admission. A direct stream settles in a later task,
  // after the request's AsyncLocalStorage callback has returned.
  const owner = currentTransportFrontOwner();
  const markGrant = (promise: Promise<() => void>) => promise.then((rawRelease) => {
    if (owner?.markBodyTransfer() === false) {
      rawRelease();
      throw new BodyBudgetExhausted(0, 0);
    }
    // Every terminal route uses the returned callback, including failures before
    // a Response exists. Under the raw front it defers the actual byte-budget
    // release until its owned kernel queues have drained or been reset.
    return () => owner ? owner.settleBodyTransfer(rawRelease) : rawRelease();
  });
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('transport admission aborted'), { name: 'AbortError' }));
  if (!transferWaiters.length && canGrantTransfer()) return markGrant(Promise.resolve(grantTransfer()));
  // Request bodies may already be accumulating in Bun's native socket queues
  // while a route waits. Callers that pass zero require immediate refusal.
  if (waitMs <= 0) return Promise.reject(new BodyBudgetExhausted(0, 0));
  if (transferWaiters.length >= BODY_BUDGET_MAX_WAITERS) return Promise.reject(new BodyBudgetExhausted(0, 0));
  return markGrant(new Promise<() => void>((resolve, reject) => {
    const w: TransferWaiter = { resolve, reject, since: Date.now(), timer: undefined as any, signal };
    w.timer = setTimeout(() => {
      const i = transferWaiters.indexOf(w);
      if (i < 0) return;
      transferWaiters.splice(i, 1);
      w.signal?.removeEventListener('abort', w.onAbort!);
      reject(new BodyBudgetExhausted(0, Date.now() - w.since));
      drainTransfers();
    }, waitMs);
    w.onAbort = () => {
      const i = transferWaiters.indexOf(w);
      if (i < 0) return;
      transferWaiters.splice(i, 1); clearTimeout(w.timer);
      reject(Object.assign(new Error('transport admission aborted'), { name: 'AbortError' }));
      drainTransfers();
    };
    signal?.addEventListener('abort', w.onAbort, { once: true });
    transferWaiters.push(w);
    if (signal?.aborted) w.onAbort();
  }));
}

/** Test hook: return to an empty budget. */
export function _resetBodyBudgetForTests() {
  for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.signal?.removeEventListener('abort', w.onAbort!); w.reject(new BodyBudgetExhausted(w.bytes, 0)); }
  inUse = 0;
  for (const w of transferWaiters.splice(0)) { clearTimeout(w.timer); w.signal?.removeEventListener('abort', w.onAbort!); w.reject(new BodyBudgetExhausted(0, 0)); }
  activeTransfers = 0;
  stats.admitted = 0; stats.waited = 0; stats.refused = 0; stats.settled = 0; stats.peakInUse = 0; stats.peakTotalReserved = 0; stats.peakWaiters = 0;
}
