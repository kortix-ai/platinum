// In-process events for "the row I am waiting on just changed".
//
// Two server-side waits poll Postgres in a tight loop: maybeWait() behind
// `?wait_for_state=` (sandboxes.state every 50 ms) and waitForCommand() behind
// /start, /resume, /snapshot, /fork and the inline exec (host_commands every
// 25–50 ms). Measured on the US test stack with statement logging: a single
// create→running issued 18 `select state from sandboxes` reads; a stop, 7. Each
// read is one database round trip — 14 ms from Amsterdam to Frankfurt, ~90 ms
// from a US control plane — so the loop is not just load, it is latency the
// caller waits through, and it scales with distance rather than with work.
//
// The thing being polled for is written BY THIS PROCESS: the host reports a
// command's completion and the sandbox's new state to
// POST /internal/hosts/:id/commands/complete, and that handler is the one that
// commits the row. So the handler can simply say so. Waiters block on an
// in-process event and re-read the row ONCE when it fires, instead of every
// tick. The read after the event is what makes this correct: the event carries
// no data, only "look again", so a spurious or early wake costs one query and a
// missed wake costs one backstop interval — the same contract commandWake.ts
// documents for host polls, and for the same reasons (blue-green overlap, a
// second control plane, a crash between commit and notify). The poll survives
// as the backstop, at a tenth of its old rate.
//
// Leaf module on purpose: no db import, so both callers and their tests stay
// free of one.

const waiters = new Map<string, Set<() => void>>();

/** Wake everything waiting on `key`. Never throws, never blocks the caller. */
function notify(key: string): void {
  const set = waiters.get(key);
  if (!set || set.size === 0) return;
  for (const fire of [...set]) { try { fire(); } catch { /* a dead waiter must not block the rest */ } }
}

/** Resolve true when `key` is notified, false when `timeoutMs` passes first. */
function waitFor(key: string, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const set = waiters.get(key) ?? new Set<() => void>();
    if (!waiters.has(key)) waiters.set(key, set);
    const finish = (woken: boolean) => {
      if (done) return;
      done = true;
      set.delete(fire);
      if (set.size === 0) waiters.delete(key);
      clearTimeout(timer);
      resolve(woken);
    };
    const fire = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    set.add(fire);
  });
}

// NOTIFY CLOCK. maybeWait's first act used to be a SELECT of the row's state
// — in the request that had just WRITTEN that state a few milliseconds
// earlier. The read existed for one race: a completion that landed between
// the caller's commit and the wait. This map answers that race in process:
// if this sandbox has been notified since the caller's write began, read now;
// if not, nothing this CP knows of has changed the row, so sleep first and
// read once on wake (or on the backstop, which still covers writers that do
// not notify — the reconciler, another CP). Bounded, insertion-ordered; an
// entry is re-inserted on update so eviction drops the least recently woken.
const lastNotifyAt = new Map<string, number>();
const NOTIFY_CLOCK_MAX = 50_000;
function stamp(sandboxId: string): void {
  if (lastNotifyAt.has(sandboxId)) lastNotifyAt.delete(sandboxId);
  lastNotifyAt.set(sandboxId, Date.now());
  if (lastNotifyAt.size > NOTIFY_CLOCK_MAX) {
    const oldest = lastNotifyAt.keys().next().value;
    if (oldest !== undefined) lastNotifyAt.delete(oldest);
  }
}
/** True when notifySandbox(sandboxId) ran at or after `sinceMs` (Date.now() units). */
export function sandboxNotifiedSince(sandboxId: string, sinceMs: number): boolean {
  const t = lastNotifyAt.get(sandboxId);
  return t !== undefined && t >= sinceMs;
}

/** A sandbox row changed (state, host, ip). Called after the write COMMITS. */
export function notifySandbox(sandboxId: string): void { stamp(sandboxId); notify(`sbx:${sandboxId}`); }
/** A host command reached a terminal status. Called after the write COMMITS. */
export function notifyCommand(commandId: string): void { notify(`cmd:${commandId}`); }

/** Block until the sandbox is notified or `timeoutMs` passes; then RE-READ the row. */
export function waitForSandboxEvent(sandboxId: string, timeoutMs: number): Promise<boolean> { return waitFor(`sbx:${sandboxId}`, timeoutMs); }
/** Block until the command is notified or `timeoutMs` passes; then RE-READ the row. */
export function waitForCommandEvent(commandId: string, timeoutMs: number): Promise<boolean> { return waitFor(`cmd:${commandId}`, timeoutMs); }

/** How long a waiter sleeps between backstop re-reads when no event arrives. */
export const SANDBOX_STATE_BACKSTOP_MS = 500;
export const COMMAND_BACKSTOP_MS = 250;

/** Waiters currently parked, for /metrics and tests. */
export function eventWaiterCount(): number {
  let n = 0;
  for (const s of waiters.values()) n += s.size;
  return n;
}

/** Test-only: release and forget every waiter. */
export function resetSandboxEventsForTests(): void {
  lastNotifyAt.clear();
  for (const set of waiters.values()) for (const fire of [...set]) { try { fire(); } catch {} }
  waiters.clear();
}
