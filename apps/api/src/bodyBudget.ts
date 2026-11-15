// ── BOUNDED REQUEST AND RESPONSE RETENTION ──────────────────────────────────
//
// The control plane uses one admission budget for two kinds of retention:
//
//   - A body LEASE counts bytes that code holds in memory on behalf of a
//     request (a buffered proxy body, a range read, a spool's input window).
//   - A TRANSFER slot counts one streamed file response or upload. It reserves
//     a fixed envelope for what a stream retains outside application buffers:
//     the response stream's one queued chunk, Bun's native sink, and the
//     socket tail. On Bun >= 1.4.2 a stalled client holds ~7.5 MiB of that,
//     most of it kernel socket memory, so the default envelope is 4 MiB.
//
// Admission happens before an upstream transfer is opened, and a slot stays
// held until the response stream settles (closed, errored or cancelled), never
// merely because a handler returned. See responseStream.ts.
//
// Fairness. Transfers are capped per organization as well as globally: an org
// at its cap is refused at once, never queued, because a queue is exactly what
// a noisy tenant fills. The per-org count includes that org's queued waiters.
//
// Unknown-length inputs use bounded stream/spool paths. Their leases may only
// settle to bytes that fit; a settlement that would exceed the shared ceiling
// ends the lease and fails instead of silently oversubscribing process memory.
// Both queues are bounded, timed, and abortable.

import { MAX_REQUEST_BODY_BYTES } from './limits';

/** A positive integer from the environment; anything else (unset, NaN, 0, negative, < 1) is the default. */
export function parsePositiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 1 ? v : dflt;
}

export type BodyBudgetLimits = {
  budgetBytes: number;
  waitMs: number;
  maxWaiters: number;
  maxActiveTransfers: number;
  maxTransfersPerOrg: number;
  reservedSmallOrgTransfers: number;
  transferEnvelopeBytes: number;
  undeclaredPrechargeBytes: number;
};

/** Every knob, resolved from an environment. Pure, so the parsing is testable. */
export function bodyBudgetLimitsFromEnv(env: Record<string, string | undefined>): BodyBudgetLimits {
  const budgetBytes = parsePositiveInt(env.PT_BODY_BUDGET_BYTES, 1280 * 1024 * 1024);
  const maxActiveTransfers = parsePositiveInt(env.PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS, 256);
  // Never above the global cap (it would be meaningless), and the default is a
  // quarter of it with a floor of 16 so a small cap still serves one org well.
  const maxTransfersPerOrg = Math.min(
    maxActiveTransfers,
    parsePositiveInt(env.PT_BODY_BUDGET_MAX_TRANSFERS_PER_ORG, Math.max(16, Math.floor(maxActiveTransfers / 4))),
  );
  // The last slots are for orgs holding fewer than this many (see
  // canGrantTransferTo): at most an eighth of the pool, and below the per-org cap.
  const reservedSmallOrgTransfers = Math.min(
    Math.floor(maxActiveTransfers / 8),
    Math.max(0, maxTransfersPerOrg - 1),
    parsePositiveInt(env.PT_BODY_BUDGET_RESERVED_SMALL_ORG_TRANSFERS, 32),
  );
  // An envelope larger than the whole budget would admit no transfer, ever:
  // every download would wait out the queue and 503. Clamp instead.
  const transferEnvelopeBytes = Math.min(
    budgetBytes,
    parsePositiveInt(env.PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, 4 * 1024 * 1024),
  );
  return {
    budgetBytes,
    waitMs: parsePositiveInt(env.PT_BODY_BUDGET_WAIT_MS, 15_000),
    maxWaiters: parsePositiveInt(env.PT_BODY_BUDGET_MAX_WAITERS, 512),
    maxActiveTransfers,
    maxTransfersPerOrg,
    reservedSmallOrgTransfers,
    transferEnvelopeBytes,
    undeclaredPrechargeBytes: Math.min(budgetBytes, parsePositiveInt(env.PT_BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, 1024 * 1024)),
  };
}

const LIMITS = bodyBudgetLimitsFromEnv(process.env);

