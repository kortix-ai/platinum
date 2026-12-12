// The per-org mutation ceiling: how many writes one tenant may issue per second
// across all of /v1/*.
//
// WHY IT IS A MODULE AND NOT FOUR LINES OF MIDDLEWARE. It was four lines of
// middleware, and three separate problems hid in them.
//
//  1. A GARBAGE VALUE DISABLED IT SILENTLY. The rate was read with a bare
//     `parseInt(process.env.PT_ORG_MUT_RATE ?? '20')`, so `PT_ORG_MUT_RATE=20/s`
//     — or `20 `, or a stray quote from a shell heredoc — produced NaN, `NaN > 0`
//     is false, and the ONLY layer that constrains an authenticated flood was
//     off. Nothing logged it and nothing counted it. rateLimit.ts already owns
//     the rule ("Env knobs are read PER CALL, never cached at module load") and
//     exports envInt for exactly this; the burst had the same shape, where a
//     NaN burst makes `Math.min(NaN, …) < 1` false and admits everything.
//     A knob that is refused must keep what is in force, never silently open
//     the gate — the same contract config.ts states for stored values.
//
//  2. THE EFFECTIVE VALUE WAS UNOBSERVABLE. During a flood an operator raised
//     both knobs, confirmed them with `systemctl show -p Environment`, and the
//     refusals kept reading `(20/s sustained)`. `systemctl show -p Environment`
//     reports the unit's `Environment=` directives and says nothing about
//     `EnvironmentFile=`, whose values WIN over them — so the drop-in was
//     correct, visible, and had no effect, and the control plane offered no way
//     to tell. Proven on the rig: a unit with `EnvironmentFile=` setting
//     X=from_file and a drop-in `Environment=X=from_dropin` shows
//     `Environment=X=from_dropin` and hands the process `from_file`. The fix an
//     operator can act on is for the process to publish what it is ACTUALLY
//     enforcing: orgMutationCounters() feeds platinum_org_mut_rate_per_s and
//     platinum_org_mut_burst on /metrics, and the boot line logs both.
//
//  3. THE REFUSAL WAS UNBRAKED. See brakeShed() in sheddingBrake.ts and the
//     caller in server.ts: this limiter produced 99.2% of the refusals in a
//     measured overload, at 2,636 rps and a p50 of 3 ms, which is the exact
//     "a refusal sets its own arrival rate" shape the brake exists to damp.
//
// The limiter itself is unchanged: same token bucket, same key, same defaults,
// same admin exemption, same `0 disables`.

import { envInt, rateCheck } from './rateLimit';
import { orgMutLimits } from './config';

/** Documented in OPS.md. Changing either changes a published default. */
const DEFAULT_RATE = 20;
const DEFAULT_BURST = 60;

/**
 * Sustained per-org writes per second. `0` disables the limiter.
 *
 * Read per call and NaN-safe: a value this cannot parse falls back to the
 * default rather than to zero, so a typo tightens nothing and loosens nothing.
 */
export const orgMutRatePerS = (): number => envInt('PT_ORG_MUT_RATE', DEFAULT_RATE);
export const orgMutBurst = (): number => envInt('PT_ORG_MUT_BURST', DEFAULT_BURST);

let denied = 0;

type OrgMutationDecision =
  | { ok: true }
  | { ok: false; ratePerS: number; burst: number; retryAfterS: number };

/**
 * Token-bucket check for one mutating request from `orgId`.
 *
 * The caller is responsible for the exemptions (admins, non-mutating methods):
 * they are policy about WHO is limited and belong beside the routing, not here.
 */
export function orgMutationCheck(orgId: string, now: number = Date.now()): OrgMutationDecision {
  // The org's own mutRatePerS / mutBurst, else the platform's (config.ts orgMutLimits).
  const { ratePerS, burst } = orgMutLimits(orgId, orgMutRatePerS(), orgMutBurst());
  if (ratePerS <= 0) return { ok: true };
  const r = rateCheck(`orgmut:${orgId}`, ratePerS, burst, now);
  if (r.ok) return { ok: true };
  denied += 1;
  return { ok: false, ratePerS, burst, retryAfterS: r.retryAfterS };
}

/**
 * What this process is actually enforcing, right now.
 *
 * Published on /metrics so the question "did my knob take effect?" has an
 * answer that comes from the process rather than from the service manager's
 * view of its own configuration.
 */
export function orgMutationCounters(): { ratePerS: number; burst: number; denied: number } {
  return { ratePerS: orgMutRatePerS(), burst: orgMutBurst(), denied };
}

export function __resetOrgMutationForTest(): void {
  denied = 0;
}
