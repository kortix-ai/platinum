// A routine host-agent restart must not reach a customer as a 500.
//
// PROD 2026-08-13, ams-3 (host_A3Z35W12AZT0JSNPAEZ5D7PXEF / 51.158.248.125),
// from that host's journal and the CP's error stream:
//   12:41:50.820  systemd: Stopping platinum-host-agent.service   (a fleet roll)
//   12:42:03.620  Deactivated successfully — :18048 dies HERE, with the process:
//                 startVsockRPCProxy is never handed a Shutdown, so it keeps
//                 serving normally for the whole 12.8s graceful stop
//   12:42:05      GET /v1/sandboxes/sbx_01KZXGKYQDPMXXYCYV8ESH2MCR/files/stat
//                 -> "Unable to connect. Is the computer able to access the url?"
//   12:42:09.398  [vsock-rpc] proxy listening on :18048
// One occurrence in six hours, because that was the only agent restart in the
// window. Nothing was wrong: KillMode=process leaves every cloud-hypervisor
// running, the guest never notices, and the host is back in seconds. Rolls
// happen several times a day, so this is a scheduled event being reported to a
// customer as a hard failure.
//
// ── THE ERROR SHAPE, MEASURED (pt-cp and CI both run bun 1.3.14) ──
//   nothing listening, and DNS failure
//        -> Error { code: 'ConnectionRefused' }
//           "Unable to connect. Is the computer able to access the url?"
//   connected, then RST or FIN — before the reply, mid-reply, or after the
//   guest already did the work
//        -> Error { code: 'ECONNRESET' }
//           "The socket connection was closed unexpectedly. ..."
//   TLS the CP does not trust (the waw-3 CA:FALSE class of fault)
//        -> Error { code: 'UNKNOWN_CERTIFICATE_VERIFICATION_ERROR' }
//   our own AbortController deadline
//        -> DOMException { name: 'AbortError' }
//
// That first/second split IS the idempotency argument, and it is why this
// matches on the code and on nothing else. 'ConnectionRefused' is raised while
// OPENING the TCP connection, so not one request byte left this process: the
// host agent never saw the frame, never dialled vsock, and the guest never ran
// anything. Re-sending is therefore safe for every op on this transport,
// including the ones that are emphatically not idempotent — exec, proc_start,
// proc_stdin. 'ECONNRESET' is the opposite: that connection carried our request
// and may have carried it all the way into the guest, so it is never retried —
// and neither is a timeout, a 4xx/5xx the proxy returned, or any {ok:false} the
// guest itself answered with. Those all pass through untouched.
//
// ── "A REFUSAL CANNOT BE A STALE POOLED SOCKET" IS BUN'S BEHAVIOUR, NOT A LAW ──
// If bun re-dialled after a pooled keep-alive socket died, the re-dial's refusal
// would arrive AFTER the original request had been delivered and executed, and
// the retry above would double-execute it. So this is measured, against the
// EXACT options rpcJSONViaProxy sends — https with tls:{ca}, the host agent's
// self-signed cert pinned (pt-cp sets PT_VSOCK_PROXY_CA and no client cert).
// Fixture: warm a keep-alive connection, let the server READ the second request
// in full, then close the listener AND kill the socket — systemd reaping the
// agent. 20 trials per cell:
//   bun 1.3.14 — pt-cp's runtime, and what .github/workflows/tests.yml pins the
//     suite to: POOLED (3 requests, 1 TCP connection). Socket FIN -> ECONNRESET
//     20/20. Socket RST -> no error at all; the request hangs until our own
//     AbortController fires, 20/20. Never 'ConnectionRefused'.
//   bun 1.3.9 — an older local bun: this same configuration is NOT pooled
//     (3 requests, 3 connections), so there is no stale socket to mistake for a
//     refusal. Same fixture, same two results 20/20, by a different mechanism.
// The fixture is capable of producing the dangerous answer: on 1.3.9 over PLAIN
// http, which IS pooled there, a request the server had already read and
// executed came back as 'ConnectionRefused' 20/20 — bun re-dialled and the
// re-dial hit the closed port. That double-exec is one transport away, which is
// why hostAgentRestartRetry.test.ts pins the property on the real options
// instead of trusting it.
//
// ── THE BUDGET, MEASURED ──
// 72 host-agent restarts across the three prod hosts (24 each), journalctl
// 2026-08-10 00:00 to 2026-08-14 00:00 UTC, timed from "Deactivated
// successfully" to "[vsock-rpc] proxy listening" — the true refusal window,
// since the old listener lives until the process exits and the new one binds
// late in boot, after register + self-test + VM recovery + egress rehydrate
// (nearest-rank percentiles):
//     min 2.885s  p50 4.174s  p90 5.758s  p95 6.180s  max 11.492s  mean 4.562s
// 0 of 72 exceed 12s.
//
// The tail is CP round-trips inside the new agent's recovery, not a fixed cost,
// so the budget is worth a little headroom — and widening the window shows what
// that tail becomes when the CP is slow. 2026-08-05..08-14 (n=132) has exactly
// two gaps over 12s, and neither is the event this rides out:
//   298.718s  ams-2, 08-06 16:14:56 — a HOST REBOOT (journalctl --list-boots:
//             the box's own boot 0 begins 16:18:42). The box was gone, which is
//             the case hostHeartbeating below fails fast on.
//    58.651s  ams-3, 08-08 22:32:45 — a real agent restart, slow because two
//             egress-rehydrate POSTs to the CP each burned a 20s context
//             deadline before :18048 bound.
// 12s does not cover that second shape and is not meant to: past ~12s the
// request has already lost more than any retry can win back, and 12s is also
// what a request against a TRULY dead host would burn — which is what
// hostHeartbeating below exists to prevent it ever doing for more than the
// first minute of an outage. exhausted() names that 58.7s shape so the operator
// checks the journal before concluding the agent is down.
//
// One caller can be pushed past the CP's own edge by this: proc_wait already
// budgets 55s (PROC_WAIT_MAX_MS, sized against bun's 60s idle-request abort), so
// a wait that first rides out a long restart can be cut at the edge instead of
// returning. That trade is taken deliberately — without the retry that request
// was a certain failure, and a cut proc_wait is the one failure in this API that
// costs nothing: the process keeps running and the next wait still collects its
// exit code, which is exactly what the verb is documented to do.

