// In-process wakeup bus for host command delivery.
//
// THE PROBLEM. Host agents busy-poll POST /internal/hosts/:id/commands/poll every
// 25 ms, and every poll runs a WRITE transaction (SELECT ... FOR UPDATE SKIP LOCKED
// feeding UPDATE ... RETURNING). Measured on prod 2026-08-02: that single endpoint is
// 55.6% of ALL database table-scan load and ~50 of 57 transactions/sec. It is also
// self-clocked — the loop is `sleep(25ms) + round trip` — so the cost scales with
// database RTT, not with how much work there is. At 13.75 ms (today) each host burns
// ~25 polls/sec; against a US control plane on the EU database it would be ~9 polls/sec
// while permanently pinning most of a pooled connection, and three US hosts would
// exhaust the whole 25-backend budget before serving a single customer request.
//
// THE FIX. Long-poll: the host asks for work and the SERVER holds the request open
// until work exists. Idle costs one request per wait window instead of forty per second,
// and delivery gets FASTER — a command enqueued now returns immediately instead of
// waiting out the remainder of a 25 ms sleep.
//
// WHY IN-PROCESS IS SUFFICIENT. This bus only has to connect "something enqueued a
// command" to "a host is waiting for one". Both happen inside a single CP process:
// prod runs exactly one (`platinum-control-plane@blue`, one `bun run src/server.ts`),
// and the reconciler + seedBaker — the two biggest enqueuers — run in that same process
// under the region leader. No Redis, no LISTEN/NOTIFY (which the PlanetScale transaction
// pooler cannot support anyway, see db/client.ts).
//
// CORRECTNESS DOES NOT DEPEND ON THIS BUS. It is a latency optimisation layered on top
// of an unchanged claim query. A missed wakeup costs one wait window of delay, never a
// lost command:
//   - blue-green deploys briefly run two processes, so green's enqueue cannot wake a
//     host long-polling on blue. Bounded by the wait cap.
//   - an old host agent that does not send `wait_ms` polls exactly as it does today.
//   - an old CP that ignores `wait_ms` returns immediately; the agent falls back to its
//     own sleep.
// Both directions degrade to current behaviour, so this can roll out in either order.

/** Waiters keyed by host id. A Set because two CP colours may briefly both serve a host. */
const waiters = new Map<string, Set<() => void>>();

/**
 * Signal that `hostId` has work. Called after a host_commands INSERT commits.
 *
 * Fire-and-forget and never throws: a wakeup failure must not fail the enqueue that
 * triggered it — the command is already durable in Postgres and the waiter's timeout
 * is the backstop.
 */
export function wakeHost(hostId: string): void {
  if (wakeLocal(hostId)) return;
  // No one here is waiting for this host. In a single-region CP that only means
  // the host is between polls, and its next poll will find the row. In a
  // multi-region CP it can also mean the host long-polls ANOTHER region's CP —
  // by construction, since a host may only be dialled by its own region
  // (invmAgent.ts) — and nothing in this process can shorten its wait. Hand the
  // nudge to peerWake.ts, which knows whether that applies. Absent in tests and
  // on a single-region CP, where behaviour is exactly as before.
  if (remoteHook) { try { remoteHook(hostId); } catch { /* a nudge must never fail an enqueue */ } }
  // The same host may be long-polling another process of THIS region (the
  // other blue-green colour, a second CP): dbWake.ts hands the wake to every
  // process through Postgres, and each resolves its own waiters (wakeLocal).
  if (crossProcessHook) { try { crossProcessHook(hostId); } catch { /* a nudge must never fail an enqueue */ } }
}

/**
 * Wake only THIS process's waiters. Returns whether anyone was waiting.
 *
 * This is what a peer control plane's nudge (`POST /internal/wake/:hostId`) calls:
 * it must resolve local waiters and stop — going through wakeHost() would hand a
 * host it does not own straight back to the hook, and two control planes would
 * nudge each other until one of them fell over.
 */
export function wakeLocal(hostId: string): boolean {
  const set = waiters.get(hostId);
  if (!set || set.size === 0) return false;
  // Copy before iterating: each resolver removes itself from the live Set.
  for (const resolve of [...set]) {
    try { resolve(); } catch { /* a dead waiter must not block the rest */ }
  }
  return true;
}

// The cross-region hand-off. Kept as an injected hook so this module stays a leaf
// (no db, no regions import — commandWake.test.ts runs it with no database at all)
// and so a single-region CP never pays a lookup per wake.
let remoteHook: ((hostId: string) => void) | null = null;

/** Installed once at startup by peerWake.ts; null = no cross-region hand-off. */
export function setRemoteWakeHook(fn: ((hostId: string) => void) | null): void {
  remoteHook = fn;
}

// The cross-process hand-off within a region, injected for the same reason.
let crossProcessHook: ((hostId: string) => void) | null = null;

/** Installed once at startup by dbWake.ts; null = none (behaviour as before). */
export function setCrossProcessWakeHook(fn: ((hostId: string) => void) | null): void {
  crossProcessHook = fn;
}

// ── BETWEEN TWO POLLS ─────────────────────────────────────────────────────────
//
// A host's agent answers every poll by asking again at once: it runs the commands
// it got in goroutines (host-agent pollLoop / dispatchHostCommand) and re-polls,
// so after ANY answer (a timeout with no work, a wake, a claim that found work) it
// holds no waiter for tens of ms (20-40 on us-east prod). waitingHostIds() counts a
// host as waiting for `graceMs` after its last answer, or placement
// (placement.prefer_polling_hosts) ranks it below the other hosts for every create
// built in that gap. On prod 2026-12-23 15:21Z a 100-create burst built its
// placement inside one host's gap and sent 71 creates to the other host, until its
// RAM booking was full; its restores slowed from 721 to 977 ms p50.
//
// An aborted poll (agent gone, drain) leaves no mark. A host that stops polling,
// the case the preference exists for (d4c8bd4ba: a poll loop stalled behind heavy
// work), drops out `graceMs` after its last answer.
//
// The grace is the caller's (scheduler.ts reads placement.repoll_grace_ms, default 0 =
// off: only hosts with a live waiter count, as before), so this module stays a leaf.
const answeredAt = new Map<string, number>();

