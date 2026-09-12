// CADDY ASKS BEFORE IT ISSUES A CERTIFICATE. The sandbox edge (*.<PT_SBX_DOMAIN>)
// terminates TLS with on-demand issuance: a certificate per preview hostname,
// obtained on the first handshake. Caddy will only do that for a hostname this
// endpoint says yes to — otherwise anyone who can point a name at us could
// burn Let's Encrypt's quota, or hold a certificate for a hostname of ours.
//
// Yes means: the host parses as a preview hostname (<port>-<shortid>[.<region>]
// .<domain>) AND a sandbox with that id exists. The row's state does not
// matter — a stopped sandbox's URL should still get a certificate so the 503
// from the proxy is itself served over TLS. Unauthenticated by design: Caddy
// calls it on loopback, and the answer leaks nothing but "such an id exists".
import type { Context } from 'hono';
import { sandboxHostServable } from './sandboxProxy';

// One check, in sandboxProxy, so the grammar cannot drift from the proxy's own
// (a second copy here survived mutation — it was never the one deciding).
export async function tlsAsk(c: Context): Promise<Response> {
  return (await sandboxHostServable(c.req.query('domain') ?? '')) ? c.text('ok') : c.text('no', 403);
}