/** Bun's code for "the TCP connection was never established" (also raised for a
 *  DNS failure — likewise before any byte is sent, likewise safe). It is
 *  'ConnectionRefused' up to Bun 1.4.2 and 'ECONNREFUSED' in 1.5.0. Matched as
 *  a code, never as a message: the message is user-facing prose. */
export function isConnectionRefused(e: unknown): boolean {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED';
}

/** A connection the host agent cut mid-request ("The socket connection was
 *  closed unexpectedly"): during a restart, the in-flight requests. NOT safe
 *  to retry in general (the op may have run); a caller whose op is idempotent
 *  opts in with `alsoRetry`. */
export function isConnectionReset(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === 'ECONNRESET';
}

/** 12s covers all 72 measured restarts (max 11.492s). */
export const RESTART_RETRY_BUDGET_MS = 12_000;
/** A refused connect returns in ~1ms, so the wait is the entire cost of an
 *  attempt. 500ms buys 24 tries across the budget; finer granularity would only
 *  shave noise off a request that has already lost several seconds. */
export const RESTART_RETRY_DELAY_MS = 500;

/**
 * Retry counters, so the host-agent flap rate is a NUMBER instead of a log grep
 * (the precedent readOnlyRetryStats set for pooler misrouting).
 *
 * `exhausted` counts ONLY the spent-the-whole-budget terminal. A host that has
 * stopped heartbeating fails on the first refusal and increments nothing: it
 * never retried, so counting it here would make this gauge measure something
 * adjacent to its own name — and that host is already loud through the
 * heartbeat alerting this defers to.
 */
export const restartRetryStats = { retries: 0, recovered: 0, exhausted: 0 };

