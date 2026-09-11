// A capability the product depends on must never be lost in silence.
//
// 2026-08-08 cost a night to this exact shape. A boot-time guard clamped the DB
// pool from 8 to 2, printed ONE line to stdout, and carried on serving traffic.
// The consequences arrived hours later wearing four different faces —
// CONNECT_TIMEOUT from the sandbox proxy, statement timeouts, three healthy
// hosts reported as silent, and the customer's "provider state is unknown" —
// none of which pointed back at the cause. The information existed the whole
// time; nothing carried it to anyone.
//
// console.log is not a signal. Nobody tails a control plane at 03:00. Anything
// that reduces what the CP can do has to reach the same channel every other
// production error reaches, so it shows up BEFORE the symptoms do.
//
// Deliberately not a throw: a degraded control plane is usually better than no
// control plane (S3 GC off is survivable; refusing to boot is not). The contract
// is that the degradation is LOUD, not that it is fatal. Where it genuinely is
// fatal, throw at the call site instead.
import { captureMessage, observabilityEnabled } from './observability';

/**
 * Report that the process is running with less capability than intended.
 *
 * @param what    short stable id, e.g. 'db.pool.starved' — becomes the alert fingerprint
 * @param detail  what was lost, why, and what it means for users. Written for
 *                someone woken by it who has no context.
 * @param context anything that helps diagnosis without a repro
 * @param level   'error' (default) pages; 'warning' records without paging.
 *
 * The level exists for the case where a MITIGATION reports itself. A self-heal
 * that fires is not a capability loss — it is the thing that prevents one — but
 * it belongs on the same timeline as the loss it is preventing, because its
 * FREQUENCY is the health metric (see announceHandover). Reporting each firing
 * at 'error' inverts the signal: on 2026-09-02 the control plane's blue-green
 * handover paged six times for six successful self-heals, and then said nothing
 * at all when it hit its 24h budget and stopped healing — the one state that
 * actually needed someone. A mitigation that is working reports 'warning'; the
 * moment it can no longer cover the problem is what reports 'error'.
 *
 * Not a default anyone should reach for casually: 'error' stays the default so
 * a new degradation is loud unless its author has deliberately argued otherwise.
 */
export function capabilityLost(
  what: string,
  detail: string,
  context: Record<string, unknown> = {},
  level: 'error' | 'warning' = 'error',
): void {
  const msg = `[capability-lost] ${what}: ${detail}`;
  // Still console.error for a warning: the journal is the floor for both, and
  // an operator grepping a box for what happened must find them together.
  console.error(msg);
  try {
    if (observabilityEnabled()) captureMessage(msg, level, { capability: what, ...context });
  } catch {
    // The console line above is the floor. A broken reporter must never take
    // down the thing it is reporting on.
  }
}
