// Vendor-agnostic auth for the compat layer.
//
// Every supported SDK presents a Platinum `pt_live_…` key, just under a
// different header/query convention than our native `Authorization: Bearer`.
// We extract the raw token per the vendor's convention and hand it to the
// EXISTING verifier (auth.ts::authenticate) — no new trust path, no new key
// format. A `pt_live_` key minted in the dashboard is all a user ever needs.

import { authenticate, type AuthCtx } from '../../auth';

export type CompatVendor = 'e2b' | 'daytona';

// Pull the credential a given vendor's SDK sends.
//   e2b     — `X-API-KEY: e2b_…` (its native header); also accepts Bearer.
//   daytona — `Authorization: Bearer <key>` (its native header).
// Both fall back to the other's convention so a user who sets the "wrong" env
// var still authenticates instead of getting a baffling 401.
export function extractCompatToken(req: Request, vendor: CompatVendor): string | undefined {
  const header = (k: string) => req.headers.get(k)?.trim() || undefined;
  const bearer = (() => {
    const a = header('authorization');
    return a?.startsWith('Bearer ') ? a.substring(7).trim() : undefined;
  })();

  if (vendor === 'e2b') {
    return header('x-api-key') ?? bearer;
  }
  // daytona
  return bearer ?? header('x-api-key');
}

// Resolve a vendor request to a Platinum AuthCtx, or null (=> 401). Reuses the
// full pt_live_ verification (hash, revocation, expiry, org-role) unchanged.
export async function authenticateCompat(req: Request, vendor: CompatVendor): Promise<AuthCtx | null> {
  const token = extractCompatToken(req, vendor);
  if (!token) return null;
  return authenticate(token);
}