export const BODY_BUDGET_BYTES = LIMITS.budgetBytes;
export const BODY_BUDGET_WAIT_MS = LIMITS.waitMs;
/** A queue is itself retained request state; never let an overload turn it unbounded. */
export const BODY_BUDGET_MAX_WAITERS = LIMITS.maxWaiters;
/** Concurrent streamed file transfers in this process. */
export const BODY_BUDGET_MAX_ACTIVE_TRANSFERS = LIMITS.maxActiveTransfers;
/** The pool's last slots, kept for orgs holding fewer than this many transfers. */
export const BODY_BUDGET_RESERVED_SMALL_ORG_TRANSFERS = LIMITS.reservedSmallOrgTransfers;
/** Concurrent (active + queued) streamed file transfers for one organization. */
export const BODY_BUDGET_MAX_TRANSFERS_PER_ORG = LIMITS.maxTransfersPerOrg;
/** Per streamed transfer: one queued chunk, Bun's native sink and the socket tail. */
export const BODY_BUDGET_TRANSFER_ENVELOPE_BYTES = LIMITS.transferEnvelopeBytes;
// Unknown-length bodies reserve this small precharge until their bounded
// streaming/spooling path can account for retained bytes exactly. It used to
// reserve the 128 MiB transport cap, and ten undeclared proxy bodies then held
// the whole budget (prod 2026-09-15/16).
export const BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES = LIMITS.undeclaredPrechargeBytes;

export type BodyBudgetRefusal =
  | 'too-large'      // more than the whole budget
  | 'no-wait'        // the caller asked for an immediate answer
  | 'queue-full'     // BODY_BUDGET_MAX_WAITERS already waiting
  | 'timeout'        // waited BODY_BUDGET_WAIT_MS
  | 'org-cap'        // this organization is at BODY_BUDGET_MAX_TRANSFERS_PER_ORG
  | 'settle-overflow'; // a lease tried to grow past the ceiling

