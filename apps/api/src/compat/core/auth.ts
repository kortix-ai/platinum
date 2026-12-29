// Vendor-agnostic auth for the compat layer.
//
// Every supported SDK presents a Platinum `pt_live_…` key, just under a
// different header/query convention than our native `Authorization: Bearer`.
// We extract the raw token per the vendor's convention and hand it to the
// EXISTING verifier (auth.ts::authenticate) — no new trust path, no new key
// format. A `pt_live_` key minted in the dashboard is all a user ever needs.

import { adminIpAllowedFor } from '../../adminGate';
import { authenticate, type AuthCtx } from '../../auth';
import { boundApp } from '../../appScope';

type CompatVendor = 'e2b' | 'daytona';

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
//
// Overload is NOT swallowed here: authenticate() throws AuthOverloadedError when
// the auth concurrency lane is saturated, and that must propagate so the vendor
// router answers 503 (retryable) instead of 401 (which would make an SDK discard
// a perfectly good key mid-incident).
export async function authenticateCompat(req: Request, vendor: CompatVendor): Promise<AuthCtx | null> {
  const token = extractCompatToken(req, vendor);
  if (!token) return null;
  return authenticateCompatToken(req, token);
}

// The rules every compat surface applies once it has the raw token, whatever
// header the vendor's SDK carried it in (the browser vendors read their own
// headers: compat/browsers/core/vendorApp.ts vendorToken).
export async function authenticateCompatToken(req: Request, token: string): Promise<AuthCtx | null> {
  const auth = await authenticate(token);
  // Machine credentials are confined to their own agent endpoints and never
  // legitimately appear on this surface. Denied here, at the resolver every
  // compat entry point shares, rather than in each router.
  if (auth?.role === 'host' || auth?.role === 'cache') return null;
  // A key bound to an app is held to a list of /v1 routes (appScope.ts), and these surfaces have no app.
  if (auth && boundApp(auth.scopes)) return null;
  // PT_ADMIN_IP_ALLOWLIST holds an admin credential here too (adminGate.ts).
  if (auth?.role === 'admin' && !adminIpAllowedFor(req.headers, new URL(req.url).pathname)) return null;
  return auth;
}
