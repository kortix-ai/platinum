// Anti-farming for promotions: what stops one person (or one script) from turning a
// printed $100 code into many.
//
// promotions.ts already makes a claim once per user, org and verified mailbox, and
// once per claim group. What is left is a supply of fresh "people":
//
//   1. Throwaway inboxes. A disposable-mail domain hands out unlimited verified
//      addresses, so each is a new person to the per-mailbox unique. Refused here,
//      the domain or any subdomain of it (data/disposableEmailDomains.ts, CC0).
//   2. Speed. Even real mailboxes (a catch-all domain) can be scripted. A campaign's
//      cap bounds the total, but a script can drain it in minutes and park every
//      free org on the fleet at once (4 vCPU each). So a claim group takes at most
//      promotions.max_claims_per_hour claims in any rolling hour; past that, claims
//      are refused 'busy' and an alert fires, giving an operator time to look
//      before the cap is gone. 0 turns the breaker off.

import { DISPOSABLE_EMAIL_DOMAINS_TEXT } from './data/disposableEmailDomains';

let disposable: Set<string> | null = null;
function domains(): Set<string> {
  if (!disposable) {
    disposable = new Set(DISPOSABLE_EMAIL_DOMAINS_TEXT.split('\n').map((d) => d.trim()).filter(Boolean));
  }
  return disposable;
}

/** True when the address's domain, or any parent domain of it, is a known disposable-mail domain. */
export function isDisposableEmail(email: string): boolean {
  const e = String(email ?? '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 0) return false;
  const parts = e.slice(at + 1).split('.').filter(Boolean);
  const set = domains();
  for (let i = 0; i < parts.length - 1; i++) {
    if (set.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

/** Whether a group that took `claimsLastHour` claims may take one more. */
export function velocityAllows(claimsLastHour: number, maxPerHour: number): boolean {
  if (!(maxPerHour > 0)) return true;
  return claimsLastHour < maxPerHour;
}
