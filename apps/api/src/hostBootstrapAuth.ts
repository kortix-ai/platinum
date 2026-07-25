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

/**
 * True when `token` is a live, unused, unexpired host bootstrap token.
 * Side-effect free — does not mark the token used.
 */
export async function isValidBootstrapToken(token: string): Promise<boolean> {
  if (!token.startsWith('htok_')) return false;
  const tokenHash = await sha256Hex(token);
  const [row] = await db.select().from(hostBootstrapTokens)
    .where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return false;
  return true;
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
