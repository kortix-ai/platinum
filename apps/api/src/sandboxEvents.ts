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

type Payload = Record<string, unknown> | undefined;
const waiters = new Map<string, Set<(payload: Payload) => void>>();

/** Wake everything waiting on `key`. Never throws, never blocks the caller. */
function notify(key: string, payload?: Payload): void {
  const set = waiters.get(key);
  if (!set || set.size === 0) return;
  for (const fire of [...set]) { try { fire(payload); } catch { /* a dead waiter must not block the rest */ } }
}

// OTHER PROCESSES (dbWake.ts installSandboxEventsDbWake, flags.sandbox_events_db_wake).
// A host reports a command's completion and its sandbox's new state to the
// control-plane process it long-polls, and only that process's waiters woke.
// A create, start or stop served by ANOTHER process of the region (a second CP
// node, the other blue-green colour) slept to its backstop: 0-500 ms after the
// sandbox was already running, 250 ms on average. Prod us-east 2026-12-22, the
// same creates through the second node vs the node the hosts poll: request
// p50 ~800 vs ~550 ms, with the same time before the spawn commit. The hook
// hands each key to the other processes; what arrives from them wakes only this
// process's waiters (notifyFromPeer), so a key never travels on. No payload
// crosses: a waiter woken from another process re-reads its row.
let peerHook: ((key: string) => void) | null = null;
/** Install (or with null remove) the hand-off of this process's events to the others. */
export function setCrossProcessEventHook(fn: ((key: string) => void) | null): void { peerHook = fn; }
function toPeers(key: string): void {
  if (!peerHook) return;
  try { peerHook(key); } catch { /* a hand-off must never fail the write that notified */ }
}
/**
 * An event another process committed (`sbx:<id>` or `cmd:<id>`): stamp it as
 * notifySandbox / notifyCommand would and wake this process's waiters, without
 * a payload. Not handed on. Anything else is ignored.
 */
export function notifyFromPeer(key: string): void {
  if (key.startsWith('sbx:') && key.length > 4) { stamp(key.slice(4)); notify(key); return; }
  if (key.startsWith('cmd:') && key.length > 4) { stamp(key); notify(key); }
}

