// Which org a custom domain's certificate would be for: the database half of
// the TLS edge's ask (tlsAsk.ts), made safe to put behind a handshake.
//
// The custom-domain site takes any name in a TLS hello, and Caddy asks about
// each one it holds no certificate for. So anyone can make it ask, about as
// many names as they like. Here that costs the database one query per name at a
// time, MAX_QUERIES at once in all, and none for a name refused moments ago.
// A yes is never remembered: a deleted domain stops earning certificates at once.
import { makeTurnstile } from '../turnstile';
import { readDomains } from './domainReads';

/** How long a "no" stands without asking again. A verify in this process ends it at once (forgetTlsRefusal). */
export const REFUSAL_TTL_MS = 10_000;
export const MAX_REFUSALS = 10_000;
/** Queries running at once, and names waiting for a turn, before an ask is turned away. */
export const MAX_QUERIES = 2;
export const MAX_WAITING = 64;
/** Every TLS ask's look at the database goes through here (TurnstileBusy when it gets no turn). */
export const tlsAsks = makeTurnstile({ atOnce: MAX_QUERIES, waiting: MAX_WAITING, waitMs: 1000 });

const refused = new Map<string, number>();
const asking = new Map<string, Promise<string | null>>();

/** The org whose live app holds this hostname, verified or active; null when none does. */
export async function tlsOrgOf(hostname: string): Promise<string | null> {
  if ((refused.get(hostname) ?? 0) > Date.now()) return null;
  const same = asking.get(hostname);
  if (same) return same;
  const ask = tlsAsks.run(() => orgHolding(hostname));
  asking.set(hostname, ask);
  try {
    const org = await ask;
    // Not when forgetTlsRefusal came meanwhile: this answer may predate the verify.
    if (org === null && asking.get(hostname) === ask) refuse(hostname);
    return org;
  } finally { if (asking.get(hostname) === ask) asking.delete(hostname); }
}

/** The hostname may have an answer now: a domain was verified, or deleted. */
export function forgetTlsRefusal(hostname: string): void {
  refused.delete(hostname);
  asking.delete(hostname);
}

export const __tlsAskStateForTests = () => ({ refused: refused.size, asking: asking.size, ...tlsAsks.state() });

function refuse(hostname: string): void {
  refused.delete(hostname);
  refused.set(hostname, Date.now() + REFUSAL_TTL_MS);
  if (refused.size > MAX_REFUSALS) refused.delete(refused.keys().next().value!);
}

async function orgHolding(hostname: string): Promise<string | null> {
  const rows = await readDomains((tx) => tx`
    SELECT a.org_id FROM app_custom_domains cd
      JOIN apps a ON a.id = cd.app_id AND a.org_id = cd.org_id AND a.deleted_at IS NULL
      -- As the route needs it (sandboxProxy.ts readCustomDomainRoute): a stopped VM still counts, a deleted one does not, a static site has none.
      LEFT JOIN sandboxes s ON s.id = a.current_sandbox_id AND s.deleted_at IS NULL
      LEFT JOIN app_deployments d ON d.id = a.current_deployment_id
     WHERE cd.hostname = ${hostname} AND cd.status IN ('verified', 'active')
       AND (s.id IS NOT NULL OR (a.current_sandbox_id IS NULL AND d.site_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM org_tombstones ot WHERE ot.org_id = a.org_id)))
     LIMIT 1`);
  return rows[0]?.org_id ?? null;
}
