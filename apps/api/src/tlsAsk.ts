// CADDY ASKS BEFORE IT ISSUES A CERTIFICATE. The sandbox edge (*.<PT_SBX_DOMAIN>)
// terminates TLS with on-demand issuance: a certificate per preview hostname,
// obtained on the first handshake. Caddy will only do that for a hostname this
// endpoint says yes to — otherwise anyone who can point a name at us could
// burn Let's Encrypt's quota, or hold a certificate for a hostname of ours.
//
// Yes means: the host parses as a preview hostname (<port>-<shortid>[.<region>]
// .<domain>), a sandbox with that id exists, and it exposes that port. The row's
// state does not matter — a stopped sandbox's URL should still get a certificate
// so the 503 from the proxy is itself served over TLS. Unauthenticated by
// design, and the answer leaks nothing but "such an id exists".
//
// WHO ASKS. Caddy, from our own network: loopback on a hosted CP
// (infra/caddy/install-sbx-edge.sh asks http://127.0.0.1:3000) or the compose
// network (infra/compose/Caddyfile asks http://server:3000), with no forwarded
// headers, so clientIp is its own internal address. Those asks are never
// limited: one shared bucket there would let anyone sending random SNIs through
// Caddy starve the real ones. But /internal/* is routed from the internet too,
// and each ask is an uncached three-table join, so every other caller gets a
// per-IP bucket.
import type { Context } from 'hono';
import { sandboxHostServable } from './sandboxProxy';
import { clientIp, isInternalIp, noteRateDenial, rateCheck, rateIpKey } from './rateLimit';
import { brakeShed, spreadRetryAfterSeconds } from './sheddingBrake';

/** Per-IP allowance for a caller that is not on our own network. */
export const TLS_ASK_RATE = Object.freeze({ ratePerS: 5, burst: 50 });

// One check, in sandboxProxy, so the grammar cannot drift from the proxy's own
// (a second copy here survived mutation — it was never the one deciding).
export async function tlsAsk(c: Context): Promise<Response> {
  const ip = clientIp(c.req.raw.headers);
  if (!isInternalIp(ip)) {
    const d = rateCheck(`tlsask:${rateIpKey(ip)}`, TLS_ASK_RATE.ratePerS, TLS_ASK_RATE.burst);
    if (!d.ok) {
      noteRateDenial('tls_ask_ip');
      // Braked like every refusal decided from an in-memory bucket.
      await brakeShed('ratelimit');
      return c.text('rate limited', 429, { 'retry-after': String(spreadRetryAfterSeconds(d.retryAfterS)) });
    }
  }
  return (await sandboxHostServable(c.req.query('domain') ?? '')) ? c.text('ok') : c.text('no', 403);
}
