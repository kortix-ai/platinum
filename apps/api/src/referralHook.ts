// The cash write paths (the Stripe purchase grant, the auto top-up settle, the
// refund and chargeback clawbacks and their reversals) call afterCashMoved(orgId)
// right after their ledger row commits, beside the tier re-evaluation. What it
// does is registered at boot: server.ts sets it to the referral accrual
// (referrals.ts accrueAfterCash), which writes the referrer's earning for that
// row. The reconcile sweep catches any row this misses.
//
// A registration instead of an import keeps the money paths free of the
// referral module: their unit tests mock credits, stripe and the database with
// partial objects, and a static import would load referrals.ts against them.
// Unregistered (those tests), this is a no-op. It never throws.

let hook: ((orgId: string) => void) | null = null;

export function setAfterCashMoved(fn: ((orgId: string) => void) | null): void {
  hook = fn;
}

export function afterCashMoved(orgId: string | null | undefined): void {
  if (!orgId || !hook) return;
  try { hook(orgId); } catch (e: any) { console.warn(`[referrals] after-cash hook failed org=${orgId}: ${e?.message ?? e}`); }
}
