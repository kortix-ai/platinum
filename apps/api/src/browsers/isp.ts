// The browsers side of ISP mode (ispPool.ts): a create with proxy {type: "isp"} holds a static
// IP before anything exists, and gives back what it held when it does not become a browser.
// browsers/service.ts and browsers/profiles.ts call these one-liners; the rules live in ispPool.ts.

import { BrowserError } from './service';
import type { ResolvedProxy } from './proxy';
import { residentialProxyEnabled, residentialProxyPaidFor } from '../residentialGrants';
import {
  claimIspIp, IspRefusal, openIspClaim, profileIspView, releaseBrowserIsp, releaseIspClaim, releaseProfileIsp,
  type IspReleaseReason,
} from '../ispPool';
import { configuredIspProviders } from '../residentialProxy';

type IspProxy = Extract<ResolvedProxy, { type: 'isp' }>;

const asBrowserError = (e: unknown): unknown =>
  e instanceof IspRefusal ? new BrowserError(e.status, e.code, e.message, e.retryAfterS) : e;

/**
 * Hold the browser's static IP, before any row or sandbox exists, and put it on `proxy` (its
 * ip, for reads, and its claim, for the sandbox's reserved metadata). A profile reuses its own
 * IP; a browser without one gets one for its own life.
 *
 * Refused before anything is held: 400 isp_unavailable when the deployment has no ISP provider
 * or the residential channel it rides is off (flags.residential_proxy_enabled), 402
 * isp_requires_payment for an org the residential proxy would refuse, 409 isp_country_mismatch,
 * 409 isp_claim_limit (the org's open claims in the country), 503 isp_pool_exhausted.
 */
export async function holdIspIp(orgId: string, proxy: IspProxy, profileId: string | null, browserId: string): Promise<void> {
  if (!configuredIspProviders().length || !residentialProxyEnabled()) {
    throw new BrowserError(400, 'isp_unavailable', 'ISP IPs are not available on this deployment');
  }
  if (!await residentialProxyPaidFor(orgId)) {
    throw new BrowserError(402, 'isp_requires_payment',
      'static ISP IPs are available once your organization has bought credits; trial and promotional credit do not count. Buy credits on the billing page, then try again');
  }
  try {
    const held = await claimIspIp({ orgId, country: proxy.country, profileId, browserId });
    proxy.ip = held.ip;
    proxy.claim = { id: held.claimId, fresh: held.fresh };
  } catch (e) { throw asBrowserError(e); }
}

/**
 * The create did not become a browser (its row lost an idempotency race or failed to insert, or
 * the sandbox create refused it before any sandbox existed): give back what it held. A browser's
 * own claim always; a profile's claim only when this create made it and no other create picked
 * it up nor any host was granted it, so a second create of the same profile running at once
 * keeps the IP it is already using. A claim given back before any grant leaves the pool row as
 * it was: no cooldown, no charge (ispPool.ts releaseIspClaim).
 */
export async function letGoIspIp(proxy: ResolvedProxy | null, profileId: string | null): Promise<void> {
  if (proxy?.type !== 'isp' || !proxy.claim) return;
  if (profileId && !proxy.claim.fresh) return;
  await releaseIspClaim(proxy.claim.id, 'create_refused', { onlyIfUnused: !!profileId })
    .catch((e) => console.warn(`[isp] could not give back claim ${proxy.claim!.id}: ${(e as Error)?.message ?? e}`));
}

/** A browser is gone (deleted, or failed and cleaned): its own IP goes back. A profile's stays the profile's. */
export async function releaseForBrowser(row: { id: string; orgId: string; proxy: { type?: string } | null }, reason: IspReleaseReason): Promise<void> {
  if (row.proxy?.type !== 'isp') return;
  await releaseBrowserIsp(row.orgId, row.id, reason)
    .catch((e) => console.warn(`[isp] could not release the IP of browser ${row.id} (the sweep will): ${(e as Error)?.message ?? e}`));
}

/** A profile is gone: its IP goes back (the idle sweep releases it if this fails). */
export async function releaseForProfile(orgId: string, profileId: string): Promise<void> {
  await releaseProfileIsp(orgId, profileId, 'profile_deleted')
    .catch((e) => console.warn(`[isp] could not release the IP of profile ${profileId} (the sweep will): ${(e as Error)?.message ?? e}`));
}

/** The owner gives a profile's IP back early. Idempotent: a profile with none answers released: false. */
export async function releaseProfileIp(orgId: string, profileId: string): Promise<{ profile_id: string; released: boolean; ip: string | null }> {
  const held = await openIspClaim(orgId, { profileId });
  const gone = held ? await releaseIspClaim(held.claimId, 'owner') : null;
  return { profile_id: profileId, released: !!gone, ip: gone?.ip ?? null };
}

/** The profile's IP as a read shows it, or null. */
export const profileIsp = (orgId: string, profileId: string) => profileIspView(orgId, profileId);
