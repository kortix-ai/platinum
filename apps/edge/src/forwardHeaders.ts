// The header contract between the edge and a guest app.
//
// WHY THIS IS ITS OWN MODULE
// This used to be four inline `fwHeaders.set(...)` lines in the middle of the
// request handler, which meant nothing could test it — and one of them was
// wrong for as long as the edge has existed: `x-forwarded-proto` was hardcoded
// to `'http'`, describing the LAST HOP (CP → edge: plain HTTP on :80, or TLS on
// EDGE_CP_TLS_PORT with flags.edge_tls, cpTls.ts) rather than the request the user made. Every preview URL is
// served over HTTPS via Caddy, so every guest app on the fleet was told its
// HTTPS request was plain HTTP.
//
// That is invisible from inside: the request succeeds, and the app simply builds
// an `http://` OAuth callback, or redirect-loops because it forces HTTPS, or
// drops a `Secure` cookie. It looks like the app's bug. It was ours, and it
// survived because the value was a literal in a code path with no unit test —
// measured on prod 2026-08-04 by putting a byte-exact echo server behind a real
// preview URL and reading what actually arrived.
//
// So the contract now lives in one pure function with the properties pinned in
// forwardHeaders.test.ts. Anything that changes what a guest sees has to change
// a test that says why.

import { stripPlatformCookies } from './platformCookies';

export type ForwardTarget = { port: number; shortId: string };

// Headers the platform uses between its OWN hops (CP → host edge, and the raw
// TCP ingress) that a guest app must never see. The route hint is the sharp one:
// it carries a workload's internal IP, org id and exposure map, and a valid HMAC
// over all of it — a copy a guest could read here is a signed credential, not
// just metadata. x-pt-peer-ip is the real-client stamp the CP trusts; x-pt-tcp
// /-client/-dst drive the raw-TCP tunnel; x-pt-token/-preview-token are the
// preview credential that authorised THIS request. All of ours share the
// `x-pt-` prefix, so stripping the prefix covers every one, present and future.
// The Daytona-compat preview token is the one credential of ours that does not
// wear the prefix (it mimics the Daytona SDK's header), so it is named.
//
// x-forwarded-* is deliberately NOT internal: it is the contract a guest reads
// to learn the public scheme/host/client, set explicitly below.
//
// The one exception to the prefix: the headers on Platinum's own WEBHOOK
// deliveries (apps/api/src/webhookEmitter.ts, documented in docs/webhooks.md).
// They are not hop headers. The control plane sends them as an ordinary client
// of the public preview URL, to a receiver the user runs in a sandbox, and that
// receiver needs x-pt-signature to verify the body. With the prefix stripped
// (2026-10-20 to 2026-11-16) every webhook receiver hosted on Platinum got the
// body with no signature, event or delivery id. No hop of ours uses these four
// names. A client can send them too, and that forges nothing: the signature is
// an HMAC over the body under the hook's secret, which only the receiver checks.
const INTERNAL_HEADER_EXACT = new Set(['x-daytona-preview-token']);
export const WEBHOOK_DELIVERY_HEADERS: ReadonlySet<string> = new Set([
  'x-pt-event', 'x-pt-delivery-webhook-id', 'x-pt-delivery-id', 'x-pt-signature',
]);
export function isInternalEdgeHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (WEBHOOK_DELIVERY_HEADERS.has(n)) return false;
  return n.startsWith('x-pt-') || INTERNAL_HEADER_EXACT.has(n);
}

/**
 * Build the headers the edge sends upstream to the guest.
 *
 * `incoming` is the client's request headers, `host` the public Host it used:
 * the request's own, or for an app URL the one the CP's signed hint names
 * (routeHint.ts publicHost), since the CP has to rewrite Host to reach the VM.
 * Never the incoming x-forwarded-host, which a client can send.
 * Returns a NEW Headers object; the input is never mutated.
 */
export function buildForwardHeaders(
  incoming: Headers,
  host: string,
  target: ForwardTarget,
  clientIp: string,
): Headers {
  const out = new Headers(incoming);

  // Strip every platform-internal header BEFORE we set our own. A guest that
  // read x-pt-route here would hold a signed route to its own internal IP — and
  // once that IP is recycled to another tenant's workload on the host, a replay
  // of it to the host edge reaches the new occupant. The leak and the replay are
  // the same bug from two ends; this closes the leak end.
  for (const name of [...out.keys()]) {
    if (isInternalEdgeHeader(name)) out.delete(name);
  }

  // The dashboard's session cookie is Domain=.platinum.dev, so the browser sends
  // it to every preview; a guest that could read it here owns that user's
  // account (platformCookies.ts). Drop ours, keep the app's own byte-for-byte.
  const cookie = stripPlatformCookies(out.get('cookie'));
  if (cookie === null) out.delete('cookie');
  else out.set('cookie', cookie);

  // The guest's own router keys off `<port>-<shortId>`, so the Host is rewritten
  // to an internal name it can parse. The PUBLIC hostname is preserved in
  // x-forwarded-host — an app that needs to build absolute URLs must read that,
  // not Host.
  out.set('host', `${target.port}-${target.shortId}.aec.local`);
  out.set('x-forwarded-host', host);
  out.set('x-forwarded-for', clientIp);

  // Preserve the scheme the CLIENT used. The CP derives this from the incoming
  // URL and passes it down; honour it, and only fall back when there is nothing
  // to honour. Never hardcode — see the module comment.
  out.set('x-forwarded-proto', incoming.get('x-forwarded-proto') ?? 'http');

  return out;
}

// What a WebSocket upgrade does NOT pass on: the hop-by-hop headers (RFC 7230,
// the set rawHttpForward.ts drops on the HTTP path), Host, and the handshake
// Bun's WebSocket client writes itself. The extensions header is the client's
// offer to THIS hop: the edge terminates that socket and opens its own, so a
// guest that accepted the client's permessage-deflate would compress frames the
// edge's upstream socket never agreed to.
const WS_NOT_FORWARDED = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-accept',
]);

/**
 * The WebSocket path's headers for the guest: the same contract as the HTTP
 * path (everything the client sent, minus platform-internal headers and the
 * platform session, plus x-forwarded-*), as the plain object the path carries.
 *
 * Until 2026-11-16 it was an allowlist of cookie, origin, user-agent and
 * sec-websocket-protocol. An app that authenticates its socket by header
 * (Authorization: Basic in front of ttyd, a Jupyter kernel's
 * `Authorization: token`, an API key from a server-side client) refused every
 * upgrade through a preview URL while its HTTP routes worked with the same
 * headers. Measured on Dev: an echo server behind a preview URL got
 * Authorization, a custom header, Accept-Language and X-Request-Id on a GET and
 * none of them on the upgrade.
 */
export function buildForwardHeadersWs(incoming: Headers, host: string, clientIp: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of incoming) {
    const n = name.toLowerCase();
    if (WS_NOT_FORWARDED.has(n) || isInternalEdgeHeader(n)) continue;
    // Same rule as the HTTP path: never hand a guest the platform session.
    if (n === 'cookie') {
      const kept = stripPlatformCookies(value);
      if (kept !== null) out[n] = kept;
      continue;
    }
    out[n] = value;
  }
  out['x-forwarded-for'] = clientIp;
  out['x-forwarded-host'] = host;
  out['x-forwarded-proto'] = incoming.get('x-forwarded-proto') ?? 'http';
  return out;
}