export class BodyBudgetExhausted extends Error {
  readonly code = 'overloaded';
  readonly retryAfterS = 1;
  constructor(public readonly bytes: number, public readonly waitedMs: number, public readonly reason: BodyBudgetRefusal = 'timeout') {
    super(`body budget exhausted (${reason}): ${bytes} bytes still not admitted after ${waitedMs} ms (${BODY_BUDGET_BYTES} bytes total)`);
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

const abortError = (message: string) => Object.assign(new Error(message), { name: 'AbortError' });

type Waiter = { bytes: number; resolve: (lease: BodyBudgetLease) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number; signal?: AbortSignal; onAbort?: () => void };

let inUse = 0;
const waiters: Waiter[] = [];
/** Bumped by the test reset so a lease granted before it cannot corrupt the counters after it. */
let generation = 0;
/** setTimeout clamps anything above 2^31-1 ms to ~1 ms; a huge wait must not become no wait. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type TransferWaiter = { org: string; resolve: (release: () => void) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; since: number; signal?: AbortSignal; onAbort?: () => void };
let activeTransfers = 0;
const transferWaiters: TransferWaiter[] = [];
/** active + waiting per org. An entry exists only while its org holds or awaits a slot. */
const orgTransfers = new Map<string, { active: number; waiting: number }>();

const stats = {
  admitted: 0, waited: 0, refused: 0, settled: 0,
  peakInUse: 0, peakTotalReserved: 0, peakWaiters: 0,
  transfersAdmitted: 0, transfersWaited: 0, transfersRefused: 0, transfersRefusedOrgCap: 0,
  peakActiveTransfers: 0, peakTransferWaiters: 0,
};
const totalReserved = () => inUse + activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES;
const recordPeaks = () => {
  if (inUse > stats.peakInUse) stats.peakInUse = inUse;
  const reserved = totalReserved();
  if (reserved > stats.peakTotalReserved) stats.peakTotalReserved = reserved;
  if (activeTransfers > stats.peakActiveTransfers) stats.peakActiveTransfers = activeTransfers;
};

function finiteBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError(`invalid body size ${bytes}`);
  return Math.floor(bytes);
}

function grant(bytes: number): BodyBudgetLease {
  const gen = generation;
  let held = bytes;
  inUse += held;
  recordPeaks();
  stats.admitted++;
  let released = false;
  const release = (() => {
    if (released) return;
    released = true;
    if (gen !== generation) { held = 0; return; }
    inUse -= held;
    held = 0;
    drain(); drainTransfers();
  }) as BodyBudgetLease;
  // The reservation was a guess (a declared content-length, or the pre-charge
  // when nothing was declared). `settle` corrects it once bytes exist.
  // It refuses a growth that would exceed the global cap: callers must not
  // allocate beyond their reservation and then call settle as an afterthought.
  // A refused growth ENDS the lease before throwing, so a caller that lets the
  // error escape (and never reaches its own release) cannot strand the bytes.
  release.settle = (actualBytes: number) => {
    if (released || gen !== generation) return;
    if (!Number.isFinite(actualBytes) || actualBytes < 0) throw new RangeError(`invalid settled body size ${actualBytes}`);
    const next = Math.floor(actualBytes);
    if (next === held) return;
    if (next > held && (next > BODY_BUDGET_BYTES || totalReserved() - held + next > BODY_BUDGET_BYTES)) {
      stats.refused++;
      release();
      throw new BodyBudgetExhausted(next, 0, 'settle-overflow');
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
    if (totalReserved() + w.bytes <= BODY_BUDGET_BYTES) {
      waiters.splice(i, 1);
      clearTimeout(w.timer);
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
      w.resolve(grant(w.bytes));
      continue;
    }
    if (now - w.since >= headPatienceMs) return; // it has earned the next free bytes
    i++;
  }
}

/** The reservation for a declared body; actual admission rejects values above the shared ceiling. */
export function budgetBytesFor(declared: number | null | undefined, fallback = MAX_REQUEST_BODY_BYTES): number {
  const b = typeof declared === 'number' && Number.isFinite(declared) && declared > 0 ? declared : fallback;
  return Math.min(Math.floor(b), BODY_BUDGET_BYTES);
}

/**
 * Admit `bytes` of in-memory body. Resolves to a lease (release is idempotent);
 * rejects with BodyBudgetExhausted after `waitMs` in the queue, at once when
 * `waitMs <= 0` or the queue is full, and with an AbortError when `signal` fires.
 */
// THE STALL (prod 2026-09-16 08:10-09:20Z): a timed-out head waiter spliced out
// WITHOUT draining left followers that would fit queued forever, and every new
// arrival joined the tail because the queue was non-empty. Two things break
// the loop: the timeout path drains, and every arrival re-runs admission
// before deciding whether it must queue.
export function acquireBodyBudget(bytes: number, waitMs = BODY_BUDGET_WAIT_MS, signal?: AbortSignal): Promise<BodyBudgetLease> {
  if (signal?.aborted) return Promise.reject(abortError('body admission aborted'));
  let want: number;
  try { want = finiteBytes(bytes); }
  catch (error) { return Promise.reject(error); }
  if (want > BODY_BUDGET_BYTES) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0, 'too-large'));
  }
  drain();
  if (!headHasPriority() && totalReserved() + want <= BODY_BUDGET_BYTES) {
    return Promise.resolve(grant(want));
  }
  // Native HTTP may already retain incoming bytes while a route awaits this
  // admission. Callers that cannot safely park a body use waitMs=0 and get a
  // prompt refusal instead of an invisible second queue.
  if (!(waitMs > 0)) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0, 'no-wait'));
  }
  if (waiters.length >= BODY_BUDGET_MAX_WAITERS) {
    stats.refused++;
    return Promise.reject(new BodyBudgetExhausted(want, 0, 'queue-full'));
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
        if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
        stats.refused++;
        reject(new BodyBudgetExhausted(want, Date.now() - w.since, 'timeout'));
        // The expired head may have been blocking a smaller follower behind
        // it even though capacity was already free.
        drain(); drainTransfers();
      }, Math.min(waitMs, MAX_TIMER_MS)),
    };
    if (signal) {
      w.onAbort = () => {
        const i = waiters.indexOf(w);
        if (i < 0) return;
        waiters.splice(i, 1); clearTimeout(w.timer);
        reject(abortError('body admission aborted'));
        drain(); drainTransfers();
      };
      signal.addEventListener('abort', w.onAbort, { once: true });
    }
    waiters.push(w);
    if (waiters.length > stats.peakWaiters) stats.peakWaiters = waiters.length;
  });
}

