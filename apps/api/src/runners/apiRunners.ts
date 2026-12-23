// Runners as compute: the guards and caps of an API runner VM, a sandbox
// created through POST /v1/sandboxes with `runner` (metadata runner=api)
// rather than by the GitHub controller. It is an ordinary sandbox of the org,
// so every sandbox cap applies (pool limits, overSpecCap, the credit gate);
// on top of those:
//
//   caps      apiRunnerAdmission: live API runner VMs per org, in every
//             region it may use (runnerPeers.ts), and vCPUs per VM (config.ts
//             apiRunnerCaps: 2 and 4 for a self-serve org, raised per org or
//             tier).
//   pool      apiRunnerPool: runners.host_pool with fallback to the general
//             fleet for every paying org, no per-org pool grant needed; a
//             restricted (free) org gets the general fleet.
//   guards    the runner guard (abuse.ts, apiAbuse.ts) and the egress check
//             (egressFlows.ts, abuseResponse.ts) treat an API runner VM like
//             a GitHub one; stopping one deletes the sandbox (deleteApiRunner).
//   allowance free monthly minutes as a credit (allowance.ts).
//
// The tag is the sandbox's own metadata, written with its row at create, so
// every guard sees it from the first heartbeat on.

import { sql } from '../db/client';
import { apiRunnerCaps, cfgString, K, orgMayUsePool, orgTierName } from '../config';
import { normalizePool } from '../hostPools';
import type { AuthCtx } from '../auth';
import { LIVE_STATES } from './vm';
import { runnerPoolFallback } from './image';
import type { RunnerCounts } from './runnerPeers';

export const API_RUNNER_KEY = 'runner';
export const API_RUNNER_VALUE = 'api';
/** The metadata an API runner VM carries. */
export const API_RUNNER_METADATA: Readonly<Record<string, string>> = { [API_RUNNER_KEY]: API_RUNNER_VALUE };

export function isApiRunnerMetadata(md: unknown): boolean {
  return !!md && typeof md === 'object' && (md as Record<string, unknown>)[API_RUNNER_KEY] === API_RUNNER_VALUE;
}

/** The same test as abuseResponse.ts restrictedOrg (the free tier: never deposited); kept here so this module imports nothing of the guard. */
const restricted = (orgId: string) => { const t = orgTierName(orgId); return t === null || t === 'free'; };

// ── caps ───────────────────────────────────────────────────────────────────

export type Refusal = { status: 403 | 429; code: string; error: string; cap: number };

/** Live API runner VMs of the org in this region: not deleted and not failed to start. */
export async function liveApiRunners(orgId: string): Promise<number> {
  return (await regionRunnerCounts(orgId)).api;
}

/**
 * The org's live runner VMs in this region: its API runners, and those plus
 * its GitHub runner VMs (runner_vms in a live state), which orgMaxRunners caps
 * together. A VM whose sandbox is deleted holds no slot, though its row is
 * reaping until GitHub confirms its runner is gone. One read, so the two
 * counts are of the same moment.
 *
 * The API runner count states sandboxes_live_api_runner_idx's predicate with
 * the key and value as SQL literals (API_RUNNER_KEY/VALUE; a parameter can
 * never match a partial index), so it reads the org's live API runners only,
 * not every live sandbox of the org and its TOASTed metadata.
 */
export async function regionRunnerCounts(orgId: string): Promise<RunnerCounts> {
  const [r] = await sql<Array<{ api: number; vms: number }>>`
    SELECT (SELECT count(*) FROM sandboxes s
             WHERE s.org_id = ${orgId}
               AND s.deleted_at IS NULL AND s.state NOT IN ('deleted', 'failed-start') AND (s.metadata->>'runner') = 'api')::int AS api,
           (SELECT count(*) FROM runner_vms v WHERE v.org_id = ${orgId} AND v.state = ANY(${[...LIVE_STATES]})
             AND NOT (v.state = 'reaping' AND EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = v.sandbox_id AND s.deleted_at IS NOT NULL)))::int AS vms`;
  const api = r?.api ?? 0;
  return { api, all: api + (r?.vms ?? 0) };
}

/**
 * Why this org may not create an API runner VM of `vcpu` now, or null when
 * it may. Admins (an operator's token) are not capped. `elsewhere` is the
 * org's live API runners in its other regions (runnerPeers.ts): the cap is
 * the org's, not each region's. The count is read, not reserved: creates
 * racing for the last slot can all pass it, and apiRunner.ts
 * overCapAfterCreate counts again once each VM's row exists.
 */
