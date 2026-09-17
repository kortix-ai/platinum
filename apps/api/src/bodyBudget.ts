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

type Waiter = { bytes: number; resolve: (lease: BodyBudgetLease) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number };

let inUse = 0;
const waiters: Waiter[] = [];
const stats = { admitted: 0, waited: 0, refused: 0, settled: 0, peakInUse: 0, peakWaiters: 0 };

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
    drain();
  }) as BodyBudgetLease;
  // The reservation was a GUESS (a declared content-length, or the pre-charge
  // below when nothing was declared). `settle` replaces it with what the body
  // actually weighs once it is in memory. It never waits and never refuses:
  // the bytes are already allocated, so the only useful thing left to do is
  // account for them truthfully and hand back what was over-reserved.
  release.settle = (actualBytes: number) => {
    if (released) return;
    const next = Math.min(Math.max(0, Math.floor(actualBytes)), BODY_BUDGET_BYTES);
    if (next === held) return;
    const shrank = next < held;
    inUse += next - held;
    held = next;
    if (inUse > stats.peakInUse) stats.peakInUse = inUse;
    stats.settled++;
    // Only a shrink frees capacity, and only then is there anything to wake.
    if (shrank) drain();
  };
  Object.defineProperty(release, 'heldBytes', { get: () => held });
  return release;
}

// HEAD-OF-LINE. The queue was strict FIFO: a waiter that could not fit —
// typically one whole-file GET streamed at its full size, up to the entire
// budget — sat at the head while every smaller request behind it, which
// would have fit beside the bytes in use, waited out its 15 s and answered
// 503. 2026-09-17 01:00–01:30Z: 94 /files 503s in 45 min with the budget
// reporting inUse≈0 GB and 70+ waiters. A waiter that does not fit now lets
// the ones behind it through, until it has waited BODY_BUDGET_HEAD_PATIENCE_MS:
// from then on it has earned the next free bytes and nobody passes it, so a
// big read is delayed by small ones for a bounded time rather than starved.
export const BODY_BUDGET_HEAD_PATIENCE_MS = 5_000;

// A GET /files read admits the whole file (up to 256 MiB) into the budget and
// holds it while the payload streams from the host. One tenant reading dozens
// of files at once fills the 1.28 GiB budget, and every read behind it waited
// the FULL BODY_BUDGET_WAIT_MS (15 s) before answering 503 — a 15-second hang,
// and worse, after BODY_BUDGET_HEAD_PATIENCE_MS a stuck read earns head-of-line
// priority and blocks OTHER tenants' reads too. So a file read waits only this
// long, strictly BELOW the head-patience line, so a read that cannot fit fails
// fast (503, retryable) and can never become a head-of-line blocker. This does
// NOT change the budget SIZE (the CP-OOM guardrail) — only how long a read
// waits before giving up. The dev branch's org-fairness transfer subsystem is
// the durable fix; this is the prod-side stopgap until that lands here.
export const BODY_BUDGET_FILE_READ_WAIT_MS = 4_000;
let headPatienceMs = BODY_BUDGET_HEAD_PATIENCE_MS;
export function _setHeadPatienceForTests(ms: number): void { headPatienceMs = ms; }

/** True when the oldest waiter has waited its patience out: newcomers queue behind it. */
function headHasPriority(now = Date.now()): boolean {
  return waiters.length > 0 && now - waiters[0].since >= headPatienceMs;
}

function drain() {
  const now = Date.now();
  for (let i = 0; i < waiters.length;) {
    const w = waiters[i];
    if (inUse + w.bytes <= BODY_BUDGET_BYTES) {
      waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(grant(w.bytes));
      continue;
    }
    if (now - w.since >= headPatienceMs) return; // it has earned the next free bytes
    i++;
  }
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
// THE STALL (prod 2026-09-16 08:10-09:20Z, 170 file writes 503'd per hour, one
// tenant). Admission is FIFO: a new arrival is granted at once only when the
// queue is EMPTY, and the queue is drained only on release/settle. Combine
// that with a timeout path that spliced the waiter out WITHOUT draining, and a
// queue can form that nothing ever empties: one waiter too large to fit beside
// a small live lease times out, the waiters behind it (which would fit) stay
// queued, no lease is ever granted so no release ever calls drain(), and every
// new arrival joins the tail because the queue is non-empty. Steady state:
// inUse=0.01 GB, waiters=49, admitted frozen at 652, refused climbing by ~70 a
// minute — each PUT /files waited the full 15 s and got 503 with the budget
// sitting idle. Two things break the loop: the timeout path drains, and every
// arrival re-runs admission before deciding whether it must queue.
export function acquireBodyBudget(bytes: number, waitMs = BODY_BUDGET_WAIT_MS): Promise<BodyBudgetLease> {
  const want = Math.min(Math.max(0, Math.floor(bytes)), BODY_BUDGET_BYTES);
  drain();
  if (!headHasPriority() && inUse + want <= BODY_BUDGET_BYTES) {
    return Promise.resolve(grant(want));
  }
  stats.waited++;
  return new Promise<BodyBudgetLease>((resolve, reject) => {
    const w: Waiter = {
      bytes: want, resolve, reject, since: Date.now(),
      timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        stats.refused++;
        reject(new BodyBudgetExhausted(want, Date.now() - w.since));
        // The waiter that just left may have been the head of the line — the one
        // whose size kept everyone behind it queued. Re-run admission so the
        // rest are served now, not at the next release (which may never come).
        drain();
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
  headPatienceMs = BODY_BUDGET_HEAD_PATIENCE_MS;
  stats.admitted = 0; stats.waited = 0; stats.refused = 0; stats.settled = 0; stats.peakInUse = 0; stats.peakWaiters = 0;
}
