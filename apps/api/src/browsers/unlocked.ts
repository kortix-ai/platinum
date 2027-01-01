// The unlocked browser (image.ts UNLOCKED_ENV, UNLOCKED_SWITCHES): whether one create gets Chromium's in-VM isolation
// relaxed. The org's grant (config.ts browserUnlockedEnabled: limits.org_overrides[org].browserUnlocked, else
// flags.browser_unlocked, off by default) is the first condition; then the create must hold nothing the in-VM layers
// protect from the pages its client drives: no restricted CDP (and so no sealed profile, which needs it), no saved
// credentials, no profile (its signed-in sessions), and no CAPTCHA solving (its solver's token). A warm pool's fill is
// never unlocked: a claim may add CAPTCHA solving or a viewport to a pooled browser after the fill, so the pool holds
// only browsers every create may take. The guest refuses the switches again for a restricted browser (image.ts
// supervisor), whatever its env says.
//
// The create decides once (unlockInputOf, browserUnlockedFor), and that one answer is the env the guest reads, the
// live-image exclusion (service.ts liveEligible guestSteps) and browsers.unlocked_at on the row. The row is what later
// calls see: the env lives only in the sandbox, and a full profile's load restarts Chromium under the same env, so a
// load-profile into an unlocked browser would put a profile's sessions into a Chromium with site isolation off. It is
// refused (profiles.ts loadProfile, 409 browser_unlocked). Attaching credentials later needs restricted CDP, and manual
// CAPTCHA solving needs captcha at the create, so neither reaches an unlocked browser.
import { browserUnlockedEnabled } from '../config';

export type UnlockInput = {
  restricted: boolean; sealed?: boolean; credentials?: boolean; profile?: boolean; captcha?: boolean; pool?: boolean;
};

/** Why a create of an org with the grant stays locked, or null when it is unlocked. Without the grant: 'not granted'. */
export function unlockRefusal(orgId: string, c: UnlockInput): string | null {
  if (!browserUnlockedEnabled(orgId)) return 'not granted';
  if (c.restricted) return 'restricted CDP';
  if (c.sealed) return 'a sealed profile';
  if (c.credentials) return 'saved credentials';
  if (c.profile) return 'a profile';
  if (c.captcha) return 'CAPTCHA solving';
  if (c.pool) return 'a warm pool fill';
  return null;
}

export const browserUnlockedFor = (orgId: string, c: UnlockInput): boolean => unlockRefusal(orgId, c) === null;

/** What of a create's input the decision reads: the create path and its tests ask with the same mapping. */
export function unlockInputOf(input: {
  cdp_access?: string | null; sealed?: boolean; credentialIds?: readonly string[] | null; profileId?: string | null;
  captcha?: unknown; solve_captchas?: boolean; auto?: unknown; pool?: unknown;
}): UnlockInput {
  return {
    restricted: input.cdp_access === 'restricted', sealed: !!input.sealed, credentials: !!input.credentialIds?.length,
    profile: !!input.profileId, captcha: !!input.captcha || !!input.solve_captchas || !!input.auto, pool: !!input.pool,
  };
}

/** The code load-profile answers for a browser that started unlocked (browsers.unlocked_at). */
export const BROWSER_UNLOCKED = 'browser_unlocked';

