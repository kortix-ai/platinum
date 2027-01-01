// Shared gate for the two host-install endpoints (`/install.sh` and
// `/install/source.tar.gz`).
//
// Both hand a fresh bare-metal box everything it needs to join the cluster,
// which includes fleet-wide operator secrets: the S3 access/secret pair, the
// shared vsock-rpc token, and (when PT_MIGRATE_SSH_KEY_B64 is set) the cluster
// migration SSH private key. They are therefore NOT public assets, and the
// check lives here — in one function — so the two endpoints can never drift
// apart again. `/install.sh` shipped ungated while `/install/source.tar.gz`
// was gated; the gated bundle bought nothing, because the ungated script had
// already handed the secrets over.
//
// Semantics deliberately match auth.ts authenticate()'s htok_ branch, with one
// difference: reading the installer must NOT consume the token. Marking it used
// is /internal/hosts/register's job — an operator downloads the script and the
// bundle before the host ever registers, so a consume-on-download gate would
// break the install on its second HTTP request.
import { db } from './db/client';
import { hostBootstrapTokens } from './db/schema';
import { eq } from 'drizzle-orm';
import { sha256Hex } from './crypto';

// One message for invalid / expired / already-used. Distinguishing them tells
// an unauthenticated caller which of their guesses hit a real row.
export const BOOTSTRAP_DENIED = 'forbidden: valid host bootstrap token required';

/**
 * Read the bootstrap token off a request. `Authorization: Bearer htok_…` is the
 * documented form; `?token=` is accepted because URLs are the only practical
 * channel for some cloud-init/user_data paths. Callers should prefer the header
 * — query strings land in Cloudflare, Caddy and access logs.
 */
export function readBootstrapToken(c: {
  req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined };
}): string {
  const auth = c.req.header('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (m?.[1]) return m[1].trim();
  return c.req.query('token') ?? '';
}

// Shape of a real bootstrap token, checked BEFORE we hash or query. Both mint
// sites produce `htok_` + 16 chars of the base32 alphabet — cluster.ts's b32(16)
// and providers.ts's randomB32(16) — and ulid()-derived ids are Crockford base32,
// so every token this system has ever issued is `htok_` + alphanumerics. The
// bounds are deliberately generous (8..128) so a future widening of the secret
// doesn't silently start rejecting live tokens; the point is only to reject
// junk without paying for it.
//
// Why it matters: /install.sh is unauthenticated by nature — the token IS the
// authentication — so anything reaching it is attacker-controlled. Pre-fix the
// route did zero database work; the gate necessarily adds a lookup, and this
// keeps a flood of garbage from turning into a flood of queries (and from
// hashing an arbitrarily long attacker-supplied string). A flood of
// correctly-shaped tokens still costs one indexed lookup each, which is exactly
// what any bogus `pt_live_` bearer against /v1/* already costs — that shared
// surface is bounded by preAuthGate (rateLimit.ts), not here.
const TOKEN_SHAPE = /^htok_[A-Za-z0-9]{8,128}$/;

/**
 * True when `token` is a live, unused, unexpired host bootstrap token.
 * Side-effect free — does not mark the token used.
 */
export async function isValidBootstrapToken(token: string): Promise<boolean> {
  if (!TOKEN_SHAPE.test(token)) return false;
  const tokenHash = await sha256Hex(token);
  const [row] = await db.select().from(hostBootstrapTokens)
    .where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return false;
  return true;
}

/**
 * The region a bootstrap token was minted for, or null (unknown token, or
 * minted without one). Side-effect free, like isValidBootstrapToken.
 */
export async function bootstrapTokenRegion(token: string): Promise<string | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  const [row] = await db.select({ region: hostBootstrapTokens.region }).from(hostBootstrapTokens)
    .where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
  return row?.region?.trim() || null;
}

/**
 * Gate an install endpoint. Returns null when the caller is authorized, or the
 * 403 body to return when they are not.
 *
 * Call this BEFORE reading any secret from process.env. Failing first is not
 * cosmetic: /install.sh's pre-fix body also performed an outbound fetch to
 * api.ipify.org and echoed the CP's public IP into the response, both of which
 * an unauthenticated caller could trigger at will.
 */
export async function denyUnlessBootstrapped(c: {
  req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined };
}): Promise<string | null> {
  const token = readBootstrapToken(c);
  return (await isValidBootstrapToken(token)) ? null : BOOTSTRAP_DENIED;
}
