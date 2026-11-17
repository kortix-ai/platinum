// Per-org pace on the calls that write new sandbox_secret_bindings rows:
// PUT /v1/sandboxes/:id/secrets (a set-replace inserts up to 16) and
// POST /v1/secrets/bindings (one). A revoked binding is kept for audit and
// never pruned, so alternating a 16-secret set with [] on a stopped sandbox
// added ~8 rows per call, at the org write ceiling (20/s) ~14M rows a day, for
// good. Prod (2026-11-15): 187 binding rows in all, 1 created in 7 days, at
// most 1 per org per hour.
//
// The route checks without spending before its transaction (a refusal costs no
// lock), and spends only when the call actually inserted a row: a no-change
// replace, a revoke-only replace and a refused bind are free. Admins are not
// held.

import { rateCheck, rateRefund } from './rateLimit';

export const SECRET_BIND_PACE = Object.freeze({ ratePerS: 1 / 20, burst: 30 });

const key = (orgId: string) => `secret-bind:${orgId}`;

type Who = { orgId: string; role?: string | null };

/** Seconds to wait when the org has no inserting call left; null to go on. Spends nothing. */
export function secretBindPaceWait(auth: Who): number | null {
  if (auth.role === 'admin') return null;
  const d = rateCheck(key(auth.orgId), SECRET_BIND_PACE.ratePerS, SECRET_BIND_PACE.burst);
  if (!d.ok) return d.retryAfterS;
  rateRefund(key(auth.orgId), SECRET_BIND_PACE.burst);
  return null;
}

/** Spend one inserting call for the org (after rows were written). */
export function spendSecretBindPace(auth: Who): void {
  if (auth.role === 'admin') return;
  rateCheck(key(auth.orgId), SECRET_BIND_PACE.ratePerS, SECRET_BIND_PACE.burst);
}

export function secretBindPacedResponse(retryAfterS: number): Response {
  return Response.json(
    { error: 'too many secret bindings written, try again shortly', code: 'rate_limited', retry_after_s: retryAfterS },
    { status: 429, headers: { 'Retry-After': String(retryAfterS) } });
}
