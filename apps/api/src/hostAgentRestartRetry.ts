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
// ── THE ERROR SHAPE, MEASURED (bun 1.3.9 locally; pt-cp runs 1.3.14) ──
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
// Bun opens a fresh connection by itself when a pooled keep-alive socket has
// died (verified: a request against a listener whose pooled socket was RST but
// which is still accepting succeeds), so 'ConnectionRefused' really does mean
// "there is no listener", not "my cached socket went stale".
//
// ── THE BUDGET, MEASURED ──
// 44 host-agent restarts across the three prod hosts (journalctl, 2026-08-10 to
// 2026-08-13), timed from "Deactivated successfully" to "[vsock-rpc] proxy
// listening" — the true refusal window, since the old listener lives until the
// process exits and the new one binds late in boot, after register + self-test +
// VM recovery + egress rehydrate:
//     min 3.20s   p50 4.78s   p90 6.17s   p95 6.71s   max 11.49s   mean 4.95s
// 12s covers 44 of 44. The tail is CP round-trips inside the new agent's
// recovery, not a fixed cost, so it is worth a little headroom; 12s is where the
// headroom stops being cheap, because it is also what a request against a
// TRULY dead host would burn — which is what hostHeartbeating below exists to
// prevent it ever doing for more than the first minute of an outage.
//
// One caller can be pushed past the CP's own edge by this: proc_wait already
// budgets 55s (PROC_WAIT_MAX_MS, sized against bun's 60s idle-request abort), so
// a wait that first rides out a long restart can be cut at the edge instead of
// returning. That trade is taken deliberately — without the retry that request
// was a certain failure, and a cut proc_wait is the one failure in this API that
// costs nothing: the process keeps running and the next wait still collects its
// exit code, which is exactly what the verb is documented to do.

/** Bun's code for "the TCP connection was never established" (also raised for a
 *  DNS failure — likewise before any byte is sent, likewise safe). Matched as a
 *  code, never as a message: the message is user-facing prose. */
export function isConnectionRefused(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === 'ConnectionRefused';
}

/** 12s covers all 44 measured restarts (max 11.49s). */
export const RESTART_RETRY_BUDGET_MS = 12_000;
/** A refused connect returns in ~1ms, so the wait is the entire cost of an
 *  attempt. 500ms buys 24 tries across the budget; finer granularity would only
 *  shave noise off a request that has already lost several seconds. */
export const RESTART_RETRY_DELAY_MS = 500;

function exhausted(last: unknown, what: string, attempts: number, elapsedMs: number): Error {
  return Object.assign(
    new Error(
      `[vsock-rpc] ${what}: the host agent refused every connection for ${elapsedMs}ms across ${attempts} ` +
      `attempts. A fleet roll takes :18048 away for 3.2-11.5s (44 restarts measured across the three prod ` +
      `hosts, 2026-08-10..13, p50 4.8s) and that entire window is now ridden out, so this is NOT a restart. ` +
      `The host is still heartbeating, so the box is up and it is the agent that is not: read ` +
      `'systemctl status platinum-host-agent' and its journal ON THE HOST. The guest was never dialled — ` +
      `nothing here says anything about the sandbox, so do not start looking inside it.`,
    ),
    { code: 'ConnectionRefused', cause: last },
  );
}

function hostSilent(last: unknown, what: string, budgetMs: number): Error {
  return Object.assign(
    new Error(
      `[vsock-rpc] ${what}: the host agent refused the connection AND its host has not heartbeated for over ` +
      `60s. Failing now instead of spending the ${budgetMs}ms restart budget: a restarting agent is silent ` +
      `for at most ~32s (5s heartbeat ticker, and the longest agent-down window measured on prod is 27.3s), ` +
      `so a host this quiet is not coming back on its own. Check the machine, not the sandbox.`,
    ),
    { code: 'ConnectionRefused', cause: last },
  );
}

/**
 * Re-run `attempt` while the only thing wrong is that nobody is listening.
 *
 * `hostHeartbeating` is the guard against masking a genuinely dead host: a host
 * being rolled keeps its last_heartbeat fresh (it stops for at most the restart,
 * ~32s worst case against a 60s freshness window), so a host that has gone
 * silent is one whose whole box is gone — and spending 12s per request on it,
 * every request, for as long as the outage lasts, would turn a clean fast
 * failure into a fleet-wide stall. False means: fail on the first refusal.
 *
 * Budget and delay are parameters rather than reads of the constants above so a
 * test can drive the real loop in milliseconds. The single production call site
 * passes the measured constants, and a source guard pins that.
 */
export async function retryWhileHostAgentRestarts<T>(
  attempt: () => Promise<T>,
  opts: { what: string; hostHeartbeating: boolean; budgetMs: number; delayMs: number },
): Promise<T> {
  const started = Date.now();
  const deadline = started + opts.budgetMs;
  for (let n = 1; ; n++) {
    try {
      const out = await attempt();
      if (n > 1) {
        // The success line is the point: before this, a roll that clipped a
        // customer request was one 500 among thousands and invisible as a class.
        console.warn(
          `[vsock-rpc] rode out a host-agent restart: ${opts.what} succeeded on attempt ${n} ` +
          `after ${Date.now() - started}ms of refused connections`,
        );
      }
      return out;
    } catch (e) {
      if (!isConnectionRefused(e)) throw e;
      if (!opts.hostHeartbeating) throw hostSilent(e, opts.what, opts.budgetMs);
      // Check the deadline INCLUDING the sleep we are about to take, so the
      // budget is a ceiling on the caller's wait and not merely on when we stop
      // starting attempts.
      if (Date.now() + opts.delayMs >= deadline) throw exhausted(e, opts.what, n, Date.now() - started);
      await new Promise((r) => setTimeout(r, opts.delayMs));
    }
  }
}