// ── STREAMED TRANSFER SLOTS ─────────────────────────────────────────────────

const UNSCOPED_ORG = '';
const orgKey = (orgId: string | null | undefined) => (typeof orgId === 'string' ? orgId : UNSCOPED_ORG);

function orgEntry(org: string) {
  let e = orgTransfers.get(org);
  if (!e) { e = { active: 0, waiting: 0 }; orgTransfers.set(org, e); }
  return e;
}
function orgForget(org: string) {
  const e = orgTransfers.get(org);
  if (e && e.active <= 0 && e.waiting <= 0) orgTransfers.delete(org);
}

function grantTransfer(org: string): () => void {
  const gen = generation;
  activeTransfers++;
  orgEntry(org).active++;
  stats.transfersAdmitted++;
  recordPeaks();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (gen !== generation) return;
    activeTransfers--;
    const e = orgTransfers.get(org);
    if (e) { e.active--; orgForget(org); }
    drainTransfers(); drain();
  };
}
function canGrantTransfer() {
  return activeTransfers < BODY_BUDGET_MAX_ACTIVE_TRANSFERS &&
    totalReserved() + BODY_BUDGET_TRANSFER_ENVELOPE_BYTES <= BODY_BUDGET_BYTES;
}
// The pool's last BODY_BUDGET_RESERVED_SMALL_ORG_TRANSFERS slots go only to an
// org holding fewer than that many. The per-org cap (a quarter of the pool)
// stops one org taking it, but four orgs at their cap held all 256 and every
// other tenant's file transfer and worker-storage request was refused: four
// signups could do it (2026-11-15 abuse audit). One busy org alone still
// reaches its full cap; busy orgs together leave the reserve for everyone else.
function canGrantTransferTo(org: string) {
  if (!canGrantTransfer()) return false;
  if (activeTransfers < BODY_BUDGET_MAX_ACTIVE_TRANSFERS - BODY_BUDGET_RESERVED_SMALL_ORG_TRANSFERS) return true;
  return (orgTransfers.get(org)?.active ?? 0) < BODY_BUDGET_RESERVED_SMALL_ORG_TRANSFERS;
}
function removeTransferWaiter(w: TransferWaiter): boolean {
  const i = transferWaiters.indexOf(w);
  if (i < 0) return false;
  transferWaiters.splice(i, 1);
  clearTimeout(w.timer);
  if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
  const e = orgTransfers.get(w.org);
  if (e) { e.waiting--; orgForget(w.org); }
  return true;
}
function drainTransfers() {
  // In arrival order, skipping a waiter only the small-org reserve holds back,
  // so it cannot block a small org behind it.
  while (transferWaiters.length && canGrantTransfer()) {
    const next = transferWaiters.find((w) => canGrantTransferTo(w.org));
    if (!next) break;
    removeTransferWaiter(next);
    next.resolve(grantTransfer(next.org));
  }
}

/**
 * Reserve one streamed-transfer slot for `orgId` before opening a file stream.
 * Resolves to an idempotent release that the caller must call exactly when the
 * transfer settles (responseStream.ts `releaseOnSettle` does this for response
 * bodies), including every failure before a Response exists.
 *
 * Refuses with BodyBudgetExhausted:
 *   - at once, reason 'org-cap', when the org already holds or awaits
 *     BODY_BUDGET_MAX_TRANSFERS_PER_ORG slots (never queued);
 *   - at once, reason 'no-wait', when no slot is free and `waitMs <= 0`;
 *   - at once, reason 'queue-full', when BODY_BUDGET_MAX_WAITERS already wait;
 *   - after `waitMs`, reason 'timeout'.
 * Rejects with an AbortError when `signal` is or becomes aborted while queued.
 * A null/undefined org shares one bucket (it is capped like any org).
 */
