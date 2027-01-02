// The spend gates of a deploy that no request of a person asks for: a push, or a pull request.
import { creditGateBlockReason, type GateBlockReason } from '../billingGate';
import { db } from '../db/client';
import { orgPoolViolation, poolExceededBody } from '../orgPool';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { vmSize } from './size';
import type { AppRow } from './state';
import { olderRuns } from './vms';

export type SpendCode = 'organization_deleted' | 'organization_suspended' | 'usage_limit_exceeded' | 'user_usage_limit_exceeded' | 'insufficient_credits';

type Refusal = { status: 402 | 403 | 410; body: { error: string; code: SpendCode } };
const OF_GATE: Record<GateBlockReason, Refusal> = {
  org_deleted: { status: 410, body: { error: 'this organization has been deleted', code: 'organization_deleted' } },
  org_suspended: { status: 403, body: { error: 'this organization is suspended', code: 'organization_suspended' } },
  insufficient_credits: { status: 402, body: { error: 'insufficient credits — add credits to deploy', code: 'insufficient_credits' } },
};
/** Why the start of a VM that is there would be refused now (api/sandboxes.ts /start), or null. The spending limits are not asked there. */
export async function startRefusal(orgId: string): Promise<Refusal | null> {
  const reason = await creditGateBlockReason(orgId);
  return reason && OF_GATE[reason];
}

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
export async function spendRefusal(orgId: string, by: string | null): Promise<Refusal | null> {
  // tombstone, suspension and the prepaid-credit check in one round trip
  // (allowlist scoping and the internal-org exemption live inside it).
  const reason = await creditGateBlockReason(orgId);
  if (reason === 'org_deleted' || reason === 'org_suspended') return OF_GATE[reason];
  if (isOverLimit(orgId)) {
    return { status: 402, body: { error: 'usage limit reached — raise it under Billing → Limits or wait for the period to reset', code: 'usage_limit_exceeded' } };
  }
  if (by && isUserOverLimit(orgId, by)) {
    return { status: 402, body: { error: "the app creator's personal spend cap for this period is reached", code: 'user_usage_limit_exceeded' } };
  }
  return reason && OF_GATE[reason];
}

/** Why an app cannot be given more VMs now, or null: `more` of them, each of the size of `a`. */
export async function moreVmsRefusal(more: number, a: Pick<AppRow, 'orgId' | 'cpu' | 'ramMb' | 'diskGb'>): Promise<{ body: Record<string, unknown>; status: 409 | 429 } | null> {
  if (more <= 0) return null;
  const older = await olderRuns();
  if (older) return { status: 409, body: { error: 'the platform is being updated, and part of it cannot run an app on several VMs yet; try again in a few minutes', code: 'update_in_progress' } };
  if (older === null) return { status: 409, body: { error: 'this installation cannot run an app on several VMs: its control plane needs a direct connection to its database, not one through a pooler', code: 'several_vms_unsupported' } };
  const size = vmSize({ cpu: a.cpu, ram_mb: a.ramMb, disk_gb: a.diskGb });
  const full = await orgPoolViolation(db, a.orgId, more * size.cpu, more * size.ram_mb, more * size.disk_gb);
  return full && { status: 429, body: poolExceededBody(full) };
}
