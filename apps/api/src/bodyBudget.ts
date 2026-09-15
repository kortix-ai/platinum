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

function parseBytes(raw: string | undefined, dflt: number): number {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

export const BODY_BUDGET_BYTES = parseBytes(process.env.PT_BODY_BUDGET_BYTES, 1280 * 1024 * 1024);
export const BODY_BUDGET_WAIT_MS = parseBytes(process.env.PT_BODY_BUDGET_WAIT_MS, 15_000);

export class BodyBudgetExhausted extends Error {
  readonly code = 'overloaded';
  readonly retryAfterS = 1;
  constructor(public readonly bytes: number, public readonly waitedMs: number) {
    super(`body budget exhausted: ${bytes} bytes still not admitted after ${waitedMs} ms (${BODY_BUDGET_BYTES} bytes total)`);
  }
}

type Waiter = { bytes: number; resolve: (release: () => void) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number };

let inUse = 0;
const waiters: Waiter[] = [];
const stats = { admitted: 0, waited: 0, refused: 0, peakInUse: 0, peakWaiters: 0 };

function grant(bytes: number): () => void {
  inUse += bytes;
  if (inUse > stats.peakInUse) stats.peakInUse = inUse;
  stats.admitted++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inUse -= bytes;
    drain();
  };
}

function drain() {
  while (waiters.length && inUse + waiters[0].bytes <= BODY_BUDGET_BYTES) {
    const w = waiters.shift()!;
    clearTimeout(w.timer);
    w.resolve(grant(w.bytes));
  }
}

/** The bytes a request wants to hold, clamped to what the budget could ever admit. */
export function budgetBytesFor(declared: number | null | undefined, fallback = MAX_REQUEST_BODY_BYTES): number {
  const b = typeof declared === 'number' && Number.isFinite(declared) && declared > 0 ? declared : fallback;
  return Math.min(Math.floor(b), BODY_BUDGET_BYTES);
}

/**
 * Admit `bytes` of in-memory body. Resolves to a release function (idempotent);
 * rejects with BodyBudgetExhausted after `waitMs` in the queue.
 */
export function acquireBodyBudget(bytes: number, waitMs = BODY_BUDGET_WAIT_MS): Promise<() => void> {
  const want = Math.min(Math.max(0, Math.floor(bytes)), BODY_BUDGET_BYTES);
  if (!waiters.length && inUse + want <= BODY_BUDGET_BYTES) {
    return Promise.resolve(grant(want));
  }
  stats.waited++;
  return new Promise<() => void>((resolve, reject) => {
    const w: Waiter = {
      bytes: want, resolve, reject, since: Date.now(),
      timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        stats.refused++;
        reject(new BodyBudgetExhausted(want, Date.now() - w.since));
      }, waitMs),
    };
    waiters.push(w);
    if (waiters.length > stats.peakWaiters) stats.peakWaiters = waiters.length;
  });
}

export function bodyBudgetStats() {
  return { budgetBytes: BODY_BUDGET_BYTES, inUseBytes: inUse, waiters: waiters.length, ...stats };
}

/** Test hook: return to an empty budget. */
export function _resetBodyBudgetForTests() {
  for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(new BodyBudgetExhausted(w.bytes, 0)); }
  inUse = 0;
  stats.admitted = 0; stats.waited = 0; stats.refused = 0; stats.peakInUse = 0; stats.peakWaiters = 0;
}
