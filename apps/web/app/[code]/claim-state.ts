// What the claim page shows, decided apart from the page so a test can pin it
// (test/claim-state.test.ts). claim-client.tsx renders the step.
//
// A signed-in, verified visitor who already claimed the offer sees "Already
// claimed." straight away, not a Claim button: that button could only answer
// 409 (2026-11-07, a hackathon guest pressed it again after claiming). The
// server's claim-status read applies the same rule as the refusal: this link,
// the other printed link of the offer, another workspace, or another account
// on the same inbox.

export type ClaimStatus = {
  claimed: boolean;
  on_this_org: boolean;
  expires_at: string | null;
  expired: boolean;
};

export type Step =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'unverified'; email: string }
  | { kind: 'ready'; email: string }
  | { kind: 'claimed'; creditUsd: number; expiresAt: string | null }
  | { kind: 'refused'; title: string; body: string; dashboard?: boolean; useBy?: string | null };

/** The one "already claimed" answer, before the click (status read) and after it (409). */
export function alreadyClaimed(useBy: string | null = null): Step {
  return {
    kind: 'refused',
    title: 'Already claimed.',
    body: 'This offer is one per person, and it is already on your account, your organization or your email address.',
    dashboard: true,
    useBy,
  };
}

/**
 * The step for a signed-in visitor. `status` is null when it was not read or
 * the read failed: the button shows, and the server still refuses a repeat.
 * "Use it by" shows only for credit on THIS workspace that has not expired.
 */
export function signedInStep(email: string, verified: boolean, status: ClaimStatus | null, now = Date.now()): Step {
  if (!verified) return { kind: 'unverified', email };
  if (status?.claimed !== true) return { kind: 'ready', email };
  const exp = status.expires_at ? Date.parse(status.expires_at) : NaN;
  const live = status.on_this_org && !status.expired && exp > now;
  return alreadyClaimed(live ? status.expires_at : null);
}

/** GET /v1/billing/promotions/:code/claim-status, or null on any failure. */
export async function readClaimStatus(code: string): Promise<ClaimStatus | null> {
  try {
    const r = await fetch(`/v1/billing/promotions/${encodeURIComponent(code)}/claim-status`, {
      credentials: 'include', cache: 'no-store',
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j && typeof j.claimed === 'boolean' ? (j as ClaimStatus) : null;
  } catch {
    return null;
  }
}