export type WaitOutcome<T> = { woken: boolean; payload?: T };
/** Resolve { woken: true, payload } when `key` is notified, { woken: false } when `timeoutMs` passes first. */
function waitFor<T extends Payload>(key: string, timeoutMs: number): Promise<WaitOutcome<T>> {
  return new Promise<WaitOutcome<T>>((resolve) => {
    let done = false;
    const set = waiters.get(key) ?? new Set<(payload: Payload) => void>();
    if (!waiters.has(key)) waiters.set(key, set);
    const finish = (woken: boolean, payload?: Payload) => {
      if (done) return;
      done = true;
      set.delete(fire);
      if (set.size === 0) waiters.delete(key);
      clearTimeout(timer);
      resolve({ woken, payload: payload as T });
    };
    const fire = (payload: Payload) => finish(true, payload);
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
// not notify — the reconciler, another CP while flags.sandbox_events_db_wake is off). Bounded, insertion-ordered; an
// entry is re-inserted on update so eviction drops the least recently woken.
// The revision also closes read-to-subscribe races when two notifications have
// the same Date.now() value, or the wall clock moves backwards.
const lastNotifyAt = new Map<string, { at: number; version: number }>();
let nextNotificationVersion = 0;
const NOTIFY_CLOCK_MAX = 50_000;
function stamp(sandboxId: string): void {
  let entry = lastNotifyAt.get(sandboxId);
  if (entry) {
    lastNotifyAt.delete(sandboxId);
    entry.at = Date.now();
    entry.version = ++nextNotificationVersion;
  } else {
    entry = { at: Date.now(), version: ++nextNotificationVersion };
  }
  lastNotifyAt.set(sandboxId, entry);
  if (lastNotifyAt.size > NOTIFY_CLOCK_MAX) {
    const oldest = lastNotifyAt.keys().next().value;
    if (oldest !== undefined) lastNotifyAt.delete(oldest);
  }
}
/** True when notifySandbox(sandboxId) ran at or after `sinceMs` (Date.now() units). */
export function sandboxNotifiedSince(sandboxId: string, sinceMs: number): boolean {
  const t = lastNotifyAt.get(sandboxId);
  return t !== undefined && t.at >= sinceMs;
}

/** Opaque process-local revision to compare around an awaited state read. */
export function sandboxNotificationVersion(sandboxId: string): number {
  return lastNotifyAt.get(sandboxId)?.version ?? 0;
}

/**
 * What a committed sandbox transition can hand its waiters, so they need not re-read.
 * `lastStart` / `lastStop`: the metadata.last_start / metadata.last_stop value the
 * same UPDATE committed (startRestore.ts), present only when that write set it, so a
 * waited /start or /stop answers its restore fields without reading them back.
 */
export type SandboxEventPayload = { state: string; lastStart?: unknown; lastStop?: unknown; createMounts?: unknown };
/**
 * A sandbox row changed (state, host, ip). Called after the write COMMITS.
 * Pass the committed `state` when the caller has it (the RETURNING row of the
 * transition UPDATE): a waiter that receives it does not go back to the
 * database for the value the writer just committed. Without it the waiter
 * re-reads, exactly as before.
 */
export function notifySandbox(sandboxId: string, committed?: SandboxEventPayload, opts?: EventOpts): void {
  stamp(sandboxId);
  notify(`sbx:${sandboxId}`, committed);
  if (!opts?.peersTold) toPeers(`sbx:${sandboxId}`);
}
/** peersTold: the transaction that committed the event already told the other processes (a NOTIFY in it,
 *  dbWake.ts peerEventNotifyText), so it is not handed to them again. */
export type EventOpts = { peersTold?: boolean };
/**
 * A host command reached a terminal status. Called after the write COMMITS.
 * Stamped like a sandbox (see NOTIFY CLOCK): a completion that lands between a
 * waiter's read and its wait would otherwise cost it a whole backstop interval.
 * Pass the committed row when the caller has it (the RETURNING row of the
 * finalize UPDATE): a waiter that receives it does not read it back.
 */
export function notifyCommand(commandId: string, committed?: Record<string, unknown>, opts?: EventOpts): void {
  stamp(`cmd:${commandId}`);
  notify(`cmd:${commandId}`, committed);
  if (!opts?.peersTold) toPeers(`cmd:${commandId}`);
}
/** True when notifyCommand(commandId) ran at or after `sinceMs`. */
export function commandNotifiedSince(commandId: string, sinceMs: number): boolean {
  const t = lastNotifyAt.get(`cmd:${commandId}`);
  return t !== undefined && t.at >= sinceMs;
}

/** Block until the sandbox is notified or `timeoutMs` passes; then RE-READ the row. */
export async function waitForSandboxEvent(sandboxId: string, timeoutMs: number): Promise<boolean> { return (await waitFor(`sbx:${sandboxId}`, timeoutMs)).woken; }
/** Like waitForSandboxEvent, but also returns the committed state when the writer supplied it. */
export function waitForSandboxState(sandboxId: string, timeoutMs: number): Promise<WaitOutcome<SandboxEventPayload>> { return waitFor<SandboxEventPayload>(`sbx:${sandboxId}`, timeoutMs); }
/** Block until the command is notified or `timeoutMs` passes; then RE-READ the row. */
export async function waitForCommandEvent(commandId: string, timeoutMs: number): Promise<boolean> { return (await waitFor(`cmd:${commandId}`, timeoutMs)).woken; }
/** Like waitForCommandEvent, but also returns the committed row when the writer supplied it. */
export function waitForCommandRow<T extends Record<string, unknown>>(commandId: string, timeoutMs: number): Promise<WaitOutcome<T>> { return waitFor<T>(`cmd:${commandId}`, timeoutMs); }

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
  peerHook = null;
  lastNotifyAt.clear();
  for (const set of waiters.values()) for (const fire of [...set]) { try { fire(undefined); } catch {} }
  waiters.clear();
}
