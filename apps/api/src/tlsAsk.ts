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
import { customDomainOf, customDomainTlsAllowed, issuedPreviewName, sandboxHostServable } from './sandboxProxy';
import { tlsAsks } from './apps/domainTls';
import { clientIp, directPeer, isInternalIp, isLoopbackIp, noteRateDenial, rateCheck, rateIpKey } from './rateLimit';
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

// ── custom domains for apps ───────────────────────────────────────────────
// Caddy has ONE on-demand ask for all its sites, and a control plane can have
// two kinds of on-demand name: sandbox previews (install-sbx-edge.sh, where
// there is no DNS-01 wildcard) and apps' custom domains (the catch-all
// `https://` site of install-custom-domains.sh). /internal/edge/tls-ask answers for
// both; /internal/apps/tls-ask for custom domains alone.
//
// Only the edge's own ask is answered: from this machine, carrying no
// forwarded-for header. The catch-all site proxies every other request to this
// same process from loopback too, so the peer address alone would let anyone
// ask through it; a request Caddy forwards carries the client in
// X-Forwarded-For (a spoofed one is only ever appended to). The peer is the TCP
// address server.ts stamps (x-pt-peer-ip, stripped from what the client sent);
// a request without it is refused.

async function answerEdge(c: Context, allowed: (domain: string) => Promise<boolean>): Promise<Response> {
  if (!isLoopbackIp(directPeer(c.req.raw.headers))) return c.text('forbidden', 403);
  try { return (await allowed(c.req.query('domain') ?? '')) ? c.text('ok') : c.text('no', 403); }
  // Nothing was looked up (busy, or no database): anything but a 2xx issues no certificate.
  catch (e: any) { return c.text(`unavailable: ${e?.message ?? e}`, 503, { 'retry-after': '2' }); }
}

/** A verified custom domain of a live app in an org with apps on. */
export const appsTlsAsk = (c: Context): Promise<Response> => answerEdge(c, customDomainTlsAllowed);
/**
 * That, or a preview hostname of ours: what tlsAsk says yes to, of the shapes we
 * hand out. tlsAsk itself answers for sites that name their hosts and stays as it
 * was; this one stands behind a site that takes any name.
 * Both look in the database a few names at a time.
 */
export const edgeTlsAsk = (c: Context): Promise<Response> =>
  answerEdge(c, (d) => customDomainOf(d) ? customDomainTlsAllowed(d) : tlsAsks.run(async () => issuedPreviewName(d) && sandboxHostServable(d)));
