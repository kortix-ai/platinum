// Live re-validation of the AuthCtx carried inside an envd access token.
//
// The minted token (accessToken.ts) embeds the AuthCtx captured at mint time and
// stays cryptographically valid for its whole TTL (PT_COMPAT_TOKEN_TTL_MS,
// default 15 min). That window must NOT outlive the api key it was minted from:
// a key revoked or expired mid-session has to stop working immediately, not at
// token expiry. So every envd request re-checks the underlying api-key row
// against the live DB here. This lives in its own module (not accessToken.ts) so
// the token mint/verify stays DB-free and remains a pure unit test.

import { db } from '../../db/client';
import { apiKeys } from '../../db/schema';
import { eq } from 'drizzle-orm';
import type { AuthCtx } from '../../auth';

// Mirror of the api-key acceptance test in auth.ts (authenticate()): a row is
// valid only if it exists, is not revoked, and has not expired. A NULL
// expiresAt means the key never expires (every legacy key).
export function envdAuthRowValid(
  row: { revokedAt: Date | null; expiresAt: Date | null } | null,
  now: number,
): boolean {
  if (!row) return false;
  if (row.revokedAt) return false;
  if (row.expiresAt && row.expiresAt.getTime() <= now) return false;
  return true;
}

// Re-validate an envd token's embedded AuthCtx against the live api-key table.
//   - apiKeyId == null    → ADMIN_TOKEN or a better-auth session (auth.ts sets
//                           apiKeyId: null for both). No api-key row backs it, so
//                           there is nothing to revoke here; accept.
//   - `bootstrap:<id>`    → a single-use host bootstrap token (auth.ts). Those
//                           are one-shot, short-lived credentials that must NOT
//                           keep a long-lived envd channel alive; reject.
//   - otherwise           → look up the api-key row and apply envdAuthRowValid.
export async function revalidateEnvdAuth(auth: AuthCtx): Promise<boolean> {
  if (auth.apiKeyId == null) return true;
  if (auth.apiKeyId.startsWith('bootstrap:')) return false;
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, auth.apiKeyId)).limit(1);
  return envdAuthRowValid(row ?? null, Date.now());
}