/** `hostId`'s poll is being answered now: it asks again within tens of ms. */
export function markAnswered(hostId: string): void {
  if (!draining) answeredAt.set(hostId, Date.now());
}

/**
 * Wait until `hostId` has work, or `timeoutMs` elapses. Resolves true if woken by an
 * enqueue, false on timeout — the caller re-runs the claim query either way, because a
 * command may have been enqueued by another process (or another CP colour) that could
 * not reach this bus.
 *
 * `signal` aborts the wait when the client disconnects or the server drains, so a
 * shutting-down CP does not hold requests open for the full window.
 */
export function waitForWork(hostId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const set = waiters.get(hostId) ?? new Set();
    if (!waiters.has(hostId)) waiters.set(hostId, set);

    const finish = (woken: boolean) => {
      if (done) return;
      done = true;
      set.delete(fire);
      if (set.size === 0) waiters.delete(hostId);   // don't leak an entry per host forever
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(woken);
    };
    const fire = () => { markAnswered(hostId); finish(true); };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => { markAnswered(hostId); finish(false); }, timeoutMs);

    set.add(fire);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Start listening for work on `hostId` NOW, before the caller looks for it.
 *
 * waitForWork() alone has a lost-wakeup window: the poll's claim finds nothing,
 * a command is enqueued and wakeHost() fires with no waiter registered yet, and
 * only then does the poll start waiting, for the whole window (measured on the
 * rig: one volume pull in twenty took 20 s). Arming first closes it: a wake
 * that lands between the claim and the wait is remembered, and wait() returns
 * at once. Call cancel() when the claim found work and wait() will not run.
 */
export function armWork(hostId: string): { wait(timeoutMs: number, signal?: AbortSignal): Promise<boolean>; cancel(): void } {
  let fired = false;
  let resolveWait: ((woken: boolean) => void) | null = null;
  const set = waiters.get(hostId) ?? new Set();
  if (!waiters.has(hostId)) waiters.set(hostId, set);
  const remove = () => {
    set.delete(fire);
    if (set.size === 0 && waiters.get(hostId) === set) waiters.delete(hostId);
  };
  const fire = () => {
    fired = true;
    markAnswered(hostId);
    remove();
    resolveWait?.(true);
  };
  set.add(fire);
  return {
    // The poll answers without waiting (its claim found work, or no wait was asked):
    // the agent asks again at once.
    cancel: () => { markAnswered(hostId); remove(); },
    wait(timeoutMs: number, signal?: AbortSignal) {
      if (fired) return Promise.resolve(true);
      if (signal?.aborted) { remove(); return Promise.resolve(false); }
      return new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (woken: boolean) => {
          if (done) return;
          done = true;
          remove();
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(woken);
        };
        const onAbort = () => finish(false);
        const timer = setTimeout(() => { markAnswered(hostId); finish(false); }, timeoutMs);
        resolveWait = finish;
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/** Waiting hosts, for /metrics and tests. */
export function waitingHostCount(): number {
  return waiters.size;
}

/**
 * The host ids that THIS process is currently long-polling for (each has at
 * least one armed waiter), plus, when `graceMs` > 0, those whose poll it answered
 * within the last `graceMs`: their agent is asking again (see BETWEEN TWO POLLS).
 *
 * Read by the scheduler (placement.prefer_polling_hosts): a host in this set is
 * holding an open /commands/poll, so a create's post-commit wakeHost() lands
 * immediately and it is claimed with ~no queue wait. A host NOT in this set is
 * between polls or mid-execution of a heavy op, where the wake is lost and the
 * create waits a whole poll window. It is a best-effort, point-in-time hint —
 * placement only REORDERS on it, never filters — so a stale read costs at most
 * the pre-existing wait, never a correctness problem.
 */
export function waitingHostIds(graceMs = 0, now = Date.now()): string[] {
  if (!(graceMs > 0) || answeredAt.size === 0) return [...waiters.keys()];
  const ids = new Set(waiters.keys());
  for (const [hostId, at] of answeredAt) {
    if (now - at < graceMs) ids.add(hostId);
    else answeredAt.delete(hostId);
  }
  return [...ids];
}

// Drain. Owned here rather than imported from server.ts, which would be a cycle
// (server.ts mounts the hosts route that calls this).
let draining = false;

/**
 * Stop long-polling and release every open waiter. Called from the SIGTERM path.
 *
 * Without this a blue-green swap would sit behind up to `wait_ms` of held-open requests
 * per host — turning a fast swap into a stall, exactly the class of problem the graceful
 * shutdown work was done to avoid. After this the endpoint answers immediately with
 * whatever the claim returns, so agents fall back to their own poll interval.
 */
export function drainWaiters(): void {
  draining = true;
  resetWaiters();
  answeredAt.clear();
}

/** True once SIGTERM has been seen: new waits return immediately. */
export function waitsDisabled(): boolean {
  return draining;
}

/** Test-only: drop all waiters so one test cannot leak state into the next. */
export function resetWaiters(): void {
  for (const set of waiters.values()) for (const resolve of [...set]) { try { resolve(); } catch {} }
  waiters.clear();
  answeredAt.clear();
}