function exhausted(last: unknown, what: string, attempts: number, elapsedMs: number): Error {
  return Object.assign(
    new Error(
      `[vsock-rpc] ${what}: the host agent refused every connection for ${elapsedMs}ms across ${attempts} ` +
      `attempts. A fleet roll takes :18048 away for 2.9-11.5s (72 restarts measured across the three prod ` +
      `hosts, 2026-08-10..08-14 UTC: p50 4.2s, max 11.5s, none over 12s) and that entire window is now ` +
      `ridden out, so an ORDINARY restart is ruled out. The host is still heartbeating, so the box is up ` +
      `and it is the agent that is not: read 'systemctl status platinum-host-agent' and its journal ON THE ` +
      `HOST. One slower shape does exist and the journal shows it plainly — on 2026-08-08 ams-3 took 58.7s ` +
      `to bind :18048 because two egress-rehydrate POSTs to the CP each burned a 20s deadline during ` +
      `recovery — so rule that out before concluding the agent is down. The guest was never dialled: ` +
      `nothing here says anything about the sandbox, so do not start looking inside it.`,
    ),
    { code: 'ConnectionRefused', cause: last },
  );
}

function hostSilent(last: unknown, what: string, budgetMs: number): Error {
  return Object.assign(
    new Error(
      `[vsock-rpc] ${what}: the host agent refused the connection AND its host has not heartbeated for over ` +
      `60s. Failing now instead of spending the ${budgetMs}ms restart budget: a restarting agent goes quiet ` +
      `for at most ~17s — the heartbeat goroutine starts alongside the :18048 listener (main.go 1031/1043, ` +
      `nothing blocking between them), the slowest of 72 measured restarts had :18048 back in 11.5s, and ` +
      `the ticker is 5s — so a host quiet this long is not coming back on its own. Check the machine, not ` +
      `the sandbox.`,
    ),
    { code: 'ConnectionRefused', cause: last },
  );
}

/**
 * Re-run `attempt` while the only thing wrong is that nobody is listening.
 *
 * `hostHeartbeating` is the guard against masking a genuinely dead host: a host
 * being rolled keeps its last_heartbeat fresh (it stops for at most the restart,
 * ~17s worst case against a 60s freshness window — see hostSilent), so a host
 * that has gone silent is one whose whole box is gone — and spending 12s on it,
 * every request, for as long as the outage lasts, would turn a clean fast
 * failure into a fleet-wide stall. False means: fail on the first refusal.
 *
 * Budget and delay are parameters rather than reads of the constants above so a
 * test can drive the real loop in milliseconds. The single production call site
 * passes the measured constants, and a source guard pins that.
 */
export async function retryWhileHostAgentRestarts<T>(
  attempt: () => Promise<T>,
  opts: {
    what: string; hostHeartbeating: boolean; budgetMs: number; delayMs: number;
    /** Also ride out these errors. Only for an op that is safe to send again
     *  whole (a file write from a complete spool), never for exec. */
    alsoRetry?: (e: unknown) => boolean;
    /** Clock and sleep, injectable so a test can assert on the retry schedule
     *  without measuring wall time. Production passes neither. */
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const deadline = started + opts.budgetMs;
  for (let n = 1; ; n++) {
    try {
      const out = await attempt();
      if (n > 1) {
        restartRetryStats.recovered++;
        // The success line is the point: before this, a roll that clipped a
        // customer request was one 500 among thousands and invisible as a class.
        console.warn(
          `[vsock-rpc] rode out a host-agent restart: ${opts.what} succeeded on attempt ${n} ` +
          `after ${now() - started}ms of refused connections ` +
          `(total retries=${restartRetryStats.retries}, recovered=${restartRetryStats.recovered})`,
        );
      }
      return out;
    } catch (e) {
      if (!isConnectionRefused(e) && !opts.alsoRetry?.(e)) throw e;
      if (!opts.hostHeartbeating) throw hostSilent(e, opts.what, opts.budgetMs);
      // Check the deadline INCLUDING the sleep we are about to take, so the
      // budget is a ceiling on the caller's wait and not merely on when we stop
      // starting attempts.
      if (now() + opts.delayMs >= deadline) {
        restartRetryStats.exhausted++;
        throw exhausted(e, opts.what, n, now() - started);
      }
      restartRetryStats.retries++;
      await sleep(opts.delayMs);
    }
  }
}