export async function apiRunnerAdmission(orgId: string, vcpu: number, isAdmin = false, elsewhere = 0): Promise<Refusal | null> {
  if (isAdmin) return null;
  const caps = apiRunnerCaps(orgId);
  if (vcpu > caps.maxVcpu) {
    return { status: 403, code: 'runner_size_over_cap', cap: caps.maxVcpu,
      error: `a runner of ${vcpu} vCPUs is over this organization's runner limit (${caps.maxVcpu} vCPUs); ask support to raise it` };
  }
  const live = await liveApiRunners(orgId) + elsewhere;
  if (live >= caps.maxConcurrent) {
    return { status: 429, code: 'runner_limit_reached', cap: caps.maxConcurrent,
      error: `this organization has ${live} live runners, its limit is ${caps.maxConcurrent}; finish or delete one, or ask support to raise it` };
  }
  return null;
}

// ── pool ───────────────────────────────────────────────────────────────────

/**
 * The pool an API runner create asks for: runners.host_pool for every paying
 * org (no per-org grant), spilling onto the general fleet only while
 * runners.host_pool_fallback is on, as a GitHub runner VM's create does
 * (image.ts runnerPoolFallback); null (the general fleet) for a restricted
 * org or when no runner pool is set.
 */
export function apiRunnerPool(orgId: string): { pool: string; pool_fallback: 'any' | 'none' } | null {
  const pool = normalizePool(cfgString(K.RUNNERS_HOST_POOL));
  if (!pool || restricted(orgId)) return null;
  return { pool, pool_fallback: runnerPoolFallback() };
}

/**
 * Whether a runner create of this org may name `pool`: what orgMayUsePool
 * allows, and the runner pool for a paying org. The create route asks this
 * in place of orgMayUsePool for a runner create only.
 */
export function apiRunnerMayUsePool(orgId: string, pool: string | null | undefined): boolean {
  if (orgMayUsePool(orgId, pool)) return true;
  return !!pool && apiRunnerPool(orgId)?.pool === normalizePool(pool);
}

// ── stopping one ───────────────────────────────────────────────────────────

/** The org itself, for its owner: never an operator's powers. */
const orgAuth = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] });

export type ApiRunnerDeleter = (orgId: string, sandboxId: string, why: string) => Promise<boolean>;

/**
 * Delete through the sandbox route, as the org (a delete without
 * /runner/finish discards the VM's cache forks). True once it is gone. The
 * route is loaded when first used: this module stays light for the guards.
 */
const routeDeleter: ApiRunnerDeleter = async (orgId, sandboxId, why) => {
  const { internalRequest } = await import('../compat/core/dispatch');
  try {
    // DESTROY(api-runner-stop): an API runner VM (backups forced off), stopped for abuse, suspension or its job limit.
    const r = await internalRequest<any>(orgAuth(orgId), 'DELETE', `/${sandboxId}`);
    if (r.status >= 400 && r.status !== 404) {
      console.warn(`[runners] api runner ${sandboxId} (${orgId}) delete refused (${why}): ${r.status} ${r.body?.code ?? ''}`);
      return false;
    }
    console.warn(`[runners] api runner ${sandboxId} (${orgId}) deleted: ${why}`);
    return true;
  } catch (e: any) {
    console.warn(`[runners] api runner ${sandboxId} (${orgId}) delete failed (${why}): ${e?.message ?? e}`);
    return false;
  }
};

let deleter: ApiRunnerDeleter = routeDeleter;
/** Tests: record deletes instead of making them (null restores the route). */
export const setApiRunnerDeleter = (fn: ApiRunnerDeleter | null) => { deleter = fn ?? routeDeleter; };

export const deleteApiRunner: ApiRunnerDeleter = (orgId, sandboxId, why) => deleter(orgId, sandboxId, why.slice(0, 500));

/**
 * An API runner VM as the abuse flags and notices name one (abuseResponse.ts
 * AbuseVm): repo 'api', label its size. Null when the sandbox is not a live
 * API runner VM.
 */
export async function apiRunnerVm(sandboxId: string): Promise<{ sandbox_id: string; org_id: string; repo: string; repo_id: null; label: string; job_id: null; api: true } | null> {
  const [r] = await sql<Array<{ id: string; org_id: string; cpu: number }>>`
    SELECT s.id, s.org_id, s.cpu FROM sandboxes s
     WHERE s.id = ${sandboxId} AND s.deleted_at IS NULL AND s.metadata->>${API_RUNNER_KEY} = ${API_RUNNER_VALUE}`;
  return r ? apiAbuseVm(r.id, r.org_id, r.cpu) : null;
}

export const apiAbuseVm = (sandboxId: string, orgId: string, cpu: number | null) =>
  ({ sandbox_id: sandboxId, org_id: orgId, repo: 'api', repo_id: null, label: `api-${cpu ?? '?'}vcpu`, job_id: null, api: true as const });
