// The spend gates of a deploy that no request of a person asks for: a push, or a pull request.
import { creditGateBlockReason } from '../billingGate';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';

export type SpendCode = 'organization_deleted' | 'organization_suspended' | 'usage_limit_exceeded' | 'user_usage_limit_exceeded' | 'insufficient_credits';

/**
 * Why the organization may not spend on a deploy now, as the caller is told; null: it may. Asked because nothing else on
 * its path does (security review M5). A webhook's route sits before the /v1 middleware, and a pull request's deploy has no
 * route, so the tombstone / suspension / hard-limit / per-user-cap checks in server.ts never run; the deploy then drives
 * the template and sandbox routes through an in-process loopback that skips every middleware as well, and the create
 * handler's credit gate only fires after the template build has already run. Same verdicts and codes as server.ts and the
 * sandbox create handler. The per-user cap is that of `by`, whose standing instruction the deploy is: the app's creator
 * for "deploy on push", who turned previews on for a pull request's. Neither could ask for it through POST
 * /v1/apps/:id/deploy once capped. Fail-open like every one of these gates.
 */
export async function spendRefusal(orgId: string, by: string | null): Promise<{ status: 402 | 403 | 410; body: { error: string; code: SpendCode } } | null> {
  // tombstone, suspension and the prepaid-credit check in one round trip
  // (allowlist scoping and the internal-org exemption live inside it).
  const reason = await creditGateBlockReason(orgId);
  if (reason === 'org_deleted') return { status: 410, body: { error: 'this organization has been deleted', code: 'organization_deleted' } };
  if (reason === 'org_suspended') return { status: 403, body: { error: 'this organization is suspended', code: 'organization_suspended' } };
  if (isOverLimit(orgId)) {
    return { status: 402, body: { error: 'usage limit reached — raise it under Billing → Limits or wait for the period to reset', code: 'usage_limit_exceeded' } };
  }
  if (by && isUserOverLimit(orgId, by)) {
    return { status: 402, body: { error: "the app creator's personal spend cap for this period is reached", code: 'user_usage_limit_exceeded' } };
  }
  if (reason === 'insufficient_credits') {
    return { status: 402, body: { error: 'insufficient credits — add credits to deploy', code: 'insufficient_credits' } };
  }
  return null;
}