export function acquireBodyTransfer(orgId: string | null | undefined, waitMs = BODY_BUDGET_WAIT_MS, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(abortError('transfer admission aborted'));
  const org = orgKey(orgId);
  const current = orgTransfers.get(org);
  if (current && current.active + current.waiting >= BODY_BUDGET_MAX_TRANSFERS_PER_ORG) {
    stats.transfersRefused++;
    stats.transfersRefusedOrgCap++;
    return Promise.reject(new BodyBudgetExhausted(0, 0, 'org-cap'));
  }
  drainTransfers();
  // At once when nothing eligible is queued ahead: a waiter held back only by
  // the small-org reserve does not make a small org queue behind it.
  if (canGrantTransferTo(org) && !transferWaiters.some((w) => canGrantTransferTo(w.org))) return Promise.resolve(grantTransfer(org));
  if (!(waitMs > 0)) {
    stats.transfersRefused++;
    return Promise.reject(new BodyBudgetExhausted(0, 0, 'no-wait'));
  }
  if (transferWaiters.length >= BODY_BUDGET_MAX_WAITERS) {
    stats.transfersRefused++;
    return Promise.reject(new BodyBudgetExhausted(0, 0, 'queue-full'));
  }
  stats.transfersWaited++;
  return new Promise<() => void>((resolve, reject) => {
    const w: TransferWaiter = { org, resolve, reject, since: Date.now(), timer: undefined as unknown as ReturnType<typeof setTimeout>, signal };
    w.timer = setTimeout(() => {
      if (!removeTransferWaiter(w)) return;
      stats.transfersRefused++;
      reject(new BodyBudgetExhausted(0, Date.now() - w.since, 'timeout'));
      drainTransfers();
    }, Math.min(waitMs, MAX_TIMER_MS));
    if (signal) {
      w.onAbort = () => {
        if (!removeTransferWaiter(w)) return;
        reject(abortError('transfer admission aborted'));
        drainTransfers();
      };
      signal.addEventListener('abort', w.onAbort, { once: true });
    }
    transferWaiters.push(w);
    orgEntry(org).waiting++;
    if (transferWaiters.length > stats.peakTransferWaiters) stats.peakTransferWaiters = transferWaiters.length;
  });
}

export type BodyTransferOrgStats = { orgId: string | null; active: number; waiting: number };

export function bodyBudgetStats() {
  const transferEnvelopeBytes = activeTransfers * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES;
  // The five busiest orgs, for logs and diagnosis. Never exported as metric
  // labels: org ids are tenant identifiers and an unbounded label set.
  const perOrg: BodyTransferOrgStats[] = [...orgTransfers.entries()]
    .map(([org, e]) => ({ orgId: org === UNSCOPED_ORG ? null : org, active: e.active, waiting: e.waiting }))
    .sort((a, b) => (b.active + b.waiting) - (a.active + a.waiting))
    .slice(0, 5);
  return {
    budgetBytes: BODY_BUDGET_BYTES,
    inUseBytes: inUse,
    transferEnvelopeBytes,
    totalReservedBytes: inUse + transferEnvelopeBytes,
    waiters: waiters.length,
    activeTransfers,
    transferWaiters: transferWaiters.length,
    maxActiveTransfers: BODY_BUDGET_MAX_ACTIVE_TRANSFERS,
    maxTransfersPerOrg: BODY_BUDGET_MAX_TRANSFERS_PER_ORG,
    transferOrgs: orgTransfers.size,
    perOrg,
    ...stats,
  };
}

/** Test hook: return to an empty budget. */
export function _resetBodyBudgetForTests() {
  for (const w of waiters.splice(0)) { clearTimeout(w.timer); if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort); w.reject(new BodyBudgetExhausted(w.bytes, 0)); }
  inUse = 0;
  headPatienceMs = BODY_BUDGET_HEAD_PATIENCE_MS;
  for (const w of transferWaiters.splice(0)) { clearTimeout(w.timer); if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort); w.reject(new BodyBudgetExhausted(0, 0)); }
  activeTransfers = 0;
  orgTransfers.clear();
  generation++;
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
